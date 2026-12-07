// Update the checked-in console bundle's existing statistics source tables.
// Idempotent, and tolerant of a rebased bundle: an upstream release may rename
// a label, so a missing anchor only matters if the replacement is missing too.
import fs from 'node:fs';
const file=new URL('../dist/app.js',import.meta.url);
let text=fs.readFileSync(file,'utf8');
const modelHelpers=String.raw`
function lcUsageModelKey(value){
  let key=String(value||'未记录').split('::').pop().split('/').pop().trim().toLowerCase();
  if(/gemini/i.test(key))key=key.replace(/(?:\s*\((?:disabled|off|none|minimal|low|medium|high|xhigh|max|ultra)\)|[\s_-]+(?:disabled|off|none|minimal|low|medium|high|xhigh|max|ultra))$/i,'').trim().replace(/\s+/g,'-');
  return key||'未记录';
}
function lcMergeUsageRows(rows){
  const groups=new Map();
  // 模型明细按「来源与模型」合计，harness 必须留在分组键里：否则 Codex、ZCode、Pi
  // 的同名模型会被并成一行，来源列拼成「Codex、ZCode、Pi」，每个助手各自的用量就没了。
  for(const row of rows){const key=lcUsageModelKey(row.model)+'\u0000'+(row.harness||'');const group=groups.get(key)||[];group.push(row);groups.set(key,group);}
  return [...groups.values()].map(group=>{
    const model=lcUsageModelKey(group[0].model);
    const row={...group[0],model};
    for(const field of ['input','cached','write','output','reasoning','uncached','total','requests'])row[field]=group.reduce((sum,item)=>sum+(Number(item[field])||0),0);
    for(const field of ['provider','providerName','harness'])row[field]=[...new Set(group.map(item=>item[field]).filter(Boolean))].join('、')||null;
    const modes=[...new Set(group.map(item=>item.billingMode).filter(Boolean))];row.billingMode=modes.length===1?modes[0]:null;
    row.partialCostFields=[];
    for(const field of ['usd','cny']){
      const known=group.map(item=>item[field]).filter(value=>typeof value==='number'&&Number.isFinite(value));
      row[field]=known.length?known.reduce((sum,value)=>sum+value,0):null;
      if(known.length&&known.length<group.length||group.some(item=>item.partialCostFields?.includes(field)))row.partialCostFields.push(field);
    }
    row.cost={};
    for(const field of ['credits','peakCredits','offPeakCredits','includedRecords','unpricedRecords','actualUsd','estimatedUsd']){
      const known=group.map(item=>item.cost?.[field]).filter(value=>typeof value==='number'&&Number.isFinite(value));
      row.cost[field]=known.length?known.reduce((sum,value)=>sum+value,0):null;
    }
    row.rate=row.input?row.cached/row.input:null;
    return row;
  });
}
`;
const helperStart=text.indexOf('function lcUsageModelKey(');
if(helperStart<0)text=modelHelpers+text;
else{
  const helperEnd=text.indexOf('\n}\n',text.indexOf('function lcMergeUsageRows(',helperStart));
  if(helperEnd<0)throw Error('用量聚合辅助函数不完整');
  text=text.slice(0,helperStart)+modelHelpers.trimStart()+text.slice(helperEnd+3);
}
function required(before,after){
  if(text.includes(after))return;
  if(!text.includes(before))throw Error('用量聚合补丁锚点缺失：'+before.slice(0,80));
  text=text.replaceAll(before,after);
}
required('E=v.model||"未记录";','E=lcUsageModelKey(v.model);');
required("const name=String(group.model||group.label||'未记录');","const name=lcUsageModelKey(group.model||group.label);");
required('function m3(e,t){return(e?.groups||[]).map(a=>{','function m3(e,t){return lcMergeUsageRows(lcUsageModelRows(e,t))}function lcUsageModelRows(e,t){return(e?.groups||[]).map(a=>{');
const oldMerge='function $t(e){let t=new Map;for(let a of e){let n=JSON.stringify([a.model,a.provider??null,a.billingMode??null]),s=t.get(n);if(!s){t.set(n,{...a});continue}for(let r of["input","cached","write","output","reasoning","uncached","total","requests"])s[r]=(s[r]||0)+(a[r]||0);s.usd=s.usd!=null&&a.usd!=null?s.usd+a.usd:null,s.cny=s.cny!=null&&a.cny!=null?s.cny+a.cny:null,s.rate=s.input?s.cached/s.input:null}return[...t.values()]}';
required(oldMerge,'function $t(e){return lcMergeUsageRows(e)}');
required('r=t.flatMap(o=>$t(o.rows).map(d=>({...d,harness:o.label}))).sort','r=$t(t.flatMap(o=>o.rows.map(d=>({...d,harness:o.label})))).sort');
const replacements=[
  ['deepseek:"DeepSeek",opencode:"OpenCode"','deepseek:"DeepSeek",opencode:"OpenCode",pi:"Pi",research:"自动科研 Agent"'],
  ['["hermes","deepseek","opencode"].includes(t)','["hermes","deepseek","opencode","pi","research"].includes(t)'],
  ['["zcode","claude","grok","hermes","deepseek","opencode"]','["zcode","claude","grok","hermes","deepseek","opencode","pi","research"]'],
  ['["codex","agy","zcode","claude","grok","hermes","deepseek","opencode"]','["codex","agy","zcode","claude","grok","hermes","deepseek","opencode","pi","research"]'],
  [':t==="deepseek"?"\\u6309\\u5DF2\\u6838\\u9A8C',':t==="pi"||t==="research"?"按原生请求记录及参考价格估算；未提供完整用量或价格的请求不计价。":t==="deepseek"?"\\u6309\\u5DF2\\u6838\\u9A8C'],
];
const skipped=[];
for(const [before,after] of replacements){
  // The first anchor is a prefix of its own replacement, so testing `before`
  // alone re-applied it on every run and appended the new keys twice. Treat a
  // patch as applied once the replacement text is already present.
  if(text.includes(after)){skipped.push('已应用');continue;}
  if(text.includes(before))text=text.replaceAll(before,after);
  else skipped.push('锚点已随上游变更：'+before.slice(0,40));
}
// 清理历史重复的 zcode 来源项并去重 failedSources 展示
text=text.replaceAll('["codex","agy","zcode","claude","grok","zcode","hermes","deepseek","opencode","pi","research"]','["codex","agy","zcode","claude","grok","hermes","deepseek","opencode","pi","research"]');
text=text.replaceAll('e.failedSources.map(D=>F(q9[D]||D))','[...new Set(e.failedSources)].map(D=>F(q9[D]||D))');
fs.writeFileSync(file,text);
if(skipped.length)console.log(JSON.stringify({file:'dist/app.js',skipped}));
