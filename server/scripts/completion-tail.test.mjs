import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {zstdCompressSync} from 'node:zlib';
import {Worker,isMainThread} from 'node:worker_threads';

// Observe the same Rust channel and completion cache as the rollout reader.
if(isMainThread){
  test('completion reads stop at the latest lifecycle and preserve chunk, cache and window boundaries',async()=>{
    const worker=new Worker(new URL(import.meta.url));
    const [code]=await once(worker,'exit');
    assert.equal(code,0);
  });
}else{
  const root=path.resolve(os.tmpdir()),home=await fs.mkdtemp(path.join(root,'completion-tail-')),previous=process.env.CODEX_HOME;
  process.env.CODEX_HOME=home;
  const {readCodexThreadEventById,readCodexThreadCompletion,readCodexThreadCompletions}=await import('../dist/services/codexSessions.js');
  const {rustDiagnostics,RustChannel}=await import('../dist/services/rustTransport.js');
  const completions=()=>rustDiagnostics().operations.completion?.success??0;
  const directory=path.join(home,'sessions');await fs.mkdir(directory);
  const lifecycle=(at,type,extra={})=>JSON.stringify({timestamp:new Date(at).toISOString(),type:'event_msg',payload:{type,...extra}});
  const largeBody=JSON.stringify({type:'response_item',payload:{text:'content'.repeat(180000)}});
  const edge=lifecycle(5500,'task_complete')+'\n';
  const tail='x'.repeat(2*1024*1024-1-Buffer.byteLength(edge));
  const cases=[
    {body:'prefix\n'+edge+tail,expected:5500},
    {body:'prefix\n'+edge+tail+'x',expected:0},
    {body:largeBody+'\n'+lifecycle(2000,'task_complete')+'\n',expected:2000},
    {body:largeBody+'\n'+lifecycle(3000,'task_completed'),expected:3000},
    {body:lifecycle(2000,'task_complete')+'\r\n'+lifecycle(4000,'task_started')+'\r\n',expected:0},
    {body:lifecycle(2000,'task_complete')+'\n'+lifecycle(5000,'task_completed',{note:'字🙂'.repeat(40000)})+'\n',expected:5000},
    {body:lifecycle(6000,'task_complete')+'\n'+JSON.stringify({type:'response_item',payload:{type:'task_completed'}})+'\n{"type":"event_msg","payload":',expected:6000},
    {body:lifecycle(2000,'task_complete')+'\n'+JSON.stringify({type:'response_item',payload:{text:'x'.repeat(2*1024*1024+1000)}})+'\n',expected:0},
    {body:lifecycle(7000,'task_complete'),expected:7000},
  ];
  for(const item of cases){item.id=randomUUID();item.file=path.join(directory,`rollout-${item.id}.jsonl`);await fs.writeFile(item.file,item.body)}
  const archiveId=randomUUID(),archivePath=path.join(directory,'rollout-'+archiveId+'.jsonl.zst');
  await fs.writeFile(archivePath,zstdCompressSync(Buffer.from(lifecycle(4400,'task_completed')+'\n'+largeBody+'\n')));
  const original=fs.open;
  fs.open=async function(file,...args){
    assert(!path.resolve(String(file)).startsWith(directory+path.sep),'rollout must be read by Rust');
    return original.call(this,file,...args);
  };
  try{
    for(const item of cases){
      const before=completions();
      assert.equal(await readCodexThreadCompletion(item.id),item.expected);
      assert.equal(completions(),before+1);
    }
    const selected=cases.find(item=>item.expected===2000),before=completions();
    assert.equal(await readCodexThreadCompletion(selected.id),2000);
    assert.equal(completions(),before,'unchanged files reuse completion');
    await fs.appendFile(selected.file,lifecycle(8000,'task_started')+'\n');assert.equal(await readCodexThreadCompletion(selected.id),0);
    await fs.appendFile(selected.file,lifecycle(9000,'task_completed')+'\n');assert.equal(await readCodexThreadCompletion(selected.id),9000);
    // Changing the file sizes invalidates the single-read cache. One native
    // batch must now return all lifecycle states, including the empty ones.
    const batch=cases.slice(2);
    for(const item of batch)await fs.appendFile(item.file,'\n');
    const previousCount=completions();
    const rows=await readCodexThreadCompletions(batch.map(item=>item.id));
    for(const item of batch)assert.equal(rows[item.id],item===selected?9000:item.expected);
    assert.equal(completions(),previousCount+1);
    // Simulate an unavailable metadata projection. A large transcript must stay inside Rust.
    const send=RustChannel.prototype.send,receive=RustChannel.prototype.receive;
    let cacheChannel,misses=0,received=0;
    RustChannel.prototype.send=function(line){
      if(line.includes('"archive_cache"'))cacheChannel=this;
      return send.call(this,line);
    };
    RustChannel.prototype.receive=function(line){
      received+=Buffer.byteLength(line);
      if(this===cacheChannel){
        const packet=JSON.parse(line);
        if(Array.isArray(packet.value)){
          misses++;cacheChannel=undefined;
          line=JSON.stringify({...packet,value:packet.value.map(()=>null)});
        }
      }
      return receive.call(this,line);
    };
    try{
      assert.equal(await readCodexThreadCompletion(archiveId),4400);
      assert.equal(misses,1);
      assert(received<Buffer.byteLength(largeBody)/10,'completion should only return metadata');
      await fs.writeFile(archivePath,zstdCompressSync(Buffer.from(lifecycle(4500,'turn_aborted'))));
      assert.equal((await readCodexThreadCompletions([archiveId]))[archiveId],0);
      assert.equal(misses,2);
    }finally{RustChannel.prototype.send=send;RustChannel.prototype.receive=receive;}

    const id=archiveId,name=path.basename(archivePath,'.zst'),file=archivePath;
    const eventId='history:'+id+':'+name+':1';
    const image='data:image/png;base64,'+Buffer.alloc(480000,17).toString('base64');
    const message={type:'response_item',timestamp:new Date(5000).toISOString(),payload:{
      type:'message',role:'user',content:[{type:'input_text',text:'message'},{type:'input_image',image_url:image}]
    }};
    const first=zstdCompressSync(Buffer.from(JSON.stringify(message)+'\n'));
    const last=zstdCompressSync(Buffer.from('{"type":"other"}\n'.repeat(50000)));
    const actions=[];
    let failId,leaked=false;
    RustChannel.prototype.send=function(line){
      const req=JSON.parse(line);
      if(req.op==='history'){
        actions.push(req.input.kind);
        if(actions.length===1)failId=req.id;
      }
      return send.call(this,line);
    };
    RustChannel.prototype.receive=function(line){
      leaked ||= line.includes('ERERERERERERERER');
      const res=JSON.parse(line);
      if(res.id===failId&&Object.hasOwn(res,'value'))line=JSON.stringify({id:res.id,error:'fixture'});
      return receive.call(this,line);
    };
    try{
      await fs.writeFile(file,Buffer.concat([first,last]));
      await assert.rejects(readCodexThreadEventById(id,eventId),/历史读取失败/);
      assert.deepEqual(actions,['lines']);
      assert.equal(leaked,false);
      await fs.writeFile(file,Buffer.concat([first,last.subarray(0,-1)]));
      await assert.rejects(readCodexThreadEventById(id,eventId),/历史读取失败/);
      assert.deepEqual(actions,['lines','lines']);
      const {rustRead}=await import('../dist/services/rustRead.js');
      const images=[];
      const result=await rustRead('history',{kind:'image',file,line:1,imageIndex:0},chunk=>images.push(...chunk));
      assert.equal(result,null);
      assert.deepEqual(images,[]);
      assert.equal(leaked,false);
    }finally{RustChannel.prototype.send=send;RustChannel.prototype.receive=receive;}
  }finally{fs.open=original;if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous;assert(path.resolve(home).startsWith(root+path.sep));await fs.rm(home,{recursive:true,force:true})}
}
