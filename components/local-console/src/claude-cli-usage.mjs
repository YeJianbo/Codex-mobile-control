// Adapted from CodexBar's ClaudeOAuthUsageFetcher.swift (MIT).
// Copyright (c) 2026 Peter Steinberger. See third-party/CodexBar-LICENSE.
// Source revision and adaptation details: third-party/claude-usage-source.md.

const windows=[['five_hour','5 小时'],['seven_day','每周'],['seven_day_oauth_apps','每周 · OAuth 应用'],['seven_day_opus','每周 · Opus'],['seven_day_sonnet','每周 · Sonnet']];
const iso=value=>Number.isFinite(Date.parse(value))?new Date(value).toISOString():null;
const percentage=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=100;
const label=value=>typeof value==='string'?value.replace(/[\r\n\0]/g,' ').slice(0,100):'';

export function parseClaudeUsage(value){
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Claude 返回的额度数据格式不正确');
  const result=windows.flatMap(([key,name])=>percentage(value[key]?.utilization)?[{key,name,usedPercent:value[key].utilization,remainingPercent:100-value[key].utilization,resetsAt:iso(value[key].resets_at)}]:[]);
  const routineKey=['seven_day_routines','seven_day_claude_routines','claude_routines','routines','routine','seven_day_cowork','cowork'].find(key=>percentage(value[key]?.utilization));
  if(routineKey)result.push({key:'routines',name:'Routines',usedPercent:value[routineKey].utilization,remainingPercent:100-value[routineKey].utilization,resetsAt:iso(value[routineKey].resets_at)});
  for(const [index,entry] of (Array.isArray(value.limits)?value.limits:[]).entries()){
    if(entry?.is_active===false||!percentage(entry?.percent))continue;
    const model=label(entry.scope?.model?.display_name)||label(entry.scope?.model?.id);
    const kind=label(entry.kind),group=label(entry.group);
    // CodexBar also retains the new scoped limits alongside the classic windows.
    result.push({key:'limit_'+index,name:[model,group==='weekly'?'每周':group||kind||'额度'].filter(Boolean).join(' · '),usedPercent:entry.percent,remainingPercent:100-entry.percent,resetsAt:iso(entry.resets_at)});
  }
  if(!result.length)throw new Error('Claude 未返回可识别的额度窗口');
  return result;
}

// The CLI writes quota and account identity together in its profile JSON.
export function readClaudeCliUsage(profile,accountUuid,now=Date.now()){
  const cached=profile.cachedUsageUtilization;
  if(typeof accountUuid!=='string'||!accountUuid||cached?.accountUuid!==accountUuid)return null;
  const fetched=cached.fetchedAtMs;
  if(!Number.isSafeInteger(fetched)||fetched<=0||fetched>now)return null;
  const at=new Date(fetched).toISOString();
  const windows=parseClaudeUsage(cached.utilization);
  return {at,status:'ok',source:'cli-cache',windows};
}
