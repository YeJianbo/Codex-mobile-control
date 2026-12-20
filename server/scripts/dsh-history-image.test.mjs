import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// DSH_HOME must be set before the dist modules construct their native
// session singleton, so the imports below stay dynamic.
const home=fs.mkdtempSync(path.join(os.tmpdir(),'cmc-dsh-history-image-'));
process.env.DSH_HOME=home;
const hex='ab'.repeat(32);
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=','base64');
const object=path.join(home,'attachments','v1','objects',hex.slice(0,2),hex);
fs.mkdirSync(path.dirname(object),{recursive:true});fs.writeFileSync(object,png);
const outside=path.join(home,'outside.png');fs.writeFileSync(outside,png);
const at=1760000000000;
const rows=[
  {type:'session',version:4,id:'s1',cwd:'F:/fixture',createdAt:at},
  {type:'turn/start',seq:1,time:at+100,data:{turn:1}},
  {type:'user/message',seq:2,time:at+200,data:{id:'u1',source:{kind:'user',rpcId:'req-1'},content:[
    {type:'text',text:'看图'},{type:'image',attachment:{attachmentId:'sha256:'+hex,mediaType:'image/png',bytes:png.length,name:'截图.png'}}]}},
  {type:'user/message',seq:3,time:at+300,data:{id:'u2',source:{kind:'user',rpcId:'req-2'},content:[
    {type:'image',path:outside},{type:'text',text:'外图'}]}},
];
const sessionDir=path.join(home,'sessions','ws','sess1');
fs.mkdirSync(sessionDir,{recursive:true});
fs.writeFileSync(path.join(sessionDir,'session.v4.jsonl'),rows.map(row=>JSON.stringify(row)).join('\n'));

test('deepseek history-image serves native attachment objects and rejects outside paths',async t=>{
  t.after(()=>{delete process.env.DSH_HOME;fs.rmSync(home,{recursive:true,force:true});});
  const {readCodexHistoryImageSource}=await import('../dist/services/codexSessions.js');
  const {deepseekNativeSessions}=await import('../dist/services/deepseekNativeSessions.js');
  const session=await deepseekNativeSessions.read('deepseek-s1');
  const [first,second]=session.events.filter(event=>event.type==='user.message');
  assert.equal(first.attachments.length,1);
  const source=await readCodexHistoryImageSource('deepseek-s1',first.eventId,0,[]);
  assert.equal(source.embedded.mime,'image/png');
  assert.deepEqual(source.embedded.bytes,png);
  assert.equal(await readCodexHistoryImageSource('deepseek-s1',first.eventId,3,[]),null,'out-of-range indexes are not served');
  assert.equal(second.attachments.length,1);
  assert.equal(await readCodexHistoryImageSource('deepseek-s1',second.eventId,0,[]),null,'paths outside the attachments root are not served');
  assert.equal(await readCodexHistoryImageSource('deepseek-nope',first.eventId,0,[]),null);
});
