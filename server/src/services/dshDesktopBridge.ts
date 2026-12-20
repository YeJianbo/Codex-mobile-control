import {projectDeepseekSessionRows,deepseekAssistantItemId} from './deepseekNativeSessions.js';
import type {StateStore} from './stateStore.js';
import type {EventHub} from './eventHub.js';
import {randomUUID} from 'node:crypto';
import type {GatewayEvent} from '../types.js';
import {SubmissionFailure} from './submissionErrors.js';
import type {PickerModel} from './modelCatalog.js';

type Session={turn:number;step:number;cursor:number;touched:number;running:boolean;revision:number;attempt?:{id:string;index:number};ready:Promise<void>;resolve:()=>void;reject:(error:Error)=>void;error?:Error};
type Link={client:any;sessions:Map<string,Session>;queue:Promise<void>};
type Interaction={link:Link;request:any;threadId:string;question:boolean};
const BRIDGE_SNAPSHOT_EVENT_TYPES=new Set(['turn/start','turn/end','user/message','assistant/message','compaction/start','compaction/end','compaction/summary']);

// One transport per host; attached sessions share it. Desktop Agents remain
// owned by DSH, including while this gateway disconnects or shuts down.
export class DshDesktopBridge {
  private links=new Map<number,Link>();
  private interactions=new Map<string,Interaction>();
  private threadIds=new Map<string,string>();
  private uploads=new Map<string,Extract<GatewayEvent,{type:'user.message'}>>();
  private module?:Promise<any>;
  private timer?:ReturnType<typeof setTimeout>;
  private closed=false;
  private refreshing?:Promise<void>;
  private connectionError?:Error;
  supportsControl(kind:'goal'|'compact'){return [...this.links.values()].some(link=>link.client.capabilities?.includes(kind));}
  constructor(private store:StateStore,private hub:EventHub){}
  private load(){return this.module??=import(new URL('../../scripts/dsh-bridge-client.mjs',import.meta.url).href);}
  private threadId(sessionId:string){
    let id=this.threadIds.get(sessionId);
    if(!id){id=this.store.threads.find(thread=>thread.id.startsWith('deepseek-')&&this.store.readAgentMeta(thread.id)?.session===sessionId)?.id??'deepseek-'+sessionId;this.threadIds.set(sessionId,id);}
    return id;
  }
  private release(sessionId:string){
    if(![...this.links.values()].some(link=>link.sessions.has(sessionId))&&![...this.interactions.values()].some(entry=>entry.request.sessionId===sessionId))this.threadIds.delete(sessionId);
  }
  private publish(event:any){
    if(event.type==='user.message'&&event.requestId){
      const receipt=this.uploads.get(event.requestId)||this.store.recentEventsForThread(event.threadId).find(row=>row.type==='user.message'&&row.requestId===event.requestId&&(row.images?.length||row.files?.length));
      // The receipt carries the same pictures as gateway uploads; the native
      // history-image attachments would render each one a second time.
      if(receipt?.type==='user.message')event={...event,text:receipt.text,images:receipt.images,files:receipt.files,...(receipt.images?.length?{attachments:undefined}:{})};
    }
    this.hub.publish(event,false);
  }
  async prompt(client:any,sessionId:string,text:string,options:any,receipt?:{text:string;images?:any[];files?:any[]}){
    const requestId=options.requestId||randomUUID(),threadId=this.threadId(sessionId);
    const upload=receipt&&(receipt.images?.length||receipt.files?.length)?{type:'user.message' as const,threadId,requestId,...receipt,eventId:`dsh-upload:${sessionId}:${requestId}`,createdAt:new Date().toISOString()}:undefined;
    if(upload)this.uploads.set(requestId,upload);
    try{
      try{await client.prompt(sessionId,text,{...options,requestId});}
      catch(error){
        if((error as Error).name==='DshBridgeError')throw error;
        throw new SubmissionFailure('uncertain','DSH 消息提交结果待确认：'+(error as Error).message,{cause:error});
      }
      const accepted=upload??{type:'user.message' as const,threadId,requestId,text:receipt?.text??text,eventId:`dsh-submission:${sessionId}:${requestId}`,createdAt:new Date().toISOString()};
      try{await this.store.appendEvent(accepted);}catch(error){throw new SubmissionFailure('uncertain','DSH 已接收消息，但发送记录保存失败，请先查看会话后再操作',{cause:error});}
      this.hub.publish(accepted,false);
    }finally{this.uploads.delete(requestId);}
  }
  private enqueue(link:Link,work:()=>Promise<void>|void){
    link.queue=link.queue.then(async()=>{
      if(this.links.get(link.client.endpoint.pid)!==link)return;
      try{await work();}
      catch(error){console.error('[dsh-bridge]',String(error instanceof Error?error.message:error));}
    });
  }
  private projectionFailure(link:Link,state:Session,sessionId:string,error:unknown){
    const failure=error instanceof Error?error:Error(String(error));
    state.error=failure;state.reject(failure);
    if(this.links.get(link.client.endpoint.pid)===link)this.publish({type:'error',threadId:this.threadId(sessionId),message:failure.message});
    return failure;
  }
  get hasPendingInteractions(){return this.interactions.size>0;}
  pending(threadId:string){return [...this.interactions.values()].filter(entry=>entry.threadId===threadId).length;}
  attached(sessionId:string){return [...this.links.values()].some(link=>link.sessions.has(sessionId));}
  // A live host can steer any of its own running Agents: the plugin resolves the
  // Agent in-process, so a session the phone has not attached yet is steerable
  // too. This is what makes "desktop is running, answer from the phone" work.
  available(){return !this.closed&&this.links.size>0;}
  async models():Promise<PickerModel[]>{
    await this.refresh();this.schedule();
    const link=this.links.values().next().value as Link|undefined;
    if(!link)throw Error('DSH 桌面桥未连接，请先打开 DSH 桌面端');
    const catalog=await link.client.models(AbortSignal.timeout(15000));
    if(!Array.isArray(catalog.groups))throw Error('DSH 桌面端未返回有效模型目录');
    const models:PickerModel[]=catalog.groups.flatMap((group:any)=>{
      if(typeof group.id!=='string'||!Array.isArray(group.models))throw Error('DSH 供应商目录格式无效');
      return group.models.map((model:any)=>{
        if(typeof model.id!=='string')throw Error('DSH 模型目录格式无效');
        return {model:'deepseek::'+JSON.stringify([group.id,model.id]),displayName:`DeepSeek Harness · ${group.name||group.id} / ${model.name||model.id}`,
          providerId:group.id,providerName:group.name||group.id,shortName:model.name||model.id,
          supportedReasoningEfforts:(model.reasoning?.efforts??[]).map((effort:any)=>({reasoningEffort:effort.id})),
          ...(model.reasoning?.defaultEffort?{defaultReasoningEffort:model.reasoning.defaultEffort}:{})};
      });
    });
    const selected=models.find(model=>model.model==='deepseek::'+JSON.stringify([catalog.default?.provider,catalog.default?.model]));
    if(selected)models.unshift({...selected,model:'deepseek::default',displayName:selected.displayName+'（默认）',shortName:selected.shortName+'（默认）',defaultReasoningEffort:catalog.default.reasoningEffort||selected.defaultReasoningEffort});
    if(!models.length)throw Error(catalog.failures?.map((failure:any)=>failure.message).join('；')||'DSH 桌面端没有可用模型');
    return models;
  }
  // Asking "can the phone steer this?" must not depend on someone having opened
  // the thread first: start the polling loop on demand and report real liveness.
  async ensure(){
    if(this.closed)return false;
    if(!this.timer&&this.links.size===0){await this.refresh().catch(()=>undefined);this.schedule();}
    return this.links.size>0;
  }
  private schedule(){
    if(this.closed||this.timer)return;
    this.timer=setTimeout(()=>{this.timer=undefined;void this.refresh().catch(error=>console.error('[dsh-bridge]',error.message)).finally(()=>this.schedule());},2000);
    this.timer.unref();
  }
  private async refresh(){
    if(this.refreshing)return this.refreshing;
    this.refreshing=(async()=>{
      const module=await this.load(),endpoints=await module.discoverEndpoints();this.connectionError=undefined;
      for(const [pid,link] of this.links){
        if(!endpoints.some((endpoint:any)=>endpoint.pid===pid&&endpoint.token===link.client.endpoint.token))await this.drop(pid,link);
      }
      for(const endpoint of endpoints){
        if(this.closed||this.links.has(endpoint.pid))continue;
        const client=new module.DshBridgeClient({url:endpoint.url,token:endpoint.token});client.endpoint=endpoint;
        try{
          const state=await client.state(AbortSignal.timeout(3000));
          if(!state.capabilities?.includes('follow'))continue;
          client.capabilities=state.capabilities;
          const link:Link={client,sessions:new Map(),queue:Promise.resolve()};this.links.set(endpoint.pid,link);
          client.on('session.snapshot',(data:any)=>this.enqueue(link,()=>this.snapshot(link,data)));
          client.on('session.event',(data:any)=>this.enqueue(link,()=>this.durable(link,data)));
          client.on('assistant.stream',(data:any)=>this.enqueue(link,()=>this.stream(link,data)));
          client.on('agent.status',(data:any)=>this.enqueue(link,async()=>{
            if(data.status==='running')await this.attach(link,data.sessionId);
          }));
          for(const question of [false,true]){
            client.on(question?'question.requested':'approval.requested',(data:any)=>this.enqueue(link,()=>this.requested(link,data,question)));
            client.on(question?'question.resolved':'approval.resolved',(data:any)=>this.enqueue(link,()=>this.resolved(link,data,question)));
          }
          client.on('session.gap',(data:any)=>this.enqueue(link,()=>{
            const state=link.sessions.get(data.sessionId);if(!state)return;
            state.error=Error(data.message||'DSH 会话订阅失败');state.reject(state.error);
            // A corrupt/unavailable session must not spin detach/attach forever.
            this.publish({type:'error',threadId:this.threadId(data.sessionId),message:state.error.message});
          }));
          client.on('close',()=>{void this.drop(endpoint.pid,link).finally(()=>this.schedule());});
          await client.open();
          const listed=await client.sessions(AbortSignal.timeout(10000));
          for(const session of listed.items)if(session.agentAvailable&&session.running)await this.attach(link,session.sessionId);
        }catch(error){
          this.connectionError=error as Error;
          const link=this.links.get(endpoint.pid);if(link&&link.client===client)await this.drop(endpoint.pid,link);
          await client.close();
          console.error('[dsh-bridge] 连接失败',String((error as Error).message));
        }
      }
      for(const link of this.links.values())for(const [id,state] of link.sessions){
        if(!state.running&&Date.now()-state.touched>60000){await link.client.detach(id);link.sessions.delete(id);this.release(id);}
      }
    })().finally(()=>{this.refreshing=undefined;});
    return this.refreshing;
  }
  private async drop(pid:number,link:Link){
    if(this.links.get(pid)!==link)return;
    this.links.delete(pid);await link.client.close();await link.queue;
    for(const [id,entry] of this.interactions)if(entry.link===link)await this.finish(id);
    const ids=[...link.sessions.keys()];for(const state of link.sessions.values())state.reject(Error('DSH 桌面连接已断开'));link.sessions.clear();for(const id of ids)this.release(id);
  }
  private async attach(link:Link,sessionId:string){
    const state=link.sessions.get(sessionId);
    if(state&&!state.error){state.touched=Date.now();return;}
    if(state){await link.client.detach(sessionId);link.sessions.delete(sessionId);}
    let resolve!:()=>void,reject!:(error:Error)=>void;
    const ready=new Promise<void>((yes,no)=>{resolve=yes;reject=no;});ready.catch(()=>{});
    link.sessions.set(sessionId,{turn:0,step:0,cursor:-1,touched:Date.now(),running:false,revision:0,ready,resolve,reject});
    try{await link.client.attach(sessionId);}catch(error){link.sessions.delete(sessionId);throw error;}
  }
  async connect(sessionId:string):Promise<any|null>{
    if(this.closed)throw Error('DSH 桌面桥已关闭');
    await this.refresh();this.schedule();
    let cold:Link|undefined;
    let failure=this.connectionError;
    // Check every host before choosing a cold host: a newer Web host must never
    // steal a session whose writer still lives in an older desktop process.
    for(const link of this.links.values()){
      try{
        const owner=await link.client.call('/session/owner',{body:{sessionId},signal:AbortSignal.timeout(5000)});
        if(owner.live){await this.attach(link,sessionId);await this.ready(link,sessionId);return link.client;}
        cold??=link;
      }catch(error){failure=error as Error;}
    }
    if(failure)throw Error('DSH 桌面桥连接失败：'+failure.message);
    if(cold){await this.attach(cold,sessionId);await this.ready(cold,sessionId);return cold.client;}
    return null;
  }
  private async ready(link:Link,sessionId:string){
    let timer:ReturnType<typeof setTimeout>;
    const state=link.sessions.get(sessionId)!;
    await Promise.race([state.ready,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('DSH 会话订阅超时')),10000);})]).catch(error=>{state.error=error;state.reject(error);throw error;}).finally(()=>clearTimeout(timer));
  }
  async create(cwd:string,sessionId:string){
    await this.refresh();this.schedule();
    const link=this.links.values().next().value as Link|undefined;if(!link)return null;
    await link.client.createSession(cwd,undefined,sessionId);
    await this.attach(link,sessionId);await this.ready(link,sessionId);
    return link.client;
  }
  private async snapshot(link:Link,data:any){
    const state=link.sessions.get(data.sessionId);if(!state)return;
    state.cursor=data.cursor;
    state.revision=data.assistantStream?.revision??0;state.attempt=undefined;
    const rows=data.records.map((record:any)=>record.event);
    for(const row of rows){if(row.type==='turn/start'){state.turn=row.data.turn;state.running=true;}if(row.type==='turn/end')state.running=false;}
    try{
      // A reply can commit between disconnect and follow(). Restore its final
      // text even when no new durable event will arrive on this connection.
      // Tool rows are not replayed by the snapshot; keep the projection input
      // bounded to the rows that can produce restored events.
      const projected=rows.filter((row:any)=>BRIDGE_SNAPSHOT_EVENT_TYPES.has(row?.type));
      const restored=await projectDeepseekSessionRows([{type:'session',version:4,id:data.sessionId,cwd:'bridge',createdAt:Date.now()},...projected],'bridge','',Date.now());
      if(this.links.get(link.client.endpoint.pid)!==link||link.sessions.get(data.sessionId)!==state)return;
      this.publish({type:'thread.history.changed',threadId:this.threadId(data.sessionId)});
      for(const event of restored?.events??[])if(['message.delta','user.message','turn.started','turn.completed','context.compaction'].includes(event.type))this.publish({...event,threadId:this.threadId(data.sessionId),replayed:true});
      const attempt=data.assistantStream?.activeAttempt;
      if(attempt){
        state.turn=attempt.turn;state.step=attempt.step;state.running=true;
        state.attempt={id:attempt.attemptId,index:attempt.nextIndex};
        const text=attempt.stream.map((part:any)=>part.type==='text-chunks'?part.texts.join(''):part.type==='chunk'&&part.chunk?.type==='text-delta'?part.chunk.text:'').join('');
        this.publish({type:'message.delta',threadId:this.threadId(data.sessionId),turnId:`deepseek-turn:${data.sessionId}:${state.turn}`,itemId:deepseekAssistantItemId(data.sessionId,state.turn,state.step),text,textSnapshot:true});
      }
      state.resolve();
    }catch(error){
      throw this.projectionFailure(link,state,data.sessionId,error);
    }
  }
  private async durable(link:Link,data:any){
    const state=link.sessions.get(data.sessionId),row=data.event;if(!state||row.seq<=state.cursor)return;
    state.cursor=row.seq;
    if(row.type==='turn/start'){state.turn=row.data.turn;state.running=true;}
    if(row.type==='turn/end')state.running=false;
    const seed={type:'session',version:4,id:data.sessionId,cwd:'bridge',createdAt:row.time};
    const turn={type:'turn/start',seq:-1,time:row.time,data:{turn:Number.isInteger(row.data?.turn)?row.data.turn:state.turn}};
    try{
      const parsed=await projectDeepseekSessionRows([seed,turn,row],'bridge','',row.time);
      if(this.links.get(link.client.endpoint.pid)!==link||link.sessions.get(data.sessionId)!==state)return;
      for(const event of parsed?.events.slice(1)??[])this.publish({...event,threadId:this.threadId(data.sessionId)});
      if(row.type==='assistant/message'||row.type==='turn/end'||row.type==='model/selection'||row.type==='compaction/start'||row.type==='compaction/end')this.publish({type:'usage.updated',threadId:this.threadId(data.sessionId)});
      if(['session/title','model/selection','request/header','goal/change'].includes(row.type))this.publish({type:'thread.history.changed',threadId:this.threadId(data.sessionId)});
    }catch(error){
      throw this.projectionFailure(link,state,data.sessionId,error);
    }
  }
  private stream(link:Link,data:any){
    const state=link.sessions.get(data.sessionId),frame=data.frame;if(!state)return;
    if(frame.type==='start'&&frame.revision===1)state.revision=0;
    if(frame.revision<=state.revision)return;
    if(frame.revision!==state.revision+1){
      state.attempt=undefined;state.revision=frame.revision;
      // Fetch a fresh native baseline; do not append a tail to an unknown head.
      this.enqueue(link,async()=>{await link.client.detach(data.sessionId);await link.client.attach(data.sessionId);});return;
    }
    state.revision=frame.revision;
    if(frame.type==='start'){
      state.turn=frame.turn;state.step=frame.step;state.running=true;state.attempt={id:frame.attemptId,index:0};
      this.publish({type:'message.delta',threadId:this.threadId(data.sessionId),turnId:`deepseek-turn:${data.sessionId}:${state.turn}`,itemId:deepseekAssistantItemId(data.sessionId,state.turn,state.step),text:'',textSnapshot:true});
    }
    const attempt=state.attempt;
    if(!attempt||attempt.id!==frame.attemptId||frame.type==='start')return;
    if(frame.index!==attempt.index)return;
    if(frame.type==='chunk'){
      attempt.index++;
      if(frame.chunk?.type==='text-delta')this.publish({type:'message.delta',eventId:`dsh-stream:${data.sessionId}:${frame.attemptId}:${frame.index}`,threadId:this.threadId(data.sessionId),turnId:`deepseek-turn:${data.sessionId}:${state.turn}`,itemId:deepseekAssistantItemId(data.sessionId,state.turn,state.step),text:frame.chunk.text});
    }
    if(frame.type==='end'){
      state.attempt=undefined;
      if(frame.outcome?.kind==='abandoned'){
        this.publish({type:'message.delta',threadId:this.threadId(data.sessionId),turnId:`deepseek-turn:${data.sessionId}:${state.turn}`,itemId:deepseekAssistantItemId(data.sessionId,state.turn,state.step),text:'',textSnapshot:true});
        this.publish({type:'thread.history.changed',threadId:this.threadId(data.sessionId)});
      }
    }
  }
  private interactionId(link:Link,requestId:string,question=false){return `${question?'agent-question-dsh':'agent-dsh'}-${link.client.endpoint.pid}-${requestId}`;}
  private async requested(link:Link,request:any,question:boolean){
    if(!request.sessionId||!request.requestId)return;
    const id=this.interactionId(link,request.requestId,question);if(this.interactions.has(id))return;
    const threadId=this.threadId(request.sessionId),title=question?'需要你的回答':request.toolName||'执行工具';
    const detail=JSON.stringify(question?{questions:request.questions}:{tool:request.toolName,reason:request.reason});
    await this.store.addApproval({id,rpcId:id,method:question?'agent/question':'agent/permission',threadId,approvalId:id,approvalType:question?'question':'command',title,detail});
    this.interactions.set(id,{link,request,threadId,question});
    this.publish({type:'approval.requested',threadId,approvalId:id,approvalType:question?'question':'command',title,detail});
  }
  private async resolved(link:Link,data:any,question:boolean){
    await this.finish(this.interactionId(link,data.requestId,question),data.outcome==='allowed-once'?'accept':data.outcome==='rejected'?'decline':undefined);
  }
  private async finish(id:string,decision?:'accept'|'decline'){
    const entry=this.interactions.get(id);if(!entry)return;
    this.interactions.delete(id);
    if(decision)await this.store.resolveApproval(id,decision);else await this.store.expireApproval(id);
    this.publish({type:'approval.resolved',threadId:entry.threadId,approvalId:id,decision:decision??'resolved'});
    this.release(entry.request.sessionId);
  }
  async resolveApproval(id:string,decision:'accept'|'decline'){
    const entry=this.interactions.get(id);if(!entry)return false;
    if(entry.question)throw Error('请填写问题的回答');
    await entry.link.client.approvalAnswer(entry.request.requestId,decision==='accept'?'allow':'reject');
    await this.finish(id,decision);return true;
  }
  async answerQuestions(id:string,answers:Record<string,{answers:string[]}>){
    const entry=this.interactions.get(id);if(!entry)return false;
    const replies=entry.request.questions.map((question:any)=>{
      const values=answers[question.id]?.answers;if(!values?.length||values.some(value=>!value.trim()))throw Error('请回答所有问题');
      const labels=new Set((question.options??[]).map((option:any)=>option.label));
      return {id:question.id,selected:values.filter(value=>labels.has(value)),...(values.some(value=>!labels.has(value))?{custom:values.filter(value=>!labels.has(value)).join('\n')}:{})};
    });
    await entry.link.client.questionAnswer(entry.request.requestId,replies);
    await this.finish(id,'accept');return true;
  }
  async close(){
    this.closed=true;clearTimeout(this.timer);await this.refreshing;
    for(const [pid,link] of this.links)await this.drop(pid,link);
  }
}
