import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
