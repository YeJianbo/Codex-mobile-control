import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {activityEntries,activitySummary,dshActivityModel,dshProcessSummary,dshReasoningPreview,reasoningText,separateReasoningHeadings} from '../public/console-core.js';
import {renderProcessBody} from '../public/console-process.js';

const source=fs.readFileSync(new URL('../public/console.js',import.meta.url),'utf8');
function section(start,end){const a=source.indexOf(start),b=source.indexOf(end,a);assert(a>=0&&b>a);return source.slice(a,b);}
class Node {
  constructor(tag='div',classes='',text=''){this.tagName=tag.toUpperCase();this.classes=classes.split(' ');this.children=[];this.dataset={};this.parentElement=null;this.open=false;this.root=false;this.listeners=new Map();this.text=text||'';this.classList={toggle(){}};}
  get childNodes(){return this.children;}
  get isConnected(){return this.root||Boolean(this.parentElement?.isConnected);}
  get textContent(){return this.text+this.children.map(child=>child.textContent).join('');}
  set textContent(text){this.text=String(text);for(const child of [...this.children])child.remove();}
  append(...nodes){for(const node of nodes){if(node.tagName==='#FRAGMENT'){this.append(...[...node.children]);continue;}node.remove();this.children.push(node);node.parentElement=this;}}
  remove(){if(this.parentElement){const siblings=this.parentElement.children;siblings.splice(siblings.indexOf(this),1);this.parentElement=null;}}
  replaceChildren(...nodes){this.text='';for(const child of [...this.children])child.remove();this.append(...nodes);}
  setAttribute(){}
  addEventListener(type,callback){let set=this.listeners.get(type);if(!set)this.listeners.set(type,set=new Set());set.add(callback);}
  removeEventListener(type,callback){this.listeners.get(type)?.delete(callback);}
  toggle(open){this.open=open;for(const callback of [...this.listeners.get('toggle')||[]])callback({target:this});}
  closest(selector){for(let node=this;node;node=node.parentElement)if(selector==='details'&&node.tagName==='DETAILS')return node;return null;}
  query(selector){const result=[];for(const child of this.children){if(selector.startsWith('.')?child.classes.includes(selector.slice(1)):child.tagName===selector.toUpperCase())result.push(child);result.push(...child.query(selector));}return result;}
}
function fixture(){
  const outer=new Node('details');outer.root=true;outer.open=true;const host=new Node();outer.append(host);let paints=0,requests=0,release;
  const expanded=new Map([['group',true]]);
  const context=vm.createContext({state:{threadId:'t',generation:1,chatProject:'p',approvals:[],events:new Map()},
    activityEntries,activitySummary,dshActivityModel,dshProcessSummary,reasoningText,renderProcessBody,isRunning:()=>true,iconNode:()=>new Node('svg'),conversationCache:new Map(),outgoingMessageKeys:new Map(),approvalFeedback:new Map(),running:true,
    el:(tag,classes,text)=>new Node(tag,classes,text),document:{createDocumentFragment:()=>new Node('#fragment')},
    button:(text)=>new Node('button','',text),diffCode:text=>{paints++;return new Node('pre','',text);},markdownNode:text=>new Node('div','',text),
    errorMessage:error=>error.message,
    readActivityEvents:()=>{requests++;return new Promise(resolve=>{release=resolve;});}});
  vm.runInContext(section('function userMessageSignature(','let conversationThread =')+
    section('function operationActivityNode(','let goalClockKey='),context);
  context.createBlock=event=>context.createActivityGroup(event,expanded);
  const loop=section('  const knownKeys=new Set(conversationCache.keys());','  if (pending&&!pending.goal)');
  vm.runInContext('globalThis.renderBlocks=()=>{'+loop+'conversationCache=nextCache;return nodes;};',context);
  return {context,host,outer,paints:()=>paints,requests:()=>requests,release:events=>release(events),render:activities=>{
    context.blocks=[{type:'activity.group',threadId:'t',eventId:'group',activities}];
    const [node]=context.renderBlocks();if(host.children[0]!==node)host.replaceChildren(node);return node;
  }};
}
const operation=(id,diff='+++ b/file.ts\n@@\n+'+id)=>({type:'tool.completed',threadId:'t',eventId:id,itemId:id,title:'apply_patch',status:'ok',diff});

test('appending operations keeps the open node and its loaded text, including while the group is closed',()=>{
  const f=fixture(),one=operation('one'),group=f.render([one]),detail=group.query('.tool-entry')[0];
  assert.equal(f.paints(),0);detail.toggle(true);const body=detail.query('pre')[0];assert(body);assert.equal(f.paints(),1);
  assert.equal(f.render([one,operation('two')]),group);assert.equal(group.query('.tool-entry')[0],detail);assert.equal(detail.query('pre')[0],body);
  assert.equal(f.paints(),1,'unchanged open output must not be constructed again');
  group.toggle(false);f.render([one,operation('two'),operation('three')]);assert.equal(group.query('.tool-entry').length,2);
  group.toggle(true);assert.equal(group.query('.tool-entry').length,3);assert.equal(detail.query('pre')[0],body);assert.equal(f.paints(),1);
});

test('real changes to an existing operation still replace its displayed content',()=>{
  const f=fixture(),one=operation('one'),group=f.render([one]);group.query('.tool-entry')[0].toggle(true);
  const replacement=f.render([operation('one','+++ b/file.ts\n@@\n+updated'),operation('two')]);
  // The changed operation updates in place (stable row identity): the group and
  // its rows keep their DOM while the displayed body is repainted.
  assert.equal(replacement,group);assert.match(replacement.query('pre')[0].textContent,/updated/);assert.equal(f.paints(),2);
});

test('a closed outer process coalesces additions until every disclosure is open',()=>{
  const f=fixture(),one=operation('one'),group=f.render([one]);group.query('.tool-entry')[0].toggle(true);
  f.outer.toggle(false);
  f.render([one,operation('two')]);f.render([one,operation('two'),operation('three')]);
  assert.equal(group.query('.tool-entry').length,1,'an open inner group must not populate inside a closed process');
  assert.equal(f.outer.listeners.get('toggle').size,1,'hidden updates share one visibility wait');
  group.toggle(false);f.outer.toggle(true);assert.equal(group.query('.tool-entry').length,1);
  group.toggle(true);assert.equal(group.query('.tool-entry').length,3);assert.equal(f.paints(),1);
  assert.equal(f.outer.listeners.get('toggle').size,0);
});

test('a deferred body already displayed is retained when the next update includes its loaded data',async()=>{
  const f=fixture(),header={...operation('one'),diff:'',detailsDeferred:true},loaded={...operation('one'),detailsDeferred:false};
  const group=f.render([header]),detail=group.query('.tool-entry')[0];detail.toggle(true);
  assert.equal(f.requests(),1);f.release([loaded]);await new Promise(resolve=>setImmediate(resolve));
  const body=detail.query('pre')[0];assert(body);
  assert.equal(f.render([loaded,operation('two')]),group);assert.equal(detail.query('pre')[0],body);assert.equal(f.paints(),1);assert.equal(f.requests(),1);
  f.context.state.generation++;assert.notEqual(f.render([loaded,operation('two')]),group,'a replacement connection cannot reuse the old group');
});

test('one call streaming start→output→complete updates only its own row beside an expanded sibling',()=>{
  const f=fixture();
  const started={type:'tool.started',threadId:'t',eventId:'c0',itemId:'call1',title:'exec_command',command:'npm test',status:'running'};
  const sibling=operation('edit1');
  const group=f.render([started,sibling]);
  const streamingRow=group.query('.tool-entry')[0],siblingRow=group.query('.tool-entry')[1];
  streamingRow.toggle(true);siblingRow.toggle(true);
  const siblingBody=siblingRow.query('pre')[0];assert(siblingBody);
  const output={type:'tool.output',threadId:'t',eventId:'c1',itemId:'call1',text:'PASS 1\n'};
  const completed={type:'tool.completed',threadId:'t',eventId:'c2',itemId:'call1',title:'exec_command',status:'ok'};
  assert.equal(f.render([started,output,completed,sibling]),group);
  assert.equal(group.query('.tool-entry').length,2,'start→output→complete stays one operation');
  assert.equal(group.query('.tool-entry')[0],streamingRow);
  assert.equal(group.query('.tool-entry')[1],siblingRow);
  assert.equal(siblingRow.query('pre')[0],siblingBody,'the expanded sibling keeps its mounted body');
  assert.equal(f.paints(),1,'unchanged sibling output is not constructed again');
  assert.equal(streamingRow.dataset.state,'ok');
  assert.match(streamingRow.query('pre')[0].textContent,/PASS 1/);
});

test('a collapsed operation defers its re-output until it is expanded again',()=>{
  const f=fixture(),patch=text=>`*** Begin Patch\n+++ b/file.ts\n@@\n+${text}`;
  const started={type:'tool.started',threadId:'t',eventId:'p0',itemId:'patch1',title:'apply_patch',status:'running'};
  const done1={type:'tool.completed',threadId:'t',eventId:'p1',itemId:'patch1',title:'apply_patch',status:'ok',diff:patch('one')};
  const group=f.render([started,done1]),row=group.query('.tool-entry')[0];
  row.toggle(true);assert.equal(f.paints(),1);
  row.toggle(false);
  const done2={type:'tool.completed',threadId:'t',eventId:'p2',itemId:'patch1',title:'apply_patch',status:'ok',diff:patch('two')};
  assert.equal(f.render([started,done1,done2]),group);
  assert.equal(f.paints(),1,'a collapsed row must not mount re-output');
  row.toggle(true);
  assert.equal(f.paints(),2,'reopening paints the latest output once');
  assert.match(row.query('pre')[0].textContent,/two/);
});

test('deleting an operation hands the group back to a rebuild',()=>{
  const f=fixture(),one=operation('one'),two=operation('two');
  const group=f.render([one,two]);
  const replacement=f.render([one]);
  assert.notEqual(replacement,group);
  assert.equal(replacement.query('.tool-entry').length,1);
});

test('glued reasoning headings separate into paragraphs and fold to one summary',()=>{
  const glued='**Assessing root status****Preparing the full gateway****Checking release changes**';
  assert.equal(separateReasoningHeadings(glued),'**Assessing root status**\n\n**Preparing the full gateway**\n\n**Checking release changes**');
  assert.equal(dshReasoningPreview(glued),'Assessing root status');
  assert.equal(dshReasoningPreview(glued+'\n\n',true),'Checking release changes');
  assert.equal(separateReasoningHeadings('**Assessing '+'root status**'),'**Assessing root status**');
  assert.equal(separateReasoningHeadings('see **this** and **that** done'),'see **this** and **that** done');
  const entries=activityEntries([
    {type:'reasoning.summary',threadId:'t',turnId:'turn',itemId:'rs-a',text:'**Assessing root status**'},
    {type:'reasoning.summary',threadId:'t',turnId:'turn',itemId:'rs-b',text:'**Preparing the full gateway**'},
  ]);
  assert.equal(entries.length,2,'distinct reasoning items stay distinct entries');
  assert.equal(entries[0].title,'Assessing root status');
  const merged=activityEntries([
    {type:'reasoning.summary',threadId:'t',turnId:'turn',itemId:'rs-a',text:'**Assessing root status**'},
    {type:'reasoning.summary',threadId:'t',turnId:'turn',itemId:'rs-a',text:'**Preparing the full gateway**'},
  ]);
  assert.equal(merged.length,1);
  assert.equal(merged[0].title,'Assessing root status');
  assert.equal(dshReasoningPreview(merged[0].text),'Assessing root status');
});

test('an earlier detail response cannot overwrite a newer streamed operation',async()=>{
  const f=fixture(),header={...operation('one'),diff:'',detailsDeferred:true};
  const group=f.render([header]),row=group.query('.tool-entry')[0];row.toggle(true);
  assert.equal(f.requests(),1);
  const latest={...operation('one','+++ b/file.ts\n@@\n+newer content'),detailsDeferred:false};
  assert.equal(f.render([latest]),group);
  assert.match(row.query('pre')[0].textContent,/newer content/);
  f.release([{...operation('one','+++ b/file.ts\n@@\n+older content'),detailsDeferred:false}]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(row.query('pre')[0].textContent,/newer content/);
  assert.doesNotMatch(row.query('pre')[0].textContent,/older content/);
  assert.equal(f.paints(),1,'the superseded response must not repaint the retained row');
});
