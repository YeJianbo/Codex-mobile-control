import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {readRetentionDays,retentionCutoff} from './request-retention.mjs';
import {tokenSpeedStats} from './token-speed.mjs';

export function routingTotals(rows){
  const totals={requests:rows.length,failed:0,measuredRequests:0,inputTokens:0,outputTokens:0};
  for(const row of rows){
    if(row.status<200||row.status>=400||row.errorCode)totals.failed++;
    if(row.inputTokens!=null||row.outputTokens!=null)totals.measuredRequests++;
    totals.inputTokens+=row.inputTokens||0;totals.outputTokens+=row.outputTokens||0;
  }
  return totals;
}

function summarizeDay(rows){
  const buckets=new Map();
  for(const row of rows){
    const key=JSON.stringify([row.model??null,row.provider??null]);
    if(!buckets.has(key))buckets.set(key,[]);
    buckets.get(key).push(row);
  }
  const speed=[];
  for(const bucket of buckets.values()){
    const {coverage,groups}=tokenSpeedStats(bucket);
    speed.push({model:bucket[0].model??null,provider:bucket[0].provider??null,coverage,groups});
  }
  return {totals:routingTotals(rows),speed};
}

/** Indexed metadata only; prompts, response bodies and credentials never enter this journal. */
export class RequestJournal{
  constructor(directory,legacyFile,now=Date.now()){
    fs.mkdirSync(directory,{recursive:true});this.file=path.join(directory,'request-records.sqlite');
    this.db=new DatabaseSync(this.file);this.db.exec(`PRAGMA journal_mode=WAL;PRAGMA busy_timeout=1000;PRAGMA journal_size_limit=16777216;
      CREATE TABLE IF NOT EXISTS request_daily(day INTEGER NOT NULL,data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS request_daily_day ON request_daily(day);
      CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY,at INTEGER NOT NULL,model TEXT,provider TEXT,session TEXT,input INTEGER,output INTEGER,data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS requests_at ON requests(at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS requests_session_at ON requests(session,at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS requests_match ON requests(model,input,output,at);
      CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT);`);
    this.put=this.db.prepare('INSERT OR IGNORE INTO requests VALUES(?,?,?,?,?,?,?,?)');
    const imported=this.db.prepare("SELECT value FROM metadata WHERE key='legacy-import'");
    if(!imported.get()){
      this.db.exec('BEGIN IMMEDIATE');
      try{
        let index=0;
        for(const file of imported.get()?[]:[legacyFile+'.previous',legacyFile]){
          if(!fs.existsSync(file))continue;
          for(const line of fs.readFileSync(file,'utf8').split('\n')){
            let row;try{row=JSON.parse(line);}catch{continue;}
            const at=row?.timestampMs??row?.timestamp*1000;
            if(Number.isFinite(at)&&Number.isFinite(new Date(at).getTime()))this.record({...row,id:row.id||'legacy:'+index++});
          }
        }
        this.db.prepare('INSERT OR IGNORE INTO metadata VALUES(?,?)').run('legacy-import','1');this.db.exec('COMMIT');
      }catch(error){this.db.exec('ROLLBACK');this.db.close();throw error;}
    }
    this.rotate(retentionCutoff(readRetentionDays(directory),now));
  }
  rotate(cutoff){
    if(this.cutoff===cutoff)return;
    const oldest=this.db.prepare('SELECT at FROM requests WHERE at<? ORDER BY at LIMIT 1');
    const save=this.db.prepare('INSERT INTO request_daily(day,data) VALUES(?,?)');
    const remove=this.db.prepare('DELETE FROM requests WHERE at<?');
    // Serialize the relay and console writers. A committed day contains either
    // the indexed requests or their totals, never both.
    while(oldest.get(cutoff)){
      this.db.exec('BEGIN IMMEDIATE');
      try{
        const first=oldest.get(cutoff);
        if(first){
          const date=new Date(first.at),day=date.setHours(0,0,0,0),end=date.setDate(date.getDate()+1);
          const rows=this.rows(day,end-1);
          save.run(day,JSON.stringify(summarizeDay(rows)));
          remove.run(end);
        }
        this.db.exec('COMMIT');
      }catch(error){this.db.exec('ROLLBACK');throw error;}
    }
    this.cutoff=cutoff;
  }
  daily(since,until){
    return this.db.prepare('SELECT data FROM request_daily WHERE day>=? AND day<=?').all(since,until).map(row=>JSON.parse(row.data));
  }
  record(row){
    const id=row.id||randomUUID(),at=row.timestampMs??row.timestamp*1000;
    const value={...row,id,purpose:row.purpose||(row.test?'test':'normal'),timestamp:Math.floor(at/1000),timestampMs:at};
    this.put.run(id,at,row.model||null,row.provider||null,row.sessionId||null,row.inputTokens??null,row.outputTokens??null,JSON.stringify(value));
    if(at<this.cutoff)this.cutoff=null;
    return value;
  }
  rows(since,until){return this.db.prepare('SELECT data FROM requests WHERE at>=? AND at<=? ORDER BY at,id').all(since,until).map(row=>JSON.parse(row.data));}
  close(){this.db.close();}
}
