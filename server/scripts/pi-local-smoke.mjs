// Exercises the installed Pi NATIVE adapter against an isolated local
// OpenAI-compatible endpoint. No real model is called and no user session is
// touched.
//
// Run with `node --import tsx scripts/pi-local-smoke.mjs` to exercise src (same
// loader convention as pi-rpc-adapter.test.mjs); plain node falls back to the
// last built dist.
//
// This replaces the pi-acp version: it proved the old ACP path, so passing it
// said nothing about the native RPC session Pi actually runs now.
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const {readPiRpcCatalog,piRpc}=await import('../src/services/piRpcAdapter.ts').catch(()=>import('../dist/services/piRpcAdapter.js'));
// Pooled connections outlive a turn by design (that is what makes resume cheap),
// so a short-lived script must close the pool explicitly or its child keeps the
// event loop alive.
const {closeAllPiRpc}=await import('../src/services/piRpc.ts').catch(()=>import('../dist/services/piRpc.js'));

const dir=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-pi-native-smoke-'));
const server=http.createServer((request,response)=>{
  request.resume();
  request.on('end',()=>{
    response.writeHead(200,{'content-type':'text/event-stream'});
    const event=value=>response.write(`data: ${JSON.stringify(value)}\n\n`);
    event({id:'local-smoke',object:'chat.completion.chunk',created:1,model:'local-test',choices:[{index:0,delta:{role:'assistant',content:'NATIVE_OK'},finish_reason:null}]});
    event({id:'local-smoke',object:'chat.completion.chunk',created:1,model:'local-test',choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}});
    response.end('data: [DONE]\n\n');
  });
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const port=server.address().port;
process.env.PI_CODING_AGENT_DIR=dir;
await fs.writeFile(path.join(dir,'models.json'),JSON.stringify({providers:{localtest:{baseUrl:`http://127.0.0.1:${port}/v1`,api:'openai-completions',apiKey:'local-only',models:[{id:'local-test',name:'Local test',contextWindow:4096,maxTokens:512}]}}}));
await fs.writeFile(path.join(dir,'settings.json'),JSON.stringify({defaultProvider:'localtest',defaultModel:'local-test',quietStartup:true}));

/** Collect the adapter's JSONL records for one run. */
async function runOnce(options){
  const run=piRpc({cwd:dir,model:'localtest/local-test',permission:'full',content:[{type:'text',text:options.text}],approve:async()=>false,...(options.session?{session:options.session}:{})});
  const records=[];
  run.stdout.on('data',chunk=>{
    for(const line of chunk.toString('utf8').split('\n'))if(line.trim())records.push(JSON.parse(line));
  });
  const dispatch=await run.promptDispatch;
  const result=await run;
  return {dispatch,result,records};
}

try{
  // 1. The native catalog must expose the configured provider through the RPC
  //    client (not through pi-acp, whose list was always empty).
  const catalog=await readPiRpcCatalog();
  if(!catalog.models.some(model=>model.model==='pi::localtest/local-test'))throw Error('Pi native catalog is missing the configured model');
  if(!catalog.supportedCommands.includes('compact'))throw Error('Pi native catalog lost the compact command');

  // 2. A real native turn: prompt → streamed text → agent_settled → result.
  const first=await runOnce({text:'Reply briefly.'});
  const text=first.records.filter(r=>r.type==='assistant').flatMap(r=>r.message.content).filter(part=>part.type==='text').map(part=>part.text).join('');
  const terminal=first.records.find(r=>r.type==='result');
  if(first.result.exitCode!==0||!text.includes('NATIVE_OK'))throw Error(`Pi native prompt failed: ${JSON.stringify(first.records).slice(-1500)}`);
  if(!terminal||terminal.is_error)throw Error('Pi native turn did not end with a successful result record');
  if(!first.dispatch.session)throw Error('Pi native turn did not report its session id');

  // 3. Resume the same native session: the second process must reopen it by id.
  const second=await runOnce({text:'Continue.',session:first.dispatch.session});
  const resumedText=second.records.filter(r=>r.type==='assistant').flatMap(r=>r.message.content).filter(part=>part.type==='text').map(part=>part.text).join('');
  if(second.result.exitCode!==0||!resumedText.includes('NATIVE_OK'))throw Error(`Pi native resume failed: ${JSON.stringify(second.records).slice(-1500)}`);
  if(second.dispatch.session!==first.dispatch.session)throw Error(`Pi native resume changed the session id: ${first.dispatch.session} → ${second.dispatch.session}`);

  console.log(JSON.stringify({ok:true,transport:'pi-native-rpc',catalogModels:catalog.models.length,session:first.dispatch.session,firstText:text.slice(0,80),resumedText:resumedText.slice(0,80)}));
}finally{
  await closeAllPiRpc().catch(()=>undefined);
  await new Promise(resolve=>server.close(resolve));
  // The Pi child may still be releasing its session file when we get here, so a
  // locked temp dir is not a test failure — retry briefly, then leave it.
  for(let attempt=0;attempt<10;attempt++){
    try{
      const relative=path.relative(os.tmpdir(),dir);
      if(relative.startsWith('cmc-pi-native-smoke-')&&!relative.includes(path.sep))await fs.rm(dir,{recursive:true,force:true});
      break;
    }catch(error){
      if(attempt===9)console.warn(`临时目录未清理：${error.message}`);
      await new Promise(resolve=>setTimeout(resolve,200));
    }
  }
}
