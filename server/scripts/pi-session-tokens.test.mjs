import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {readPiSessionTokens} from '../src/services/piSessionTokens.ts';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'cmc-pi-tokens-'));
const session='1234abcd-0000-4000-8000-123456789abc';
const file=path.join(root,'project','2026-11-12T13-05-35-502Z_'+session+'.jsonl');
const line=value=>JSON.stringify(value)+'\n';
fs.mkdirSync(path.dirname(file),{recursive:true});

function write(lines){
  fs.writeFileSync(file,lines);
}
const assistant=(id,usage)=>({type:'message',id,timestamp:'2026-11-12T13:00:00.000Z',message:{role:'assistant',model:'deepseek-v4.1-flash',usage}});
const base=[
  {type:'session',id:session,timestamp:'2026-11-12T13:00:00.000Z'},
  {type:'message',id:'u1',message:{role:'user',content:'hi'}},
  assistant('a1',{input:100,cacheRead:900,cacheWrite:0,output:50,reasoning:10,totalTokens:1050}),
  assistant('a1',{input:100,cacheRead:900,cacheWrite:0,output:50,reasoning:10,totalTokens:1050}),
  assistant('a2',{input:10,cacheRead:1000,cacheWrite:0,output:20,reasoning:0,totalTokens:1030}),
];

test('pi session totals come from the native request log without duplicates',async ()=>{
  write(base.map(line).join(''));
  const tokens=await readPiSessionTokens(session,root);
  assert.deepEqual({input:tokens.input,cached:tokens.cached,output:tokens.output,reasoning:tokens.reasoning,total:tokens.total,last:tokens.last,context:tokens.context},
    {input:2010,cached:1900,output:70,reasoning:10,total:2080,last:1030,context:1030});
});

test('a newer cache signature includes requests appended after the first read',async ()=>{
  write(base.concat([assistant('a3',{input:1,cacheRead:2000,cacheWrite:5,output:7,totalTokens:2013})]).map(line).join(''));
  const tokens=await readPiSessionTokens(session,root);
  assert.equal(tokens.cached,3900);
  assert.equal(tokens.input,4016);
  assert.equal(tokens.total,4093);
  assert.equal(tokens.last,2013);
});

test('compaction after the last request makes context unknown instead of stale',async ()=>{
  write(base.concat([{type:'compaction',id:'c1',timestamp:'2026-11-12T13:10:00.000Z'}]).map(line).join(''));
  const tokens=await readPiSessionTokens(session,root);
  assert.equal(tokens.context,null);
  assert.equal(tokens.contextState,'awaiting_usage');
  assert.equal(tokens.last,1030);
});

test('a missing or mismatched session file is unknown, not zero',async ()=>{
  assert.equal(await readPiSessionTokens('0000abcd-0000-4000-8000-000000000000',root),null);
  assert.equal(await readPiSessionTokens('../escape',root),null);
});

test('summary usage is counted once without treating summary input as chat context',async ()=>{
  const summary={type:'compaction',id:'summary',timestamp:'2026-11-12T13:10:00.000Z',usage:{input:200,cacheRead:100,output:30,reasoning:5,totalTokens:330}};
  write(base.concat([summary,summary]).map(line).join(''));
  const tokens=await readPiSessionTokens(session,root);
  assert.equal(tokens.input,2310);assert.equal(tokens.cached,2000);assert.equal(tokens.output,100);assert.equal(tokens.total,2410);
  assert.equal(tokens.last,1030);assert.equal(tokens.context,null);assert.equal(tokens.contextState,'awaiting_usage');
});
