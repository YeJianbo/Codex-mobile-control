import fs from 'node:fs';import path from 'node:path';import {DatabaseSync} from 'node:sqlite';import {parentPort,workerData} from 'node:worker_threads';
import {nativeSpeedDb,nativeSpeedRow,nativeDimensionsAt,nativeSessionTitle,nativeSessionGroups} from './native-speed.mjs';
let cancelled=false;parentPort.on('message',m=>{if(m==='cancel')cancelled=true;});
const cache=nativeSpeedDb(workerData.file);let history,state,analytics,encoder;
// Partial covering index for NativeSpeedService.session(): without it the
// planner searches items_request by session and then does a table lookup
// per row to reach tokens/start/phase/reason. The predicate is exactly
// session()'s filter, so only measured rows enter the index (26.6k of
// 323k on the production db): measured on a copy, build ~140ms and the
// largest-session aggregate ~22ms -> ~1ms, with no table touches when the
// 150MB db is cache-cold. Built here in the indexer thread rather than in
// nativeSpeedDb so read-path constructors on the main thread / query
// workers never pay the one-time build or race it; IF NOT EXISTS keeps
// later runs a schema check. Readers fall back to the old plan until this
// first build finishes, with identical results.
cache.exec("CREATE INDEX IF NOT EXISTS items_session_speed ON items(session,end_ms,start_ms,tokens,phase,reason) WHERE reason IS NULL AND tokens>0 AND (end_ms-start_ms)>=1000 AND COALESCE(phase,'')<>'reasoning'");
function newest(prefix){return fs.readdirSync(workerData.home).filter(n=>new RegExp('^'+prefix+'_[0-9]+[.]sqlite$').test(n)).sort((a,b)=>Number(b.match(/_(\d+)[.]sqlite$/)[1])-Number(a.match(/_(\d+)[.]sqlite$/)[1]))[0];}
try{
  const historyName=newest('thread_history'),stateName=newest('state');
  if(!historyName||!stateName){parentPort.postMessage({running:false,available:false});}
  else {
    history=new DatabaseSync(path.join(workerData.home,historyName),{readOnly:true});state=new DatabaseSync(path.join(workerData.home,stateName),{readOnly:true});
    for(const db of [history,state])db.exec('PRAGMA busy_timeout=1000;');
    if(fs.existsSync(workerData.analyticsFile))analytics=new DatabaseSync(workerData.analyticsFile,{readOnly:true});
    const columns=new Set(state.prepare('PRAGMA table_info(threads)').all().map(c=>c.name));
    const optional=['name','preview','first_user_message','agent_nickname','agent_role','agent_path'].map(c=>columns.has(c)?c:'NULL AS '+c).join(',');
    const groups=nativeSessionGroups(workerData.home),wanted=workerData.sessionId?groups.get(workerData.sessionId)||new Set([workerData.sessionId]):null;
    const allThreads=state.prepare('SELECT id,title,cwd,model_provider,'+optional+' FROM threads ORDER BY updated_at DESC').all();
    const owners=new Map();for(const thread of allThreads)for(const id of groups.get(thread.id)||[thread.id])if(!owners.has(id))owners.set(id,thread);
    const threads=wanted?allThreads.filter(thread=>wanted.has(thread.id)):allThreads;
    // A resumed Codex thread appends a second uuid to its rollout file and keeps
    // writing items under that id, which never appears in state.threads. Enumerate
    // every thread that has items in the history db so those segments are indexed.
    const known=new Set(threads.map(thread=>thread.id));
    for(const id of wanted||history.prepare('SELECT DISTINCT thread_id FROM thread_items').all().map(row=>row.thread_id)){
      if(!id||known.has(id))continue;
      threads.push({...owners.get(id),id});known.add(id);
    }
    const query=history.prepare("SELECT thread_id,turn_id,item_id,item_json,started_at_ms,completed_at_ms,updated_at_ordinal FROM thread_items WHERE thread_id=? AND item_type='agentMessage' AND updated_at_ordinal>? ORDER BY updated_at_ordinal,item_id LIMIT 250");
    const reasoningQuery=history.prepare("SELECT thread_id,turn_id,item_id,item_type,started_at_ms,completed_at_ms,updated_at_ordinal FROM thread_items WHERE thread_id=? AND item_type='reasoning' AND updated_at_ordinal>? ORDER BY updated_at_ordinal,item_id LIMIT 250");
    const reasoningCursor=cache.prepare('INSERT OR REPLACE INTO reasoning_cursors VALUES(?,?)');
    const save=cache.prepare('INSERT OR REPLACE INTO items(session,item,turn_id,model,start_ms,end_ms,tokens,characters,reason,tier,effort,phase) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)'),cursor=cache.prepare('INSERT OR REPLACE INTO cursors VALUES(?,?)'),title=cache.prepare('INSERT INTO sessions VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,cwd=excluded.cwd,provider=excluded.provider WHERE sessions.title IS NOT excluded.title OR sessions.cwd IS NOT excluded.cwd OR sessions.provider IS NOT excluded.provider');
    // Hoisted out of the per-thread loop: these used to be re-prepared for
    // every thread (the events query per turn), on top of the indexing work.
    const cursorOf=cache.prepare('SELECT ordinal FROM cursors WHERE session=?'),reasoningCursorOf=cache.prepare('SELECT ordinal FROM reasoning_cursors WHERE session=?'),maxOrdinal=history.prepare('SELECT MAX(updated_at_ordinal) n FROM thread_items WHERE thread_id=?'),missingOf=cache.prepare('SELECT item,turn_id,end_ms,model,tier,effort FROM items WHERE session=? AND (model IS NULL OR tier IS NULL OR effort IS NULL)');
    const eventQueries=new Map(),eventsQuery=marks=>{let stmt=eventQueries.get(marks);if(!stmt){stmt=analytics.prepare(`SELECT time,model,tier,effort FROM events WHERE key>=? AND key<? AND session IN (${marks}) AND +kind='token' AND (model IS NOT NULL OR tier IS NOT NULL) ORDER BY +time`);eventQueries.set(marks,stmt);}return stmt;};
    let completedThreads=0,items=0,lastReport=0;
    for(const thread of threads){if(cancelled)break;title.run(thread.id,nativeSessionTitle(thread),thread.cwd||'',thread.model_provider||'');
      let offset=cursorOf.get(thread.id)?.ordinal??-1;
      const max=maxOrdinal.get(thread.id)?.n;if(max!=null&&max<offset)offset=-1;
      let reasoningOffset=reasoningCursorOf.get(thread.id)?.ordinal??-1;
      if(max!=null&&max<reasoningOffset)reasoningOffset=-1;
      const missing=missingOf.all(thread.id);
      if((max==null||max===offset)&&(!analytics||!missing.length)&&(max==null||reasoningOffset===max)){completedThreads++;continue;}
      // 只按主键前缀找需要的 turn；+kind/+time 避免 SQLite 为排序选择日志时间索引而全表扫描。
      const ids=[...(groups.get(thread.id)||[thread.id])],marks=ids.map(()=>'?').join(',');
      const events=new Map(),dimensionsAt=(turn,end)=>{if(analytics&&!events.has(turn)){const prefix='token:'+turn+':';try{events.set(turn,eventsQuery(marks).all(prefix,prefix+'\uffff',...ids));}catch{events.set(turn,[]);}}return nativeDimensionsAt(events,turn,end);};
      // Tokenize and resolve dimensions before BEGIN: holding the write
      // transaction across encodes/analytics queries kept the cache db
      // write-locked for the whole batch for no benefit.
      while(!cancelled){const batch=query.all(thread.id,offset);if(!batch.length){if(max!=null&&max!==offset)cursor.run(thread.id,max);break;}if(!encoder)encoder=(await import('tiktoken')).get_encoding('o200k_base');const prepared=batch.map(row=>{const dimensions=dimensionsAt(row.turn_id,row.completed_at_ms),r=nativeSpeedRow(row,dimensions.model,text=>encoder.encode(text,[],[]).length,dimensions.tier,dimensions.effort);return {row,values:[r.session,r.item,r.turn,r.model,r.start??null,r.end??null,r.tokens,r.characters,r.reason,r.tier,r.effort,r.phase]};});cache.exec('BEGIN');try{for(const {row,values} of prepared){save.run(...values);offset=row.updated_at_ordinal;items++;}cursor.run(thread.id,offset);cache.exec('COMMIT');}catch(e){cache.exec('ROLLBACK');throw e;}await new Promise(resolve=>setTimeout(resolve,5));}
      // Reasoning timestamps fill per-request speed gaps without reading or
      // retaining hidden reasoning text, and without re-tokenizing older answers.
      while(!cancelled){
        const batch=reasoningQuery.all(thread.id,reasoningOffset);
        if(!batch.length){if(max!=null&&max!==reasoningOffset)reasoningCursor.run(thread.id,max);break;}
        const prepared=batch.map(row=>{const dimensions=dimensionsAt(row.turn_id,row.completed_at_ms),r=nativeSpeedRow(row,dimensions.model,null,dimensions.tier,dimensions.effort);return {row,values:[r.session,r.item,r.turn,r.model,r.start??null,r.end??null,r.tokens,r.characters,r.reason,r.tier,r.effort,r.phase]};});
        cache.exec('BEGIN');
        try{
          for(const {row,values} of prepared){save.run(...values);reasoningOffset=row.updated_at_ordinal;items++;}
          reasoningCursor.run(thread.id,reasoningOffset);cache.exec('COMMIT');
        }catch(error){cache.exec('ROLLBACK');throw error;}
        await new Promise(resolve=>setTimeout(resolve,5));
      }
      const updates=[];
      for(const row of missingOf.all(thread.id)){
        const {model,tier,effort}=dimensionsAt(row.turn_id,row.end_ms);
        if(row.model==null&&model||row.tier==null&&tier||row.effort==null&&effort)updates.push([model,tier,effort,thread.id,row.item]);
      }
      if(updates.length){
        const fill=cache.prepare('UPDATE items SET model=COALESCE(model,?),tier=COALESCE(tier,?),effort=COALESCE(effort,?) WHERE session=? AND item=?');
        cache.exec('BEGIN');try{for(const values of updates)fill.run(...values);cache.exec('COMMIT');}catch(error){cache.exec('ROLLBACK');throw error;}
      }
      completedThreads++;if(Date.now()-lastReport>500){parentPort.postMessage({running:true,available:true,completedThreads,totalThreads:threads.length,items});lastReport=Date.now();}await new Promise(resolve=>setTimeout(resolve,5));
    }
    parentPort.postMessage({running:false,available:true,completedThreads,totalThreads:threads.length,items,cancelled,at:new Date().toISOString()});
  }
}catch(e){parentPort.postMessage({running:false,error:e.message});}finally{encoder?.free();history?.close();state?.close();analytics?.close();cache.close();parentPort.close();}
