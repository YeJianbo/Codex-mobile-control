import {processValue,extractPlanStepsFromToolInput,extractPlanStepsFromToolOutput,reasoningText,separateReasoningHeadings} from './console-core.js';

// DOM adaptation of ZCode ToolCallBody/execute/edit and DSH's disclosure rows.
// Identity, lifecycle, command and plan parsers are copied upstream models;
// gateway capabilities (files, threads, copy) are injected by each chat surface.
export function renderProcessBody(model,{el,button,markdownNode,diffCode,copy,onOpenFile,onOpenThread,onShowChanges}){
  const root=el('div','process-content');
  const text=value=>typeof value==='string'?value:value==null?'':JSON.stringify(value,null,2);
  const record=value=>value&&typeof value==='object'&&!Array.isArray(value)?value:{};
  const input=record(model.inputValue),output=record(model.outputValue);
  function preview(value,className='process-output'){
    const body=text(value),wrap=el('div','process-preview'),pre=el('pre',className);
    let visible=16000;
    pre.textContent=body.slice(0,visible);wrap.append(pre);
    if(body.length>visible){
      const more=button('显示更多',()=>{visible+=16000;pre.textContent=body.slice(0,visible);if(visible>=body.length)more.remove();},'button secondary compact');
      wrap.append(more);
    }
    return wrap;
  }
  function section(label,value,{markdown=false}={}){
    if(value===undefined||value===null||value==='')return;
    const node=el('section','process-section');node.append(el('div','process-section-label',label));
    node.append(markdown&&typeof value==='string'&&value.length<=16000?markdownNode(value):preview(value));root.append(node);
  }
  function metadata(pairs){
    const node=el('dl','process-metadata');
    for(const [label,value] of pairs)if(value!==undefined&&value!==null&&value!=='')node.append(el('dt',null,label),el('dd',null,text(value)));
    if(node.childNodes.length)root.append(node);
  }
  function rawInput(){
    if(!model.input)return;
    const node=el('details','process-raw');node.append(el('summary',null,'参数'));
    node.addEventListener('toggle',()=>{if(node.open&&node.childElementCount===1)node.append(preview(model.input));});root.append(node);
  }
  const patch=model.diff||(model.kind==='edit'&&model.text?.includes('*** Begin Patch')?model.text:'');
  if(model.kind==='thinking'){
    root.classList.add('dsh-think-thinkBody');root.append(markdownNode(separateReasoningHeadings(reasoningText(model.text||model.output||''))));return root;
  }
  if(model.kind==='plan'){
    const rows=extractPlanStepsFromToolOutput({title:'TodoWrite',output:model.outputValue})||extractPlanStepsFromToolInput({title:'TodoWrite',input:model.inputValue});
    if(rows){
      const list=el('ul','dsh-plan-list');
      for(const step of rows){const row=el('li','dsh-plan-item');row.dataset.state=({completed:'done',in_progress:'running'})[step.status]||'pending';
        const state=el('span','dsh-plan-state',({done:'✓',running:'◉',pending:'○'})[row.dataset.state]);
        state.setAttribute('aria-label',({done:'已完成',running:'进行中',pending:'待做'})[row.dataset.state]);row.append(state,el('span',null,step.title));list.append(row);}
      root.append(list);
      if(input.explanation)section('说明',input.explanation,{markdown:true});
    }else{
      const value=model.output||model.text||model.input||'';
      const lines=value.split(/\r?\n/),steps=lines.map(line=>/^\s*(?:[-*]|\d+[.)])\s+\[([ xX~>])\]\s*(.+)/.exec(line)||/^\s*(✓|进行中|待开始)\s+(.+)/.exec(line));
      if(steps.length&&steps.every(Boolean)){
        const list=el('ul','dsh-plan-list');
        for(const step of steps){const row=el('li','dsh-plan-item');row.dataset.state=/^[xX✓]$/.test(step[1])?'done':/^(?:[~>]|进行中)$/.test(step[1])?'running':'pending';
          const status=el('span','dsh-plan-state',({done:'✓',running:'◉',pending:'○'})[row.dataset.state]);
          status.setAttribute('aria-label',({done:'已完成',running:'进行中',pending:'待做'})[row.dataset.state]);row.append(status,el('span',null,step[2]));list.append(row);}
        root.append(list);
      }else root.append(markdownNode(value));
    }
    return root;
  }
  if(patch){
    root.append(diffCode(patch));
    if(model.state==='error')section('错误',model.output);
    if(onShowChanges)root.append(button('查看本次改动',()=>onShowChanges(model.files,patch),'button secondary compact'));
    return root;
  }
  if(model.kind==='commands'){
    const terminal=el('div','dsh-terminal-block');terminal.dataset.terminal='';terminal.dataset.body='';
    const header=el('div','dsh-terminal-header'),prompt=el('div','dsh-terminal-prompt');
    for(const [index,line] of (model.command||model.input||'').replace(/\n$/,'').split('\n').entries()){
      const row=el('div','dsh-terminal-promptLine');
      if(index===0){const dot=el('span','dsh-terminal-runState');dot.setAttribute('aria-hidden','true');row.append(dot);}
      row.append(el('span','dsh-terminal-cwd','$'),el('code','dsh-terminal-command',line));prompt.append(row);
    }
    header.append(prompt);if(copy)header.append(button('复制命令',()=>copy(model.command||model.input),'dsh-terminal-copyButton'));
    terminal.append(header);root.append(terminal);
    metadata([['目录',model.cwd],['退出码',model.exitCode],['耗时',Number.isFinite(model.durationMs)?`${model.durationMs} ms`:undefined]]);
    if(typeof output.stdout==='string'||typeof output.stderr==='string'){
      section('标准输出',output.stdout);section('错误输出',output.stderr);
    }else if(model.output)section('输出',model.output);
    return root;
  }
  if(['subagents','workflow','goal','question','skill'].includes(model.kind)){
    // Cross-harness MCP responses may wrap their native receipt in a text block.
    const receipt=output.content?.find?.(part=>part.type==='text'&&part.text)?.text;
    const result=receipt?record(processValue(receipt)):output;
    metadata([['模型',result.model||result.persona?.model||input.model],['状态',result.state||result.status||result.outcome],['任务',result.taskId||result.runId||input.taskId],['名称',result.name||input.name||input.title],['阶段',result.phaseName],['节点',result.instance?`${result.instance.siteId}#${result.instance.ordinal}`:undefined],['目标',input.target||input.agent],['调用数',result.toolCalls],['当前工具',result.lastTool?.name]]);
    section(model.kind==='question'?'问题':'任务',input.text||input.prompt||input.description||input.goal||input.Prompt,{markdown:true});
    if(result.result!==undefined)section('结果',result.result,{markdown:true});
    else if(model.output)section('输出',model.output,{markdown:true});
    if(result.childId&&onOpenThread)root.append(button('查看子会话',()=>onOpenThread(result.childId),'button secondary compact'));
    if(Object.keys(output).length){const detail=el('details','process-raw');detail.append(el('summary',null,'返回详情'));detail.addEventListener('toggle',()=>{if(detail.open&&detail.childElementCount===1)detail.append(preview(model.outputValue));});root.append(detail);}
    rawInput();return root;
  }
  const path=input.file_path||input.filePath||input.path||input.Path||input.TargetFile||input.AbsolutePath||model.files?.[0];
  if(path){
    const paths=el('div','process-paths');
    paths.append(onOpenFile?button(path,()=>onOpenFile(path),'button secondary compact'):el('span',null,path));root.append(paths);
  }
  metadata([['查询',input.query||input.pattern||input.Query],['来源',input.url||input.Url],['范围',input.include||input.glob||input.SearchPath]]);
  if(model.kind==='code')section('代码',input.code||input.script||model.input);
  else if(!path&&!input.query&&!input.pattern&&!input.url)section('输入',model.input);
  else rawInput();
  // Rich images and file links continue through the existing authenticated
  // Markdown/file resolver; never construct a URL from a model-supplied token.
  const markdown=model.kind==='readImage'||model.kind==='webFetch'||model.output?.includes('![查看图片]');
  section(model.state==='error'?'错误':'输出',model.output||(!model.input?model.text:''),{markdown});
  return root;
}
