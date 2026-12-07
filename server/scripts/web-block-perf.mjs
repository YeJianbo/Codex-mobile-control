// Cost of the pure step every Web render pays: turning stored events into
// conversation blocks. It is the only part of the Web timeline that scales with
// history length, and it runs on each render, so it is worth a number of its own.
//
// This is a CPU measurement of the shipped module, not a browser paint timing.
import {performance} from 'node:perf_hooks';
import {conversationBlocks,groupToolActivity} from '../public/console-core.js';

const threadId='pi-perf-blocks';
const events=[{type:'turn.started',threadId,turnId:'t0',eventId:'e0',createdAt:new Date().toISOString()}];
for(let index=1;index<1000;index++){
  const type=index===999?'turn.completed':'message.delta';
  events.push({type,threadId,turnId:'t0',itemId:'reply',eventId:`e${index}`,
    ...(type==='message.delta'?{text:`第 ${index} 行：长历史合成正文。\n`}:{status:'completed'}),
    createdAt:new Date().toISOString()});
}
// A second shape with the tool activity the grouping pass has to fold.
const withTools=[];
for(let index=0;index<200;index++){
  withTools.push({type:'tool.started',threadId,turnId:`t${index}`,itemId:`tool-${index}`,eventId:`ts-${index}`,title:'运行命令',detail:'npm test'});
  withTools.push({type:'tool.output',threadId,turnId:`t${index}`,itemId:`tool-${index}`,eventId:`to-${index}`,text:'ok\n'});
  withTools.push({type:'tool.completed',threadId,turnId:`t${index}`,itemId:`tool-${index}`,eventId:`tc-${index}`,status:'ok'});
}

function summarize(values){
  const sorted=values.slice().sort((a,b)=>a-b);
  const at=q=>sorted[Math.min(sorted.length-1,Math.floor((sorted.length-1)*q))];
  return {count:sorted.length,p50:Math.round(at(0.5)*100)/100,p95:Math.round(at(0.95)*100)/100,max:Math.round(sorted.at(-1)*100)/100};
}

function measure(label,source,rounds=30){
  const times=[];
  let blocks;
  for(let round=0;round<rounds;round++){
    const started=performance.now();
    blocks=groupToolActivity(conversationBlocks(source,threadId),{running:false});
    times.push(performance.now()-started);
  }
  return {label,events:source.length,blocks:blocks.length,...summarize(times)};
}

const report={generatedAt:new Date().toISOString(),node:process.version,
  results:[measure('1000 events, one long reply',events),measure('600 tool events, 200 tool calls',withTools)]};
console.log(JSON.stringify(report,null,2));
