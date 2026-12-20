import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {AgentSessions} from '../src/services/agentSessions.ts';
import {conversationBlocks,retainCompleteConversationEvents} from '../public/console-core.js';
const sha=text=>createHash('sha256').update(text).digest('hex');
const answers=(events,id)=>conversationBlocks(events,id).filter(b=>b.type==='message.delta'&&b.phase==='final_answer');
function fixture(t){
 const threads=[],events=[],meta=new Map();let child;
 const store={threads,readAgentMeta:id=>meta.get(id),writeAgentMeta:(id,value)=>meta.set(id,value),async upsertThread(value){let row=threads.find(r=>r.id===value.id);if(row)Object.assign(row,value);else threads.push(value);return row;}};
 const launch=(_command,args)=>{let resolve;const done=new Promise(r=>resolve=r),stdout=new PassThrough(),stderr=new PassThrough();child={args,stdin:new PassThrough(),stdout,stderr,then:done.then.bind(done),exitBeforeDrain(){resolve({exitCode:0});},write(value){stdout.write(JSON.stringify(value)+'\n');},end(value,newline=true){if(value)stdout.write(JSON.stringify(value)+(newline?'\n':''));stdout.end();resolve({exitCode:0});},kill(){stdout.end();resolve({exitCode:1});}};return child;};
 const manager=new AgentSessions(store,{publish:e=>events.push(e)},launch,undefined,undefined,async()=>({command:'agy',source:'path'}));manager.models=async()=>[{model:'antigravity::default'}];
// The validation gate reads the per-agent picker source, not the merged list.
manager.pickerSources.set('antigravity',[{model:'antigravity::default'}]);
manager.pickerStamps.set('antigravity',undefined);
 const start=async(options={})=>{await manager.handle({type:'thread.start',initialText:'fixture',model:'antigravity::default',permission:'auto',...options});return threads[0].id;};
 const settle=async()=>{for(let i=0;i<200&&threads.some(row=>manager.owns(row.id));i++)await new Promise(r=>setTimeout(r,5));assert(threads.every(row=>!manager.owns(row.id)));};
 t.after(async()=>{child?.end();await settle();});return {events,threads,start,settle,get child(){return child}};
}
const delta=(text,index=1)=>({event:'step_update',step_update:{step_type:'agent_response',step_index:index,text_delta:text}});
const final=text=>({event:'result',result:{status:'SUCCESS',response:text}});

test('AGY delegated sessions use the native plugin schema without persisting a shared parent identity',async t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'cmc-agy-plugin-')),previous=process.env.USERPROFILE;
 process.env.USERPROFILE=home;
 t.after(()=>{if(previous===undefined)delete process.env.USERPROFILE;else process.env.USERPROFILE=previous;fs.rmSync(home,{recursive:true,force:true});});
 const f=fixture(t),id=await f.start({permission:'full',subagentPolicy:{version:1,approval:'full',source:'fixture',readOnly:false,writablePaths:null}});
 assert(!f.child.args.includes('--settings'));assert(f.child.args.includes('--dangerously-skip-permissions'));
 const root=path.join(home,'.gemini','config','plugins','cmc-gateway-subagents');
 assert.equal(JSON.parse(fs.readFileSync(path.join(root,'plugin.json'))).name,'Codex Mobile Control Subagents');
 const servers=JSON.parse(fs.readFileSync(path.join(root,'mcp_config.json'))).mcpServers;
 assert.deepEqual(Object.keys(servers),['cmc']);
 assert.equal(path.basename(servers.cmc.command),process.platform==='win32'?'cmc-mcp-stdio.exe':'cmc-mcp-stdio');
 assert.deepEqual(servers.cmc.args,[process.execPath,'--gateway','--agy-plugin']);
 assert.equal(servers.cmc.env,undefined);
 assert(!fs.readFileSync(path.join(root,'mcp_config.json'),'utf8').includes(id));
 f.child.end(final('done'));await f.settle();assert.equal(f.threads[0].status,'completed');
});
test('AGY native final answer stays separate from its streamed progress',async t=>{
 const f=fixture(t),id=await f.start(),expected='中文🙂前半\n后半必须保留 END';f.child.write(delta(expected.slice(0,8)));f.child.end(final(expected));await f.settle();
 assert.deepEqual(answers(f.events,id).map(b=>b.text),[expected]);assert.equal(f.threads[0].status,'completed');assert(f.events.some(e=>e.type==='message.delta'&&e.phase==='commentary'&&e.text===expected.slice(0,8)));
});
test('AGY Unicode byte chunks and final line without newline survive early process exit notification',async t=>{
 const f=fixture(t),id=await f.start(),expected='开始汉字👨‍👩‍👧‍👦🙂\n'.repeat(100)+'尾部 END';const partial=expected.slice(0,800);
 const bytes=Buffer.from(JSON.stringify(delta(partial))+'\n'+JSON.stringify(final(expected)));
 f.child.exitBeforeDrain();for(let offset=0;offset<bytes.length;offset+=3)f.child.stdout.write(bytes.subarray(offset,offset+3));f.child.stdout.end();await f.settle();
 assert.equal(sha(answers(f.events,id).map(e=>e.text).join('')),sha(expected));assert.equal(f.threads[0].status,'completed');
});
test('AGY interleaved tools, duplicate final and late partial preserve the final answer exactly once',async t=>{
 const f=fixture(t),id=await f.start();f.child.write(delta('分析前言',1));f.child.write({event:'step_update',step_update:{step_type:'tool',step_index:2,tool_name:'view_file',state:'DONE',tool_info:{output:'fixture'}}});
 f.child.write(delta('最终回答',3));f.child.write(final('最终回答及尾部'));f.child.write(final('最终回答及尾部'));f.child.write(delta('及',3));f.child.end();await f.settle();
 assert.deepEqual(answers(f.events,id).map(b=>b.text),['最终回答及尾部']);assert.equal(f.threads[0].status,'completed');
});
test('AGY progress can differ from the native final answer without becoming a false failure',async t=>{
 const f=fixture(t),id=await f.start();f.child.write(delta('工作进展'));f.child.end(final('最终内容'));await f.settle();assert.equal(f.threads[0].status,'completed');assert.deepEqual(answers(f.events,id).map(b=>b.text),['最终内容']);assert(!f.events.some(e=>e.type==='error'));
});
test('AGY final response may omit streamed trailing whitespace without failing or duplicating the answer',async t=>{
  for(const tail of ['\n','\r\n','  \n']){
    const f=fixture(t),id=await f.start(),text='本轮完整答复🙂';
    f.child.write(delta(text+tail,35));f.child.write(final(text));f.child.end(final(text+'\n'));
    await f.settle();
    assert.deepEqual(answers(f.events,id).map(b=>b.text),[text]);
    assert.equal(f.threads[0].status,'completed');assert(!f.events.some(e=>e.type==='error'));
  }
});
test('long streamed replies remain whole when the live Web event buffer exceeds its old limit',()=>{
 const id='antigravity-fixture',expected=Array.from({length:12050},(_,i)=>'汉🙂'+i+'|').join('');
 const rows=[{type:'user.message',threadId:id,text:'fixture'},...Array.from({length:12050},(_,i)=>({type:'message.delta',threadId:id,itemId:'answer',text:'汉🙂'+i+'|'}))];
 const retained=retainCompleteConversationEvents(rows,10000);assert.equal(retained[0].type,'user.message');assert.equal(sha(conversationBlocks(retained,id).filter(b=>b.type==='message.delta').map(b=>b.text).join('')),sha(expected));
});
test('AGY post-result wake-up steps supersede an earlier intermediate result on final_answer',async t=>{
 const f=fixture(t),id=await f.start();
 f.child.write(delta('正在执行构建，等待完成…',10));
 f.child.write(final('正在执行构建，等待完成…'));
 f.child.write({event:'step_update',step_update:{step_type:'tool',step_index:11,tool_name:'run_command',state:'DONE',tool_info:{output:'ok'}}});
 f.child.write(delta('最终已验证完成，全部通过。',12));
 f.child.end();await f.settle();
 assert.deepEqual(answers(f.events,id).map(b=>b.text),['最终已验证完成，全部通过。']);
 assert.equal(f.threads[0].status,'completed');
});
