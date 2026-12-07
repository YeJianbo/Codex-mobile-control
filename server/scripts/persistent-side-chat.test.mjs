import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import {registerThreadToolsRoutes} from '../src/services/threadToolsRoutes.ts';

const parent='11111111-1111-4111-8111-111111111111',other='33333333-3333-4333-8333-333333333333',child='22222222-2222-4222-8222-222222222222';

test('side chat mapping survives reload and isolates parents and closed sides',async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-side-persistent-'));
  const previous=process.env.CODEX_MOBILE_CONTROL_HOME;process.env.CODEX_MOBILE_CONTROL_HOME=home;
  let store;
  try{
    const {StateStore}=await import('../src/services/stateStore.ts');
    store=new StateStore();await store.load();store.bindSideChat(parent,child);
    for(let i=0;i<4;i++){
      await store.appendEvent({type:'user.message',threadId:child,turnId:`turn-${i}`,eventId:`message-${i}`,text:`side ${i}`});
      await store.appendEvent({type:'turn.started',threadId:child,turnId:`turn-${i}`,eventId:`started-${i}`});
    }
    store.close();
    store=new StateStore();await store.load();
    assert.equal(store.sideChat(parent),child);assert.equal(store.sideChat(other),undefined);assert.equal(store.sideParent(child),parent);
    assert.equal((await store.readThreadEvents(child)).filter(event=>event.type==='user.message').length,4);
    store.closeSideChat(child);assert.equal(store.sideChat(parent),undefined);assert.equal(store.sideParent(child),parent);
    store.bindSideChat(parent,other);assert.equal(store.sideChat(parent),other);
  }finally{
    await (await import('../src/services/historyWorkers.ts')).closeHistoryWorkers();
    store?.close();if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;
    await fs.rm(home,{recursive:true,force:true});
  }
});

test('concurrent opens reuse a single durable fork and never touch the parent',async()=>{
  const mappings=new Map(),reverse=new Map();let forks=0;
  const store={sideChat:id=>mappings.get(id),sideParent:id=>reverse.get(id),bindSideChat:(p,c)=>{mappings.set(p,c);reverse.set(c,p)}};
  const sessions={forkThread:async(id,options)=>{forks++;assert.equal(id,parent);assert.equal(options.ephemeral,false);await new Promise(resolve=>setTimeout(resolve,20));return {thread:{id:child}}}};
  const app=Fastify();registerThreadToolsRoutes(app,{store,sessions,codex:{},authorize:async()=>{}});
  try{
    const responses=await Promise.all(Array.from({length:4},()=>app.inject({method:'POST',url:`/api/threads/${parent}/side`,payload:{}})));
    assert.ok(responses.every(response=>response.statusCode===200&&response.json().thread.id===child));assert.equal(forks,1);
    assert.equal((await app.inject({method:'POST',url:`/api/threads/${parent}/side`,payload:{}})).json().thread.id,child);assert.equal(forks,1);
  }finally{await app.close()}
});
