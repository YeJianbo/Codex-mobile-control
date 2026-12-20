import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {rustRead} from '../src/services/rustRead.ts';
import {RustChannel,rustDiagnostics} from '../src/services/rustTransport.ts';
import {desktopThreadSettings,liveDesktopThread,desktopThreadRollout,desktopThreadRollouts} from '../src/services/desktopSidebar.ts';

test('desktop model settings follow current database values and tolerate unknown threads',async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-model-'));
  const previous=process.env.CODEX_HOME;
  let db;
  try{
    process.env.CODEX_HOME=home;
    db=new DatabaseSync(path.join(home,'state_5.sqlite'));
    db.exec('CREATE TABLE threads(id TEXT,model TEXT,reasoning_effort TEXT)');
    db.prepare('INSERT INTO threads VALUES(?,?,?)').run('test','gpt-6-astra','high');
    assert.deepEqual(await desktopThreadSettings('test'),{model:'gpt-6-astra',effort:'high'});
    db.prepare('UPDATE threads SET model=?,reasoning_effort=?').run('gpt-6-sol','medium');
    assert.deepEqual(await desktopThreadSettings('test'),{model:'gpt-6-sol',effort:'medium'});
    assert.equal(await desktopThreadSettings('unknown'),null);
  }finally{
    db?.close();
    if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous;
    await fs.rm(home,{recursive:true,force:true});
  }
});

test('desktop lookups batch in Rust, observe edits and release the desktop database',async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-thread-columns-'));
  const previous=process.env.CODEX_HOME;
  const file=path.join(home,'state_5.sqlite');
  let db;
  try{
    process.env.CODEX_HOME=home;
    // A missing desktop index answers without throwing.
    assert.equal(await desktopThreadSettings('thread-1'),null);
    assert.equal(await desktopThreadRollout('thread-1'),undefined);

    db=new DatabaseSync(file);
    db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,source TEXT,model TEXT,reasoning_effort TEXT,rollout_path TEXT)');
    const insert=db.prepare('INSERT INTO threads VALUES(?,?,?,?,?)');
    insert.run('thread-1',JSON.stringify({subagent:{thread_spawn:{parent_thread_id:'main',agent_nickname:'Sol'}}}),'gpt-6-astra','high','C:/rollout/1.jsonl');
    insert.run('thread-2','cli','gpt-6-sol','medium','C:/rollout/2.jsonl');

    const prepare=DatabaseSync.prototype.prepare;
    let prepared=0;
    const count=function(sql){prepared++;return prepare.call(this,sql);};
    DatabaseSync.prototype.prepare=count;
    try{
      const [settings,rollout]=await Promise.all([desktopThreadSettings('thread-1'),desktopThreadRollout('thread-2')]);
      assert.equal(liveDesktopThread('thread-1')?.subagent?.parentThreadId,'main');
      assert.equal(liveDesktopThread('thread-2')?.subagent,undefined);
      assert.deepEqual(settings,{model:'gpt-6-astra',effort:'high'});
      assert.equal(rollout,'C:/rollout/2.jsonl');
      const files=await desktopThreadRollouts(['thread-1','thread-2','missing']);
      assert.equal(files.size,2);
      assert.equal(files.get('thread-1'),'C:/rollout/1.jsonl');
      assert.equal(prepared,0,'the Node event loop must not prepare SQLite statements');
    }finally{DatabaseSync.prototype.prepare=prepare;}

    // A write must be visible on the very next lookup.
    db.prepare('UPDATE threads SET model=?,reasoning_effort=?,source=? WHERE id=?').run('gpt-6-sol','medium','cli','thread-1');
    assert.deepEqual(await desktopThreadSettings('thread-1'),{model:'gpt-6-sol',effort:'medium'});
    assert.equal(liveDesktopThread('thread-1')?.subagent,undefined,'a thread that stopped being a subagent is re-read');

    // No persistent read handle may prevent a Windows replacement.
    db.close();
    const moved=file+'.old';
    await new Promise(resolve=>setImmediate(resolve));
    await fs.rename(file,moved);
    assert.equal(syncFs.existsSync(moved),true);
    db=new DatabaseSync(file);
    db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,source TEXT,model TEXT,reasoning_effort TEXT,rollout_path TEXT)');
    db.prepare('INSERT INTO threads VALUES(?,?,?,?,?)').run('thread-2','cli','gpt-6-replaced','low','C:/rollout/2.jsonl');
    assert.deepEqual(await desktopThreadSettings('thread-2'),{model:'gpt-6-replaced',effort:'low'});
  }finally{
    try{db?.close();}catch{}
    if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous;
    await fs.rm(home,{recursive:true,force:true});
  }
});

test('live refreshes share the outstanding lookup but an explicit settings read observes the next model',{timeout:10000},async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-live-refresh-'));
  const previous=process.env.CODEX_HOME;
  process.env.CODEX_HOME=home;
  const db=new DatabaseSync(path.join(home,'state_5.sqlite'));
  const receive=RustChannel.prototype.receive;
  const before=rustDiagnostics().operations.desktop_threads?.sent??0;
  const first=Promise.withResolvers();
  let release;
  try{
    db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,model TEXT);INSERT INTO threads VALUES('live','first-model')");
    RustChannel.prototype.receive=function(line){
      if(!release&&line.includes('first-model')){
        release=()=>receive.call(this,line);
        first.resolve();
        return;
      }
      receive.call(this,line);
    };
    assert.equal(liveDesktopThread('live'),undefined);
    await first.promise;
    for(let n=0;n<20;n++){
      liveDesktopThread('live');
      await new Promise(resolve=>setImmediate(resolve));
    }
    db.exec("UPDATE threads SET model='next-model'");
    const fresh=desktopThreadSettings('live');
    release();release=undefined;
    assert.equal((await fresh).model,'next-model');
    assert.equal(liveDesktopThread('live').model,'next-model');
    assert.equal(rustDiagnostics().operations.desktop_threads.sent-before,2);
  }finally{
    RustChannel.prototype.receive=receive;
    release?.();
    db.close();
    if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous;
    await fs.rm(home,{recursive:true,force:true,maxRetries:4});
  }
});

test('desktop settings and family reads are sent before an outstanding usage reply settles',{timeout:10000},async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-ledger-queue-'));
  const previous=process.env.CODEX_HOME;
  process.env.CODEX_HOME=home;
  const file=path.join(home,'state_5.sqlite');
  const db=new DatabaseSync(file);
  const receive=RustChannel.prototype.receive;
  const arrived=Promise.withResolvers();
  let release;
  try{
    db.exec(`CREATE TABLE threads(id TEXT PRIMARY KEY,model TEXT);
      INSERT INTO threads VALUES('desk','fresh');
      CREATE TABLE agent_sessions(id TEXT PRIMARY KEY,payload TEXT);
      INSERT INTO agent_sessions VALUES('session','{"model":"held-usage"}')`);
    RustChannel.prototype.receive=function(line){
      if(!release&&line.includes('held-usage')){
        release=()=>receive.call(this,line);
        arrived.resolve();
        return;
      }
      receive.call(this,line);
    };
    const meta=rustRead('usage_meta',{file,id:'session'});
    await arrived.promise;
    const [settings,family]=await Promise.all([
      desktopThreadSettings('desk'),
      rustRead('sidebar_family',{roots:['desk'],edges:[],linked:[]}),
    ]);
    release();release=undefined;
    assert.deepEqual(settings,{model:'fresh',effort:''});
    assert.deepEqual(family,['desk']);
    assert.deepEqual(await meta,{model:'held-usage'});
  }finally{
    RustChannel.prototype.receive=receive;
    release?.();
    db.close();
    if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous;
    await fs.rm(home,{recursive:true,force:true,maxRetries:4});
  }
});

test('usage_meta is not queued behind a held ledger_family reply',{timeout:10000},async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-usage-meta-queue-'));
  const previous=process.env.CODEX_HOME;
  process.env.CODEX_HOME=home;
  const file=path.join(home,'state_5.sqlite');
  const db=new DatabaseSync(file);
  const receive=RustChannel.prototype.receive;
  const arrived=Promise.withResolvers();
  const before=rustDiagnostics().operations.usage_meta?.sent??0;
  let release;
  try{
    db.exec(`CREATE TABLE agent_sessions(id TEXT PRIMARY KEY,payload TEXT);
      INSERT INTO agent_sessions VALUES('session','{"model":"held-usage"}');
      CREATE TABLE session_usage_relations(thread_id TEXT,parent_id TEXT,name TEXT,agent TEXT);
      INSERT INTO session_usage_relations VALUES('child-ledger','root','held-ledger','codex');
      CREATE TABLE session_usage_tokens(thread_id TEXT,input REAL,cached REAL,output REAL,reasoning REAL,total REAL,updated_at TEXT);
      CREATE TABLE retired_subagents(thread_id TEXT,retired_at TEXT)`);
    RustChannel.prototype.receive=function(line){
      if(!release&&line.includes('held-ledger')){
        release=()=>receive.call(this,line);
        arrived.resolve();
        return;
      }
      receive.call(this,line);
    };
    const family=rustRead('ledger_family',{file,threadId:'root',includeState:false,includeFamily:false});
    await arrived.promise;
    const meta=await rustRead('usage_meta',{file,id:'session'});
    assert.deepEqual(meta,{model:'held-usage'});
    assert.equal(rustDiagnostics().operations.usage_meta.sent-before,1);
    release();release=undefined;
    assert.equal((await family).rows[0].threadId,'child-ledger');
  }finally{
    RustChannel.prototype.receive=receive;
    release?.();
    db.close();
    if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous;
    await fs.rm(home,{recursive:true,force:true,maxRetries:4});
  }
});
