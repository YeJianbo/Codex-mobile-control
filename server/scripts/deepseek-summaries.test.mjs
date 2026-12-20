import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {rustRead} from '../src/services/rustRead.ts';
import {RustChannel,rustDiagnostics} from '../src/services/rustTransport.ts';
import {DeepSeekNativeSessions} from '../src/services/deepseekNativeSessions.ts';

const iso='2025-01-01T00:00:00.000Z';

test('persisted metadata summaries survive a restart without re-decoding unchanged files',async t=>{
 const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-dsh-summaries-'));
 const previousHome=process.env.CODEX_MOBILE_CONTROL_HOME;
 process.env.CODEX_MOBILE_CONTROL_HOME=home;
 t.after(async()=>{
   if(previousHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previousHome;
   await fs.rm(home,{recursive:true,force:true});
 });
 const root=path.join(home,'sessions');
 for(const name of ['sa','sb']){
   await fs.mkdir(path.join(root,'w1',name),{recursive:true});
   await fs.writeFile(path.join(root,'w1',name,'session.v4.jsonl'),'fixture');
 }
 const nativeSession=(file,revision)=>({sessionId:`ds-${path.basename(path.dirname(file))}`,file,revision,
   thread:{id:`deepseek-${path.basename(path.dirname(file))}`,title:'t',status:'completed',createdAt:iso,updatedAt:iso,projectPath:'/fixture'},
   events:[],tokens:null});
 const first=new DeepSeekNativeSessions(root);
 let decodes=0;
 first.decodeMetadata=async(file,revision)=>{decodes++;return nativeSession(file,revision);};
 const listed=await first.list();
 assert.equal(listed.length,2);
 assert.equal(decodes,2);
 // scan() persists the summaries before it returns; wait for the cache file.
 const cacheFile=path.join(home,'cache','deepseek-native-summaries-v2.json');
 for(let i=0;i<50;i++){
   try{await fs.stat(cacheFile);break;}catch{await new Promise(resolve=>setTimeout(resolve,20));}
 }
 assert.ok(await fs.stat(cacheFile).then(()=>true).catch(()=>false),'summary cache must be written');
 const second=new DeepSeekNativeSessions(root);
 second.decodeMetadata=async()=>{throw Error('unchanged files must not re-decode');};
 const restored=await second.list();
 assert.equal(restored.length,2,'both summaries must come from the persisted cache');
 // A changed file (new size:mtime identity) falls through to the decode, and
 // only that file re-decodes.
 const touched=path.join(root,'w1','sa','session.v4.jsonl');
 const now=new Date();
 await fs.writeFile(touched,'fixture-appended');
 await fs.utimes(touched,now,now);
 let third=0;
 second.decodeMetadata=async(file,revision)=>{third++;return nativeSession(file,revision);};
 // A 30s-fresh scan would be skipped; the watcher path arrives as an invalidation.
 second.invalidate();
 const after=await second.list();
 assert.equal(third,1,'only the changed file re-decodes');
 assert.equal(after.length,2);
 assert.ok(after.every(session=>session.thread.title==='t'));
});

test('a directory scan failure preserves the previous snapshot and all pending changes',async t=>{
 const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-dsh-incremental-'));
 const previous=process.env.CODEX_MOBILE_CONTROL_HOME;
 process.env.CODEX_MOBILE_CONTROL_HOME=home;
 t.after(async()=>{
  if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;
  await fs.rm(home,{recursive:true,force:true,maxRetries:5});
 });
 const root=path.join(home,'sessions'),names=['a','b','c'];
 const files=names.map(name=>path.join(root,'workspace',name,'session.v4.jsonl'));
 for(const file of files){
  await fs.mkdir(path.dirname(file),{recursive:true});
  await fs.writeFile(file,'old');
 }
 const reader=new DeepSeekNativeSessions(root);
 reader.decodeMetadata=async(file,revision)=>{
  const id=path.basename(path.dirname(file));
  return {sessionId:id,file,revision,events:[],tokens:null,
    thread:{id:'deepseek-'+id,title:await fs.readFile(file,'utf8'),status:'completed',createdAt:iso,updatedAt:iso,projectPath:'/fixture'}};
 };
 const titles=rows=>Array.from(rows,s=>s.thread.title).sort();
 assert.deepEqual(titles(await reader.list()),['old','old','old']);
 const [a,b,c]=files,dir=path.dirname(b);
 await fs.writeFile(a,'changed');
 await fs.unlink(b);await fs.rmdir(dir);await fs.writeFile(dir,'not a directory');
 await fs.unlink(c);
 for(const file of files)reader.invalidate(file);
 await assert.rejects(reader.list());
 assert.deepEqual(titles(reader.sessions.values()),['old','old','old']);
 await fs.unlink(dir);await fs.mkdir(dir);await fs.writeFile(b,'repaired');
 assert.deepEqual(titles(await reader.list()),['changed','repaired']);
 // A busy transcript can keep changing through every decode. The caller
 // must get a consistent snapshot without waiting for the writer to stop.
 const decode=reader.decodeMetadata;
 let writes=0;
 reader.decodeMetadata=async(file,revision)=>{
  const row=await decode(file,revision);
  if(file===a&&writes<8){
   writes++;await fs.appendFile(file,'!');reader.invalidate(file);
  }
  return row;
 };
 await fs.appendFile(a,'?');reader.invalidate(a);
 await reader.list();
 assert(writes>0&&writes<=2);
 reader.decodeMetadata=decode;
 assert.equal((await reader.list()).find(s=>s.sessionId==='a').thread.title,await fs.readFile(a,'utf8'));
});

test('an outstanding transcript cannot block inventory on the shared reader',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-dsh-queue-'));
 t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:5}));
 const file=path.join(root,'item.jsonl');
 await fs.writeFile(file,'{}\n');
 const scan=()=>rustRead('dsh_inventory',{root});
 assert.deepEqual(await scan(),[]);
 const launches=rustDiagnostics().launches.read;
 const send=RustChannel.prototype.send,receive=RustChannel.prototype.receive;
 let held;
 const buffered=[];
 t.mock.method(RustChannel.prototype,'send',function(line){
  if(line.includes('"op":"history"'))held=this;
  return send.call(this,line);
 });
 t.mock.method(RustChannel.prototype,'receive',function(line){
  if(this===held){buffered.push(line);return;}
  return receive.call(this,line);
 });
 const history=rustRead('history',{kind:'lines',file,lines:[1],maxLineBytes:32768},()=>{});
 try{
  assert.ok(held);
  assert.deepEqual(await scan(),[]);
  assert.equal(rustDiagnostics().launches.read,launches);
 }finally{
  const channel=held;held=undefined;
  for(const line of buffered)receive.call(channel,line);
  await history;
 }
});

test('duplicate session IDs keep the full scan winner and recover the remaining copy',async t=>{
 const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-dsh-copies-'));
 const previous=process.env.CODEX_MOBILE_CONTROL_HOME;
 process.env.CODEX_MOBILE_CONTROL_HOME=home;
 t.after(async()=>{
  if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;
  await fs.rm(home,{recursive:true,force:true,maxRetries:5});
 });
 const root=path.join(home,'sessions'),reader=new DeepSeekNativeSessions(root);
 const files=['a','b'].map(name=>path.join(root,name,'same','session.v4.jsonl'));
 for(const file of files){
  await fs.mkdir(path.dirname(file),{recursive:true});
  await fs.writeFile(file,'first');
 }
 reader.decodeMetadata=async(file,revision)=>({file,revision,sessionId:'same',events:[],tokens:null,
  thread:{id:'deepseek-same',title:'same',status:'completed',createdAt:iso,updatedAt:iso,projectPath:'/fixture'}});
 const selected=async()=>(await reader.list()).map(row=>row.file);
 const [other,winner]=files;
 assert.deepEqual(await selected(),[winner]);
 await fs.appendFile(other,'edit');reader.invalidate(other);
 assert.deepEqual(await selected(),[winner]);
 await fs.unlink(other);reader.invalidate(other);
 assert.deepEqual(await selected(),[winner]);
 await fs.writeFile(other,'restored');reader.invalidate(other);
 assert.deepEqual(await selected(),[winner]);
 await fs.unlink(winner);reader.invalidate(winner);
 assert.deepEqual(await selected(),[other]);
 await fs.unlink(other);reader.invalidate(other);
 assert.deepEqual(await selected(),[]);
});

test('targeted DSH failures never retry the entire transcript',async t=>{
 const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-dsh-targeted-'));
 const previous=process.env.CODEX_MOBILE_CONTROL_HOME;
 process.env.CODEX_MOBILE_CONTROL_HOME=home;
 t.after(async()=>{
  if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;
  await fs.rm(home,{recursive:true,force:true,maxRetries:5});
 });
 const root=path.join(home,'sessions'),dir=path.join(root,'w','a'),id='deepseek-a';
 await fs.mkdir(dir,{recursive:true});
 await fs.writeFile(path.join(dir,'session.v4.jsonl'),[
  {type:'session',version:4,id:'a',cwd:home,createdAt:1000},
  {type:'user/message',seq:1,time:1001,data:{id:'u1',content:'hello'}}
 ].map(row=>JSON.stringify(row)).join('\n')+'\n');
 const eid=(await new DeepSeekNativeSessions(root).read(id)).events[0].eventId;
 const cases={
  events_by_ids:r=>r.eventsByIds(id,[eid,'missing',eid]),
  output_source_event:r=>r.outputSourceEventById(id,eid),
  recent_events:r=>r.recentSearchEvents(id),
  conversation_events:r=>r.conversationEvents(id,3)
 };
 const send=RustChannel.prototype.send,receive=RustChannel.prototype.receive;
 const actions=[],targets=new Set();
 let malformed=false;
 t.mock.method(RustChannel.prototype,'send',function(line){
  const req=JSON.parse(line);
  if(req.op==='deepseek_session'){
   actions.push(req.input.action??'full');
   if(Object.hasOwn(cases,req.input.action))targets.add(req.id);
  }
  return send.call(this,line);
 });
 t.mock.method(RustChannel.prototype,'receive',function(line){
  const res=JSON.parse(line);
  if(Object.hasOwn(res,'value')&&targets.delete(res.id)){
   line=JSON.stringify(malformed?{id:res.id,value:{selected:true,events:[{}],resolved:true}}:{id:res.id,error:'fixture'});
  }
  return receive.call(this,line);
 });
 for(const [action,run] of Object.entries(cases)){
  const reader=new DeepSeekNativeSessions(root);
  await reader.list();
  for(malformed of [false,true]){
   actions.length=0;
   const before=rustDiagnostics().operations.deepseek_session;
   await assert.rejects(run(reader),{statusCode:503});
   const after=rustDiagnostics().operations.deepseek_session;
   assert.equal(after.settled,before.settled+1);
   if(malformed&&action!=='output_source_event')assert.equal(after.invalid,(before.invalid??0)+1);
   assert.deepEqual(actions,[action]);
   assert.equal(targets.size,0);
  }
 }
});
