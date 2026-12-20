import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {runSqliteWriteSync} from './sqliteWriteRetry.js';

// The gateway verifies session digests from cross-harness.sqlite. AgentHost
// writes via the Rust issuer; standalone MCP clients still use issue() here.
// Peer clients present it in an authenticated loopback request header.
//
// Trust shape: issuance is only ever invoked in-process by host launch code
// (there is deliberately no HTTP issuance route). The plaintext lives only in
// the issuing process's memory and in that session's own peer-client
// environment; the database stores SHA-256 hashes only.
//
// Multi-process coexistence: several processes may mint proofs for the SAME
// child id (host launcher, gateway, one MCP server per main session). The
// legacy peer_proofs row holds only the newest hash for older verifiers,
// while peer_proofs_multi keeps a bounded set of concurrently valid hashes
// per child id, so minting in one process never invalidates another
// process's cached proof. issue() returns the in-process cached proof while
// it is still present in the store and mints a replacement only when it is
// gone (pruned or rotated away by an older writer), so a stale cache
// self-heals on next use instead of failing 403 until relaunch.
//
// Concurrency: several host scopes plus the gateway may hold connections to
// the same file at once. WAL + a short busy timeout keep those short writes
// from parking any process's event loop behind another writer; proof rows
// are keyed by child id, so concurrent issuance for different sessions
// never interferes.

export const peerProofChildPattern=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

export class PeerProofStore {
  private db?:DatabaseSync;
  private readDb?:DatabaseSync;
  private readonly cache=new Map<string,string>();

  constructor(private readonly file:string){}

  private database(){
    if(this.db)return this.db;
    mkdirSync(path.dirname(this.file),{recursive:true});
    const db=new DatabaseSync(this.file);
    db.exec('PRAGMA busy_timeout=100');
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('CREATE TABLE IF NOT EXISTS peer_proofs(childId TEXT PRIMARY KEY,proofHash TEXT NOT NULL,createdAt TEXT NOT NULL)');
    db.exec('CREATE TABLE IF NOT EXISTS peer_proofs_multi(childId TEXT NOT NULL,proofHash TEXT NOT NULL,createdAt TEXT NOT NULL,PRIMARY KEY(childId,proofHash))');
    // Carry every legacy proof into the multi-proof table once, so proofs
    // minted before this schema coexist with newly minted ones.
    db.exec('INSERT OR IGNORE INTO peer_proofs_multi(childId,proofHash,createdAt) SELECT childId,proofHash,createdAt FROM peer_proofs');
    return this.db=db;
  }

  private proofHash(proof:string){return createHash('sha256').update(proof).digest('hex');}

  private proofPresent(childId:string,proof:string){
    const hash=this.proofHash(proof);
    const db=this.database();
    if(db.prepare('SELECT 1 FROM peer_proofs_multi WHERE childId=? AND proofHash=?').get(childId,hash))return true;
    const row=db.prepare('SELECT proofHash FROM peer_proofs WHERE childId=?').get(childId) as {proofHash:string}|undefined;
    return row?.proofHash===hash;
  }

  issue(childId:string){
    if(!peerProofChildPattern.test(childId||''))throw Error('会话编号无效，不能签发 peer 会话证明');
    const cached=this.cache.get(childId);
    // A cached proof that another process has since rotated away (or that an
    // older single-row writer overwrote) is re-minted below instead of being
    // handed out to fail verification forever.
    if(cached){try{if(this.proofPresent(childId,cached))return cached;}catch{/* fall through to a fresh mint */}}
    const proof=randomBytes(32).toString('base64url');
    const hash=this.proofHash(proof);
    const at=new Date().toISOString();
    runSqliteWriteSync('peerProofStore.issue',()=>{
      const db=this.database();
      // Legacy row: newest hash only, seen by older verifiers.
      db.prepare('INSERT INTO peer_proofs(childId,proofHash,createdAt) VALUES(?,?,?) ON CONFLICT(childId) DO UPDATE SET proofHash=excluded.proofHash,createdAt=excluded.createdAt')
        .run(childId,hash,at);
      // Multi-proof set: every live process keeps its own valid proof; prune
      // to the newest few per child so rows cannot grow without bound.
      db.prepare('INSERT OR IGNORE INTO peer_proofs_multi(childId,proofHash,createdAt) VALUES(?,?,?)').run(childId,hash,at);
      db.prepare('DELETE FROM peer_proofs_multi WHERE childId=? AND rowid NOT IN (SELECT rowid FROM peer_proofs_multi WHERE childId=? ORDER BY rowid DESC LIMIT 16)').run(childId,childId);
    });
    this.cache.set(childId,proof);
    return proof;
  }

  private matches(childId:string,proof:string){
    const db=this.db??(this.readDb??=new DatabaseSync(this.file,{readOnly:true}));
    const actual=Buffer.from(this.proofHash(proof),'hex');
    const equal=(hex:string)=>{const expected=Buffer.from(hex,'hex');return expected.length===actual.length&&timingSafeEqual(expected,actual);};
    const row=db.prepare('SELECT proofHash FROM peer_proofs WHERE childId=?').get(childId) as {proofHash:string}|undefined;
    if(row&&equal(row.proofHash))return true;
    for(const other of db.prepare('SELECT proofHash FROM peer_proofs_multi WHERE childId=?').all(childId) as {proofHash:string}[])if(equal(other.proofHash))return true;
    return false;
  }

  has(childId:string){
    if(!peerProofChildPattern.test(childId||''))return false;
    try{
      const db=this.db??(this.readDb??=new DatabaseSync(this.file,{readOnly:true}));
      const row=db.prepare('SELECT 1 FROM peer_proofs WHERE childId=? UNION ALL SELECT 1 FROM peer_proofs_multi WHERE childId=? LIMIT 1').get(childId,childId);
      if(row)return true;
      if(!this.db&&this.readDb){
        this.readDb.close();this.readDb=undefined;
        const fresh=new DatabaseSync(this.file,{readOnly:true});
        try{return Boolean(fresh.prepare('SELECT 1 FROM peer_proofs WHERE childId=? UNION ALL SELECT 1 FROM peer_proofs_multi WHERE childId=? LIMIT 1').get(childId,childId));}
        finally{fresh.close();}
      }
      return false;
    }catch{return false;}
  }

  verify(childId:string,proof?:string){
    if(!proof||typeof proof!=='string'||proof.length>512||!peerProofChildPattern.test(childId||''))return false;
    try{
      if(this.matches(childId,proof))return true;
      // A long-lived read-only WAL connection can hold a snapshot predating a
      // proof minted by another process after it opened; reopen once and
      // re-check before rejecting. The comparison itself never weakens.
      if(!this.db&&this.readDb){this.readDb.close();this.readDb=undefined;return this.matches(childId,proof);}
      return false;
    }catch{return false;}
  }

  close(){
    this.cache.clear();
    this.db?.close();
    this.readDb?.close();
    this.db=undefined;
    this.readDb=undefined;
  }
}
