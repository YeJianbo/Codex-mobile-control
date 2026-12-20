import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {classifyTool} from './analytics-core.mjs';
import {localDate} from './usage-dates.mjs';
import {readUsageProjection,usageReaderInstalled} from './usage-reader.mjs';

const count=value=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?value:0;
const validCount=value=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
const amount=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
const time=value=>typeof value==='number'&&Number.isFinite(value)&&value>0?value:null;
const label=value=>typeof value==='string'?value.replace(/[\u0000-\u001f]/g,'').slice(0,256):'';

function tokens(value){
  if(!value||!validCount(value.input)||!validCount(value.output))return null;
  const cacheRead=count(value.cache?.read),cacheWrite=count(value.cache?.write),reasoning=count(value.reasoning);
  // OpenCode stores uncached input and non-reasoning output in separate buckets.
  const input=value.input+cacheRead+cacheWrite,output=value.output+reasoning;
  return {input,output,cacheRead,cacheWrite,reasoning,partialUsage:validCount(value.total)&&value.total!==input+output};
}

function toolCategory(name){
  if(/^(write|edit|multiedit|apply_patch)$/.test(name))return 'write';
  if(/^(read|glob|grep|list|webfetch|websearch|codesearch|lsp)$/.test(name))return 'read';
  if(name==='bash'||name==='shell')return 'command';
  return classifyTool(name);
}

// Match cmc-read: old ACP probes created sessions containing only model switches.
function meteredSessions(tables){
  return `SELECT DISTINCT session_id FROM session_message WHERE type IS NOT 'model-switched'${
    tables.has('session_part')?' UNION SELECT session_id FROM session_part':''}`;
}

// V2 keeps content in the message, or in session_part after content extraction.
// Callers project only the metering/tool fields they need from this relation.
export function openCodeV2ContentSql(tables){
  const inline=`SELECT m.id message_id,m.session_id,m.time_created,m.time_updated,p.key ordinal,p.value data
    FROM session_message m,json_each(CASE WHEN json_valid(m.data) THEN m.data ELSE '{}' END,'$.content') p
    WHERE m.rowid IN (SELECT rowid FROM session_message WHERE session_id IN (${meteredSessions(tables)}))`;
  return tables.has('session_part')?inline+` UNION ALL SELECT message_id,session_id,time_created,time_updated,ordinal,data FROM session_part WHERE json_valid(data)`:inline;
}

export async function projectOpenCodeV2(home){
  const file=path.join(home,'opencode.db');
  // A missing database is a legitimate empty result (coverage.available
  // stays false downstream), not a failed read.
  if(!fs.existsSync(file))return;
  if(!usageReaderInstalled)return;
  const collected={sessions:[],messages:[],parts:[],current:[],content:[]};
  let streamed=false,invalid=false,total=0;
  const page=await readUsageProjection('opencode',{file},chunk=>{
    streamed=true;
    for(const [key,row] of chunk){
      if(!Object.hasOwn(collected,key)){invalid=true;continue;}
      collected[key].push(row);total++;
    }
  }).catch(()=>undefined);
  if(streamed&&!invalid&&Number.isSafeInteger(page?.rows)&&page.rows===total)return collected;
  if(!streamed&&Number.isSafeInteger(page?.rows)&&page.rows===0)return collected;
  if(!streamed&&['sessions','messages','parts','current','content'].every(key=>Array.isArray(page?.[key])))return page;
  // Failure: discard any partial shards and fail loudly. The native
  // reader serves legacy and v2 databases from one transaction, so an
  // installed gateway has no shape that needs the JS full re-read; the
  // caller keeps its previous snapshot instead of an empty result.
  throw new Error('OpenCode 统计投影不可用');
}

export function readOpenCodeUsage(home,projection){
  const file=path.join(home,'opencode.db');
  const coverage={kind:'tokens',available:false,periodBasis:'native_calls',recordBasis:'step_finish_or_message',inputIncludesCache:true,reasoningIncludedInOutput:true,nativeCost:true};
  if(!fs.existsSync(file))return {rows:[],events:[],coverage};
  const db=projection?null:new DatabaseSync(file,{readOnly:true});
  try{
    db?.exec('PRAGMA query_only=ON;PRAGMA mmap_size=536870912;PRAGMA busy_timeout=1000;BEGIN');
    const tables=projection?null:new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name));
    const legacy=!projection&&['session','message','part'].every(name=>tables.has(name)),v2=!!projection||['session_v2','session_message'].every(name=>tables.has(name));
    if(!legacy&&!v2)throw new Error('OpenCode 统计数据库格式不受支持');
    const sessions=new Map((projection?.sessions??[...(legacy?db.prepare('SELECT id,time_created FROM session').all():[]),...(v2?db.prepare('SELECT id,time_created FROM session_v2').all():[])]).map(row=>[row.id,row]));
    // Project only metering fields; prompt bodies, tool input and tool output never leave SQLite.
    const messages=projection?projection.messages:legacy?db.prepare(`SELECT id,session_id,time_created,
      json_extract(data,'$.role') role,json_extract(data,'$.parentID') parent_id,
      json_extract(data,'$.time.created') created,json_extract(data,'$.time.completed') completed,
      json_extract(data,'$.modelID') model,json_extract(data,'$.providerID') provider,
      json_extract(data,'$.tokens') tokens,json_extract(data,'$.cost') cost,
      json_extract(data,'$.finish') finish,json_type(data,'$.error') error
      FROM message WHERE json_valid(data) ORDER BY time_created,id`).all():[];
    const byMessage=new Map(messages.map(row=>[row.id,row]));
    const parts=projection?projection.parts:legacy?db.prepare(`SELECT id,message_id,session_id,time_created,time_updated,
      json_extract(data,'$.type') type,json_extract(data,'$.tokens') tokens,
      json_extract(data,'$.cost') cost,json_extract(data,'$.tool') tool,
      json_extract(data,'$.time.start') start,json_extract(data,'$.time.end') end,
      json_extract(data,'$.state.time.start') tool_start,json_extract(data,'$.state.time.end') tool_end
      FROM part WHERE json_valid(data) AND json_extract(data,'$.type') IN ('step-start','step-finish','tool','text','reasoning')
      ORDER BY time_created,id`).all():[];
    const rows=[],events=new Map(),steps=new Map(),stepStarts=new Map(),responseParts=new Map();
    const event=(kind,sessionId,at,extra={})=>{
      if(!time(at))return;
      const moment=kind==='activity'?Math.floor(at/60000)*60000:at;
      const usageId=JSON.stringify(['opencode',file,kind,sessionId,extra.partId||moment]);
      events.set(usageId,{usageId,kind,sessionId,time:moment,...extra});
    };
    for(const session of sessions.values())event('session',session.id,session.time_created);
    let skippedInheritedMessages=0,failedMessages=0,messageFallbacks=0,stepRecords=0;
    for(const message of messages){
      message.created=time(message.created)||time(message.time_created);
      // Session.fork copies the original message times while assigning fresh row IDs.
      message.inherited=message.created<sessions.get(message.session_id)?.time_created;
      if(message.inherited){skippedInheritedMessages++;continue;}
      event('activity',message.session_id,message.created);
      event('activity',message.session_id,message.completed);
      if(message.role==='assistant'&&message.error&&message.error!=='null')failedMessages++;
    }
    for(const part of parts){
      const message=byMessage.get(part.message_id);
      if(!message||message.inherited||message.session_id!==part.session_id)continue;
      for(const at of [part.time_created,part.time_updated,part.start,part.end,part.tool_start,part.tool_end])event('activity',part.session_id,at);
      if(part.type==='tool'){
        const name=label(part.tool)||'unknown';
        event('tool',part.session_id,time(part.tool_start)||part.time_created,{partId:part.id,tool:name,category:toolCategory(name)});
      }
      if(part.type==='step-start')stepStarts.set(message.id,time(part.start)||time(part.time_created));
      if(part.type==='text'||part.type==='reasoning'){
        if(!responseParts.has(message.id))responseParts.set(message.id,[]);
        responseParts.get(message.id).push(part);
      }
      if(part.type==='step-finish'&&message.role==='assistant'){
        let usage;try{usage=tokens(JSON.parse(part.tokens));}catch{}
        if(!usage)continue;
        if(!steps.has(message.id))steps.set(message.id,[]);
        steps.get(message.id).push({part,usage,start:stepStarts.get(message.id)});
        stepStarts.delete(message.id);
      }
    }
    const turns=new Set();
    for(const message of messages){
      if(message.inherited||message.role!=='assistant')continue;
      const calls=steps.get(message.id)||[];
      if(!calls.length){
        let usage;try{usage=tokens(JSON.parse(message.tokens));}catch{}
        // Failed/in-flight messages start with zero placeholders, not a measured API call.
        if(usage&&(message.finish||usage.input+usage.output>0||amount(message.cost)>0)){
          calls.push({usage});messageFallbacks++;
        }
      }else stepRecords+=calls.length;
      for(const {part,usage,start}of calls){
        const at=time(part?.time_created)||time(message.completed)||message.created;
        if(!at)continue;
        const parent=byMessage.get(message.parent_id),turn=JSON.stringify([message.session_id,message.parent_id]);
        const firstTurn=parent?.role==='user'&&!parent.inherited&&!turns.has(turn);
        if(firstTurn)turns.add(turn);
        const usd=amount(part?part.cost:message.cost);
        const started=start??(calls.length===1?message.created:null),ended=part?time(part.end)||time(part.time_created):time(message.completed);
        const durationMs=started&&ended&&ended>started?ended-started:null;
        const first=(type)=>{
          const moments=(responseParts.get(message.id)||[]).filter(part=>!type||part.type===type).map(part=>time(part.start)).filter(value=>value!==null&&value>=started&&value<=ended);
          return durationMs!==null&&moments.length?Math.min(...moments)-started:null;
        };
        rows.push({usageId:JSON.stringify(['opencode',file,message.session_id,message.id,part?.id||'message']),nativeMessageId:message.id,measurement:part?'step':'message',
          time:at,firstTime:message.created,sessionId:message.session_id,model:label(message.model)||'未知模型',provider:label(message.provider)||'未知供应商',billingMode:'',
          ...usage,durationMs,firstOutputMs:first(),firstTextMs:first('text'),requests:1,turns:firstTurn?1:0,cost:{usd,basis:usd===null?'unknown':'native_estimate'}});
      }
    }
    let v2Records=0;
    if(v2){
      const metered=new Set(rows.map(row=>row.nativeMessageId)),v2Messages=new Map(),lastUsers=new Map(),seenTurns=new Set(),responseTimes=new Map();
      const current=projection?.current??db.prepare(`SELECT id,session_id,type,seq,time_created,
        json_extract(data,'$.time.created') created,json_extract(data,'$.time.completed') completed,json_extract(data,'$.time.streamed') streamed,
        json_extract(data,'$.model.id') model,json_extract(data,'$.model.providerID') provider,json_extract(data,'$.model.variant') effort,
        json_extract(data,'$.tokens') tokens,json_extract(data,'$.cost') cost,json_extract(data,'$.finish') finish,
        json_extract(data,'$.error.type') error_code,json_extract(data,'$.error.status') status
        FROM session_message WHERE session_id IN (${meteredSessions(tables)}) AND json_valid(data) ORDER BY session_id,seq`).all();
      for(const message of current){
        message.created=time(message.created)||time(message.time_created);
        message.inherited=message.created<sessions.get(message.session_id)?.time_created;
        v2Messages.set(message.id,message);
        if(message.inherited)continue;
        event('activity',message.session_id,message.created);event('activity',message.session_id,message.completed);
        if(message.type==='user')lastUsers.set(message.session_id,message.id);
        message.parent=lastUsers.get(message.session_id);
      }
      const content=projection?.content??db.prepare(`SELECT message_id,session_id,ordinal,time_created,time_updated,
        json_extract(data,'$.type') type,json_extract(data,'$.id') call_id,json_extract(data,'$.name') tool,
        json_extract(data,'$.time.created') start,json_extract(data,'$.time.completed') end,
        json_extract(data,'$.state.time.start') old_start,json_extract(data,'$.state.time.end') old_end
        FROM (${openCodeV2ContentSql(tables)}) WHERE json_valid(data) AND json_extract(data,'$.type') IN ('tool','text','reasoning')`).iterate();
      for(const part of content){
        const message=v2Messages.get(part.message_id);
        if(!message||message.inherited||metered.has(message.id))continue;
        for(const at of [part.start,part.end,part.old_start,part.old_end])event('activity',part.session_id,at);
        if(part.type==='tool'){
          const name=label(part.tool)||'unknown';event('tool',part.session_id,time(part.start)||time(part.old_start)||message.created,{partId:'v2:'+part.message_id+':'+(part.call_id??part.ordinal),tool:name,category:toolCategory(name)});
        }else if(time(part.start)){
          if(!responseTimes.has(message.id))responseTimes.set(message.id,[]);
          responseTimes.get(message.id).push({type:part.type,time:part.start});
        }
      }
      for(const message of current){
        if(message.inherited||message.type!=='assistant'||metered.has(message.id))continue;
        let usage;try{usage=tokens(JSON.parse(message.tokens));}catch{}
        const failed=message.finish==='error'||Boolean(message.error_code);
        if(failed)failedMessages++;
        if(!usage&&!failed)continue;
        if(!failed&&!message.finish&&!time(message.completed)&&usage.input+usage.output===0&&!(amount(message.cost)>0))continue;
        const started=message.created,ended=time(message.streamed)||time(message.completed),at=time(message.completed)||started;
        if(!at)continue;
        const durationMs=started&&ended&&ended>started?ended-started:null;
        const first=type=>{
          const moments=(responseTimes.get(message.id)||[]).filter(p=>(!type||p.type===type)&&p.time>=started&&p.time<=ended).map(p=>p.time);
          return durationMs!==null&&moments.length?Math.min(...moments)-started:null;
        };
        const turn=message.parent?JSON.stringify([message.session_id,message.parent]):null,firstTurn=Boolean(turn&&!seenTurns.has(turn));
        if(turn)seenTurns.add(turn);
        rows.push({usageId:JSON.stringify(['opencode',file,message.session_id,message.id,'message']),nativeMessageId:message.id,measurement:'message',nativeVersion:2,
          time:at,firstTime:started,sessionId:message.session_id,model:label(message.model)||'未知模型',provider:label(message.provider)||'未知供应商',
          ...(message.effort?{effort:label(message.effort)}:{}),...(failed?{errorCode:label(message.error_code)||'provider_error',status:amount(message.status)}:{}),
          ...(usage||{input:null,output:null,cacheRead:null,cacheWrite:null,reasoning:null,partialUsage:true}),
          durationMs,firstOutputMs:first(),firstTextMs:first('text'),timingBasis:message.streamed?'native-stream':'native-recorded',requests:1,turns:firstTurn?1:0,
          cost:{usd:amount(message.cost),basis:amount(message.cost)===null?'unknown':'native_estimate'}});
        v2Records++;
      }
    }
    rows.sort((a,b)=>a.time-b.time||a.usageId.localeCompare(b.usageId));
    return {rows,events:[...events.values()],coverage:{...coverage,available:true,stepRecords,messageFallbacks,v2Records,skippedInheritedMessages,failedMessages}};
  }finally{db?.close();}
}

const emptyActivity=()=>({activeMinutes:0,activeSessions:0,newSessions:0,input:0,cached:0,output:0,reasoning:0,reads:0,writes:0,commands:0,other:0});

export function collectOpenCodeActivity(events){
  if(events[0]?.daily){
    const {time,metrics,tools}=events[0];
    return {date:localDate(time),metrics,sessions:new Set(),tools:new Map(tools),daily:true};
  }
  const metrics=emptyActivity(),minutes=new Set(),sessions=new Set(),tools=new Map();
  for(const event of events){
    if(event.kind==='session')metrics.newSessions++;
    if(event.kind==='activity'){
      minutes.add(event.time);sessions.add(event.sessionId);
    }
    if(event.kind==='tool'){
      const category=['read','write','command'].includes(event.category)?event.category:'other';
      metrics[{read:'reads',write:'writes',command:'commands',other:'other'}[category]]++;
      const key=JSON.stringify([event.tool,category]),tool=tools.get(key)||{name:event.tool,category,count:0};tool.count++;tools.set(key,tool);
    }
  }
  return {date:events.length?localDate(events[0].time):null,metrics:{...metrics,activeMinutes:minutes.size,activeSessions:sessions.size},sessions,tools};
}

export function openCodeActivitySummary(activityDays,modelSeries,{since,until},coverage,scope){
  const days=new Map(),sessions=new Set(),tools=new Map();
  let archivedSessions=0;
  for(const item of activityDays){
    if(item.daily)archivedSessions+=item.metrics.activeSessions;
    if(!item.date)continue;
    days.set(item.date,{date:item.date,...item.metrics});
    for(const session of item.sessions)sessions.add(session);
    for(const [key,row] of item.tools){
      const tool=tools.get(key)||{...row,count:0};
      tool.count+=row.count;tools.set(key,tool);
    }
  }
  for(const row of modelSeries){
    const day=days.get(row.date)||{date:row.date,...emptyActivity()};
    day.input+=count(row.input);day.cached+=count(row.cacheRead);day.output+=count(row.output);day.reasoning+=count(row.reasoning);
    days.set(row.date,day);
  }
  const series=[],start=new Date(since);start.setHours(0,0,0,0);
  for(const date=new Date(start);date.getTime()<=until;date.setDate(date.getDate()+1)){
    const key=localDate(date.getTime());
    series.push(days.get(key)||{date:key,...emptyActivity()});
  }
  const totals=emptyActivity();
  for(const day of series)for(const field of Object.keys(totals))totals[field]+=day[field];
  Object.assign(totals,{activeSessions:sessions.size+archivedSessions,activeDays:series.filter(row=>row.activeMinutes>0).length});
  totals.toolCalls=totals.reads+totals.writes+totals.commands+totals.other;totals.totalTokens=totals.input+totals.output;
  return {source:'opencode',since,until,totals,series,tools:[...tools.values()].sort((a,b)=>b.count-a.count).slice(0,30),
    scope,coverage,
    activityDefinition:'原生消息、部件与工具时间点所在的分钟数（不是连续工作时长）',changeDefinition:'原生工具调用分类'};
}
