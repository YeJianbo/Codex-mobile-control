import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import WebSocket from 'ws';

process.env.NODE_TLS_REJECT_UNAUTHORIZED='0';

const url=process.argv[2];
if(!url)throw Error('请传入带 token 的 WebSocket URL');
const requestId=randomUUID();
const timeout=setTimeout(()=>finish({ok:false,requestId,reason:'timeout'},2),120000);
const socket=new WebSocket(url);
const events=[];
let finished=false;
let activeThreadId='';
// The authenticated socket replays unrelated global traffic. Keep this as a
// durable acceptance record, but do not dump the full stream to the terminal.
const receiptPath=new URL('../../artifacts/zcode-live-send-smoke.json',import.meta.url);

async function finish(result,exitCode){
  if(finished)return;
  finished=true;
  clearTimeout(timeout);
  await writeFile(receiptPath,JSON.stringify(result,null,2));
  const {events:recorded,...summary}=result;
  process.stdout.write(JSON.stringify({...summary,eventCount:Array.isArray(recorded)?recorded.length:0})+'\n');
  socket.close();
  setTimeout(()=>process.exit(exitCode),50);
}

socket.on('open',()=>socket.send(JSON.stringify({
  type:'thread.start',
  requestId,
  projectPath:'F:\\Code\\Codex-mobile-control',
  model:'zcode::account%3Abigmodel-start-plan/GLM-5.3-Flash',
  initialText:'新会话发送通道自检：只回复 NEW_OK。',
})));

socket.on('message',raw=>{
  const event=JSON.parse(raw.toString());
  if(event.requestId===requestId||event.threadId===activeThreadId)events.push(event);
  if(event.type==='error'&&event.requestId===requestId)finish({ok:false,requestId,events},1);
  if(event.type==='thread.started'&&event.requestId===requestId){
    const threadId=event.threadId;
    activeThreadId=threadId;
    const deadline=Date.now()+120000;
    const wait=async()=>{
      while(Date.now()<deadline){
        await new Promise(resolve=>setTimeout(resolve,4000));
        const response=await fetch(new URL(`/api/threads/${encodeURIComponent(threadId)}/events?turns=2`,url.replace(/^wss:/,'https:').replace(/\/ws\?.*$/,'')),{headers:{authorization:url.match(/[?&]token=([^&]+)/)?.[1]===undefined?undefined:`Bearer ${decodeURIComponent(url.match(/[?&]token=([^&]+)/)[1])}`}});
        const page=await response.json();
        const user=(page.events||[]).findLast(entry=>entry.type==='user.message'&&entry.text.includes('NEW_OK'));
        const answer=(page.events||[]).findLast(entry=>entry.type==='message.delta'&&entry.turnId===user?.turnId);
        if(user&&answer&&page.status==='completed')finish({ok:true,requestId,threadId,user:user.text,answer:answer.text,events},0);
      }
    };
    wait().catch(error=>finish({ok:false,requestId,threadId,error:String(error?.message||error),events},1));
  }
});

socket.on('error',error=>finish({ok:false,requestId,error:String(error?.message||error),events},1));
