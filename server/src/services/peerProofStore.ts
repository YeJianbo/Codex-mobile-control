import {createHash,randomBytes} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {rustReadSync,rustWriteSync} from './rustSync.js';

// Rust-backed session proof store. Only SHA-256 digests cross the pipe into
// cmc-write (--peer-proofs) and cmc-read (peer_proof_check). Standalone MCP
// clients keep the synchronous issue()/has()/verify() contract with zero
// direct node:sqlite connections in TypeScript.

export const peerProofChildPattern=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

export class PeerProofStore {
  private readonly cache=new Map<string,string>();

  constructor(private readonly file:string){}

  private proofHash(proof:string){return createHash('sha256').update(proof).digest('hex');}

  private checkRust(childId:string,hash?:string):{issued:boolean;valid:boolean}{
    const value=rustReadSync<{issued?:boolean;valid?:boolean}>('peer_proof_check',{file:this.file,childId,...(hash?{hash}:{})});
    return {issued:Boolean(value?.issued),valid:Boolean(value?.valid)};
  }

  issue(childId:string){
    if(!peerProofChildPattern.test(childId||''))throw Error('会话编号无效，不能签发 peer 会话证明');
    mkdirSync(path.dirname(this.file),{recursive:true});
    const cached=this.cache.get(childId);
    const proof=randomBytes(32).toString('base64url');
    const verdict=rustWriteSync([this.file,'--peer-proofs'],{
      childId,
      fresh:this.proofHash(proof),
      ...(cached?{cached:this.proofHash(cached)}:{}),
    });
    if(verdict==='true'&&cached)return cached;
    if(verdict!=='false')throw Error('peer_proofs 返回无效回执');
    this.cache.set(childId,proof);
    return proof;
  }

  has(childId:string){
    if(!peerProofChildPattern.test(childId||''))return false;
    try{return this.checkRust(childId).issued;}
    catch{return false;}
  }

  verify(childId:string,proof?:string){
    if(!proof||typeof proof!=='string'||proof.length>512||!peerProofChildPattern.test(childId||''))return false;
    try{return this.checkRust(childId,this.proofHash(proof)).valid;}
    catch{return false;}
  }

  close(){
    this.cache.clear();
  }
}
