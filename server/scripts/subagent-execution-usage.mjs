// node server/scripts/subagent-execution-usage.mjs <parentId> <from-ISO> <until-ISO>
// Offline only. Group requests by the action the model issued, not the next
// request that happened to receive its output. Never print commands or prompts.
import { DatabaseSync } from 'node:sqlite';
import { createReadStream, readdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const [parentId, from, until] = process.argv.slice(2);
const start = Date.parse(from), end = Date.parse(until);
if (!parentId || !(end > start) || ![from, until].every(s => /(?:Z|[+-]\d\d:\d\d)$/.test(s)))
  throw Error('用法：node server/scripts/subagent-execution-usage.mjs <父会话 ID> <开始 ISO 含时区> <结束 ISO 含时区，不包含>');
const home = homedir(), root = process.env.CODEX_MOBILE_CONTROL_HOME || join(home, '.codex-mobile-control');
const open = file => new DatabaseSync(file, {readOnly:true});
const cross = open(join(root, 'cross-harness.sqlite')), state = open(join(root, 'state.sqlite'));
const tasks = cross.prepare('SELECT id,childId,model FROM tasks WHERE parentId=? AND createdAt<? ORDER BY createdAt').all(parentId, new Date(end).toISOString());
if (!tasks.length) throw Error('该父会话在截止前没有派发记录');
const roundsFor = cross.prepare('SELECT id,createdAt FROM rounds WHERE taskId=? AND createdAt<? ORDER BY createdAt,rowid');
const sessionFor = state.prepare("SELECT json_extract(payload,'$.session') AS id FROM agent_sessions WHERE id=?");
const piFiles = new Map();
if (tasks.some(t => t.model.startsWith('pi::'))) {
  const dir = join(process.env.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent'), 'sessions');
  if (existsSync(dir)) for (const folder of readdirSync(dir,{withFileTypes:true})) {
    if (!folder.isDirectory()) continue;
    for (const file of readdirSync(join(dir,folder.name))) {
      const id = file.match(/_([\da-f-]{36})\.jsonl$/i)?.[1];
      if (id) piFiles.set(id,join(dir,folder.name,file));
    }
  }
}

function classify(name, args) {
  const tool = name.toLowerCase(), cmd = String(args.command || '').trim();
  if (/^(edit|write|apply_patch|multiedit|notebookedit)$/.test(tool)) return 'edit';
  if (/^(read|grep|glob|find|ls|webfetch|websearch|search)$/.test(tool)) return 'explore';
  if (/cross_harness|huddle|peer_|ask_parent|send_message|waitfor|^wait$/.test(tool)) return 'coordinate';
  if (!/^(powershell|bash|shell|exec_command|terminal)$/.test(tool)) return 'other';
  if (/^(?:sleep|start-sleep|timeout)\b/i.test(cmd)) return 'wait';
  if (/\b(?:git\s+(?:-C\s+\S+\s+)?diff\b|pytest\b|unittest\b|tsc\b|(?:npm|pnpm|yarn|bun|cargo|go|dotnet|mvn|gradle|make)\s+(?:run\s+)?(?:test|check|build|typecheck|lint)\b|node\s+(?:--test\b|\S+\.test\.[cm]?js\b)|cmake\s+--build\b)/i.test(cmd)) return 'verify';
  if (/\b(?:set-content|add-content|out-file|writealltext|write_text|write_bytes|apply_patch)\b/i.test(cmd)) return 'edit';
  if (/\b(?:rg|grep|cat|head|tail|ls|find|dir|get-childitem|get-content|select-string|read_text|git\s+(?:log|show|status))\b/i.test(cmd)) return 'explore';
  return 'shell';
}
const bucket = () => ({requests:0,total:0,cacheRead:0,net:0});
const summary = () => ({...bucket(),actions:{},failedTools:0,repeatReads:0,repeatCommands:0,retriesAfterError:0});
const report = {parentId,from,until,usage:summary(),harnesses:{},unmeasured:{},invalidPiRows:0,rounds:[]};
function charge(target, total, cacheRead) {
  target.requests++;
  target.total += total;
  target.cacheRead += cacheRead;
  target.net += total-cacheRead;
}

// Pi tool output can contain literal Unicode line separators. Only LF
// delimits JSONL records; readline would split some valid JSON strings.
async function* jsonLines(file) {
  let tail = '';
  for await (const chunk of createReadStream(file,{encoding:'utf8',highWaterMark:512*1024})) {
    const lines = (tail+chunk).split('\n');
    tail = lines.pop();
    yield* lines;
  }
  if (tail) yield tail;
}
async function readPi(file, record) {
  if (statSync(file).mtimeMs < start) return;
  const pending = new Map();
  for await (const line of jsonLines(file)) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); }
    catch { report.invalidPiRows++; continue; }
    const msg = entry.message;
    if (msg?.role === 'toolResult') {
      const tool = pending.get(msg.toolCallId);
      if (tool && Date.parse(entry.timestamp) < end) {
        tool.failed = !!msg.isError;
        if (tool.name === 'read' && !tool.failed && Array.isArray(msg.content) &&
            msg.content.every(part=>part.type==='text')) {
          const text = msg.content.map(part=>part.text).join('\n');
          const {offset,limit} = tool.args;
          // Count only text already returned, never reopen a file or retain its
          // contents. The replay omits the size of a future continuation note.
          tool.readChars = text.length;
          if (offset === undefined && limit === undefined)
            tool.after240 = text.length - text.split('\n',240).join('\n').length;
        }
      }
      pending.delete(msg.toolCallId);
      continue;
    }
    const time = Date.parse(entry.timestamp);
    if (time < start || time >= end) continue;
    const compact = ['compaction','branch_summary'].includes(entry.type);
    if (msg?.role !== 'assistant' && !compact) continue;
    const u = msg?.usage || entry.usage;
    if (!u) continue;
    const calls = [];
    for (const item of Array.isArray(msg?.content) ? msg.content : []) {
      if (item.type !== 'toolCall') continue;
      const tool = {name:item.name,args:item.arguments || {}};
      calls.push(tool);
      pending.set(item.id,tool);
    }
    record(entry.id,time,(u.input||0)+(u.cacheRead||0)+(u.cacheWrite||0)+(u.output||0),u.cacheRead||0,calls,
      compact?'compact':msg?.stopReason==='error'?'modelError':'noTool');
  }
}
let zdb;
function readZCode(session, record) {
  const storage = process.env.ZCODE_STORAGE_DIR || join(process.env.ZCODE_DATA_BASE_DIR||home,'.zcode','cli');
  zdb ??= open(join(storage,'db','db.sqlite'));
  const parts = zdb.prepare("SELECT json_extract(data,'$.tool') name,json_extract(data,'$.state.input') args,json_extract(data,'$.state.status') status FROM part WHERE session_id=? AND message_id=? AND json_extract(data,'$.type')='tool' ORDER BY sequence");
  const usage = zdb.prepare('SELECT id,assistant_message_id,coalesce(completed_at,started_at) AS at,input_tokens,output_tokens,cache_read_input_tokens,status,query_source,tool_call_count FROM model_usage WHERE session_id=? AND coalesce(completed_at,started_at)>=? AND coalesce(completed_at,started_at)<? ORDER BY at');
  for (const row of usage.iterate(session,start,end)) {
    const calls = row.tool_call_count && row.assistant_message_id ? parts.all(session,row.assistant_message_id)
      .map(p=>({name:p.name,args:JSON.parse(p.args||'{}')||{},failed:p.status==='error'})) : [];
    record(row.id,row.at,row.input_tokens+row.output_tokens,row.cache_read_input_tokens||0,calls,
      row.query_source==='compact'?'compact':row.status==='error'?'modelError':row.tool_call_count?'other':'noTool');
  }
}

// Repetition is a signal, not an estimate of tokens that could be saved.
// Keep identities local to the session and track identical reads by range.
const sessions = new Set();
for (const task of tasks) {
  const rounds = roundsFor.all(task.id,new Date(end).toISOString());
  const harness = task.model.split('::')[0], session = task.childId && sessionFor.get(task.childId)?.id;
  const rows = [], seen = new Set();
  const record = (id,time,total,cacheRead,calls,fallback) => {
    if (!total || seen.has(id)) return;
    seen.add(id);
    rows.push({time,total,cacheRead,calls,fallback});
  };
  let reason;
  if (!['pi','zcode'].includes(harness)) reason='unsupported:'+harness;
  else if (!session) reason='noSession';
  else if (sessions.has(harness+session)) reason='duplicateSession';
  else {
    sessions.add(harness+session);
    if (harness==='pi') {
      const file = piFiles.get(session);
      if (file) await readPi(file,record);
      else reason='missingPiFile';
    } else readZCode(session,record);
  }
  if (!rows.length) {
    if (rounds.some(r=>Date.parse(r.createdAt)>=start)) {
      reason ??= 'noPositiveUsage';
      report.unmeasured[reason]=(report.unmeasured[reason]||0)+1;
    }
    continue;
  }

  const prior = new Map();
  const totals = report.harnesses[harness] ??= summary();
  let index=0, current;
  for (const row of rows.sort((a,b)=>a.time-b.time)) {
    while (index+1<rounds.length && Date.parse(rounds[index+1].createdAt)<=row.time) index++;
    const round = rounds[index];
    if (!current || current.roundId!==round.id) {
      current={taskId:task.id,roundId:round.id,ordinal:index+1,harness,...summary()};
      report.rounds.push(current);
    }
    const targets=[report.usage,totals,current], kinds=new Set();
    for (const {name,args,failed,readChars,after240} of row.calls) {
      const kind=classify(name,args);
      kinds.add(kind);
      if (failed) for (const target of targets) target.failedTools++;
      if (readChars !== undefined) for (const target of targets) {
        const reads=target.piTextReads??={calls:0,chars:0,noRange:0,over240:0,charsAfter240:0,offsetReads:0};
        reads.calls++;
        reads.chars+=readChars;
        if (args.offset > 1) reads.offsetReads++;
        if (after240 !== undefined) {
          reads.noRange++;
          if (after240>0) reads.over240++;
          reads.charsAfter240+=after240;
        }
      }
      const path=args.path||args.file_path;
      const read=/^read$/i.test(name)&&path;
      const key=read?JSON.stringify([name,path,args.offset,args.limit]):args.command?JSON.stringify([name,args.command,args.cwd,args.workdir]):null;
      if (key && prior.has(key)) for (const target of targets) {
        if (read) target.repeatReads++;
        else target.repeatCommands++;
        if (prior.get(key)) target.retriesAfterError++;
      }
      if (key) prior.set(key,failed);
    }
    const action=kinds.size>1?'mixed':kinds.values().next().value||row.fallback;
    for (const target of targets) {
      charge(target,row.total,row.cacheRead);
      charge(target.actions[action]??=bucket(),row.total,row.cacheRead);
    }
  }
}
console.log(JSON.stringify(report,null,2));
