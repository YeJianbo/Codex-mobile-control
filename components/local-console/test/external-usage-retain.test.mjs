import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {ExternalUsage} from '../src/external-usage.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'cmc-retain-'));
const historyDir=path.join(root,'analytics');
const usage=new ExternalUsage(root,{dir:historyDir,environment:{}});
const file=path.join(historyDir,'external-history.sqlite');
const now=Date.now()-1000;
const zrow=overrides=>({usageId:'z1',model:'glm-4.6',sessionId:'s',time:now,input:10,output:2,requests:1,...overrides});
usage.retain('zcode',[zrow(),zrow({usageId:'z2',output:5})]);
usage.retain('claude',[{usageId:'c1',model:'claude-x',sessionId:'c',time:now,input:4,output:1,requests:1}]);

test('retain switches the history database to WAL that later connections inherit',()=>{
  assert.equal(new DatabaseSync(file,{readOnly:true}).prepare('PRAGMA journal_mode').get().journal_mode,'wal');
});

test('a concurrently held read transaction no longer fails the write',async()=>{
  const reader=new DatabaseSync(file,{readOnly:true});
  try{
    reader.exec('BEGIN');
    const seen=reader.prepare('SELECT COUNT(*) n FROM usage').get().n;
    assert.equal(seen,3);
    const at=performance.now();
    const saved=usage.retain('zcode',[zrow(),zrow({usageId:'z2',output:9})]);
    const ms=performance.now()-at;
    assert.equal(saved.find(r=>r.usageId==='z2').output,9);
    assert.ok(ms<2000,`write under an open read transaction took ${Math.round(ms)}ms`);
  }finally{reader.exec('ROLLBACK');reader.close();}
});

test('per-source version advances on real changes only',()=>{
  const version=source=>new DatabaseSync(file,{readOnly:true}).prepare('SELECT version FROM usage_source_state WHERE source=?').get(source)?.version;
  const before={zcode:version('zcode'),claude:version('claude')};
  assert.ok(before.zcode>=1&&before.claude>=1);
  usage.retain('zcode',[zrow(),zrow({usageId:'z2',output:9})]);
  assert.equal(version('zcode'),before.zcode,'idempotent refresh must not bump');
  usage.retain('zcode',[zrow(),zrow({usageId:'z2',output:11})]);
  assert.equal(version('zcode'),before.zcode+1,'a real update must bump');
  usage.retain('claude',[{usageId:'c1',model:'claude-x',sessionId:'c',time:now,input:4,output:2,requests:1}]);
  assert.equal(version('claude'),before.claude+1);
  assert.equal(version('zcode'),before.zcode+1,'another source refresh must not bump zcode');
});

test('sourceMarker tracks one source and falls back to the file stamp elsewhere',()=>{
  const zcodeBefore=ExternalUsage.sourceMarker(file,'zcode');
  usage.retain('zcode',[zrow(),zrow({usageId:'z2',output:12})]);
  assert.notEqual(ExternalUsage.sourceMarker(file,'zcode'),zcodeBefore);
  const zcodeAfter=ExternalUsage.sourceMarker(file,'zcode');
  usage.retain('claude',[{usageId:'c1',model:'claude-x',sessionId:'c',time:now,input:4,output:3,requests:1}]);
  assert.equal(ExternalUsage.sourceMarker(file,'zcode'),zcodeAfter,'unrelated source writes keep the marker');
  // agy rows live in a dedicated database: the whole-file stamp is per-source there.
  assert.equal(ExternalUsage.sourceMarker(file,'agy'),JSON.stringify([file,file+'-wal'].map(f=>{try{const s=fs.statSync(f,{bigint:true});return [String(s.ino),String(s.size),String(s.mtimeNs),String(s.ctimeNs)];}catch{return null;}})));
  // A database written before this build has no state table yet: fall back to the stamp.
  const legacy=path.join(root,'legacy.sqlite');
  new DatabaseSync(legacy).close();
  assert.equal(ExternalUsage.sourceMarker(legacy,'zcode'),JSON.stringify([legacy,legacy+'-wal'].map(f=>{try{const s=fs.statSync(f,{bigint:true});return [String(s.ino),String(s.size),String(s.mtimeNs),String(s.ctimeNs)];}catch{return null;}})));
});

test('an injected writer lock fails loudly and the retried refresh is idempotent',async()=>{
  const impatient=new ExternalUsage(root,{dir:historyDir,environment:{},busyTimeoutMs:50});
  const locker=new DatabaseSync(file);
  try{
    locker.exec('BEGIN EXCLUSIVE');
    locker.prepare('SELECT COUNT(*) FROM usage').get();
    const at=performance.now();
    let error=null;
    try{impatient.retain('zcode',[zrow({output:77})]);}catch(e){error=e;}
    assert.match(String(error?.message||''),/locked/,`expected SQLITE_BUSY, got ${error}`);
    assert.equal(error?.errcode,5);
    assert.ok(performance.now()-at>=40,'the bounded wait must actually wait');
  }finally{locker.exec('ROLLBACK');locker.close();}
  // After the lock ends the same refresh succeeds and the stored state equals a
  // single clean write: prior rows, other sources and the indexes all survive.
  const saved=usage.retain('zcode',[zrow({output:77}),zrow({usageId:'z2',output:12})]);
  assert.equal(saved.find(r=>r.usageId==='z1').output,77);
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    assert.equal(db.prepare("SELECT COUNT(*) n FROM usage WHERE source='claude'").get().n,1);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='usage_time'").get());
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='usage_session'").get());
    assert.equal(db.prepare("SELECT data FROM usage WHERE source='zcode' AND id='z1'").get()?JSON.parse(db.prepare("SELECT data FROM usage WHERE source='zcode' AND id='z1'").get().data).output:undefined,77);
  }finally{db.close();}
});

test('a failed retain is never treated as a successful refresh',async()=>{
  const project=path.join(root,'.claude','projects','p1');
  fs.mkdirSync(project,{recursive:true});
  const line=overrides=>JSON.stringify({type:'assistant',timestamp:new Date(now).toISOString(),sessionId:'s1',requestRef:'req',uuid:'u',message:{id:overrides.id,model:'claude-x',usage:{input_tokens:10,output_tokens:5,cache_read_input_tokens:0,cache_creation_input_tokens:0},content:[]},...overrides});
  fs.writeFileSync(path.join(project,'a.jsonl'),line({id:'m1'})+'\n');
  const claudeUsage=new ExternalUsage(root,{dir:historyDir,environment:{},refreshMs:0,busyTimeoutMs:50});
  // The retained table already holds one claude row from the earlier sections.
  const first=await claudeUsage.records('claude');
  assert.equal(first.rows.length,2);
  fs.writeFileSync(path.join(project,'b.jsonl'),line({id:'m2'})+'\n');
  const locker=new DatabaseSync(file);
  try{
    locker.exec('BEGIN EXCLUSIVE');
    locker.prepare('SELECT COUNT(*) FROM usage').get();
    await assert.rejects(()=>claudeUsage.records('claude'),/locked/);
    // The cached coverage still describes the last successful read; the failed
    // scan did not swap it for a success.
    assert.equal(claudeUsage.cache.get('claude').rows.length,2);
  }finally{locker.exec('ROLLBACK');locker.close();}
  const second=await claudeUsage.records('claude');
  assert.equal(second.rows.length,3);
});

test('OpenCode migrated messages stay deduplicated against retained legacy steps',()=>{
  const step={usageId:'legacy-step',nativeMessageId:'m',measurement:'step',time:now,model:'m',input:100,output:20,requests:1};
  usage.retain('opencode',[step]);
  const saved=usage.retain('opencode',[{...step,usageId:'v2-message',measurement:'message',nativeVersion:2}]);
  assert.deepEqual(saved.map(r=>r.usageId),['legacy-step']);
});
