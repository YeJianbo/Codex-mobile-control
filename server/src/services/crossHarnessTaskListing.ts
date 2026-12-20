// Task listing query and projection layer extracted from CrossHarnessTasks.
// Every file-backed read here goes through the native task_index/task_listing
// readers; :memory: keeps its local SQL connection in the service itself.
import {rustRead} from './rustRead.js';
import type {CrossHarnessCompletion,Round,Task} from './crossHarnessTasks.js';

export type TaskListingPeer = {
  id:string;senderTaskId:string;state:string;
  repliedAt?:string|null;processedAt?:string|null;injectedAt?:string|null;expiresAt?:string|null;
  guide?:string|null;error?:string|null;resultState?:string|null;resultError?:string|null;createdAt:string;
};
export type TaskListingRemote = Pick<{
  id:string;state:string;error?:string|null;resultState?:string|null;resultError?:string|null;createdAt:string;
},'id'|'state'|'error'|'resultState'|'resultError'|'createdAt'>;
export type TaskListingMail={peers:TaskListingPeer[];remote:TaskListingRemote[]};
export type TaskListingQueue={queuePosition?:number|null;queueReason?:string|null;queuedAt:string;batchId?:string|null;key?:string|null;dependsOn:string[];afterTaskId?:string|null};
export type TaskListingRoundHeader=Pick<Round,'id'|'createdAt'|'accessMode'>;
export type TaskListingRound=Pick<Round,'taskId'|'requestId'|'queueState'|'localError'|'localState'|'completion'|'resultVersion'|
  'notifyParent'|'parentNotifiedAt'|'deliveredAt'|'deliveredVersion'|'parentConsumedAt'|'parentConsumedVersion'|
  'deliveryUncertainAt'|'deliveryUncertainVersion'|'notificationError'>;
export type NativeTaskListing={task:Task;rounds:TaskListingRoundHeader[];latest:TaskListingRound;queue?:TaskListingQueue;derivedName?:string|null;dispatchCommand?:string|null;mail?:TaskListingMail};
export type TaskListingPeerMessageSummary={messageId:string;state:string;deliveryState:string;processedAt?:string;guide?:string;error?:string;resultState?:string;resultError?:string;createdAt:string};
export type TaskListingPeerSummary={outgoing?:TaskListingPeerMessageSummary;incoming?:TaskListingPeerMessageSummary};
export type TaskListingRemoteSummary={latest:{messageId:string;state:string;error?:string;resultState?:string;resultError?:string;createdAt:string}};
export type TaskListingParentNotification={state:'delivered'|'consumed'|'uncertain'|'queued'|'pending';error?:string};
export type TaskListingItem=Task&{
  state:string;result:string;turnId:undefined;rounds:TaskListingRoundHeader[];error?:string;
  peer?:TaskListingPeerSummary;remotePeer?:TaskListingRemoteSummary;parentNotification?:TaskListingParentNotification;
  queueReason?:string;queuePosition?:number;queuedAt?:string;batchId?:string;key?:string;dependsOn?:string[];afterTaskId?:string;
};

export type TaskListingQuery=
  |{scope:'parent';parentId:string;limit?:number;cursor?:string}
  |{scope:'overview';limit:number};

type RemoteTaskRow={id:string;parentId:string;model:string;effort:string|null;childId:string|null;name:string|null;createdAt:string;roundCreatedAt:string|null};

type IndexQuery=TaskListingQuery|{scope:'visible';ids:string[]}|{scope:'remote';prefix:string;cursor?:{createdAt:string;id:string};limit:number};
type IndexRows<Q>=Q extends {scope:'visible'}?[string,string][]:Q extends {scope:'remote'}?RemoteTaskRow[]:{id:string}[];

export async function readTaskIndex<Q extends IndexQuery>(file:string,input:Q):Promise<IndexRows<Q>>{
  const rows=await rustRead<IndexRows<Q>>('task_index',{file,...input});
  if(!rows){
    const message=input.scope==='visible'?'核对任务归属失败':input.scope==='remote'?'读取远程任务目录失败':'读取子任务目录失败';
    throw Object.assign(Error(message),{statusCode:503});
  }
  return rows;
}

export async function readTaskListing(file:string,ids:string[],parentId:string|undefined,needNames:string[]):Promise<NativeTaskListing[]>{
  const rows=await rustRead<NativeTaskListing[]>('task_listing',{file,ids,parentId,needNames});
  if(!rows)throw Object.assign(Error('读取子任务回执失败'),{statusCode:503});
  return rows;
}

export type TaskListingProjectionContext={
  displayName:(task:Task)=>Task;
  peerSummary:(taskId:string,peers?:TaskListingPeer[])=>TaskListingPeerSummary|undefined;
  remotePeerSummary:(taskId:string,remote?:TaskListingRemote[])=>TaskListingRemoteSummary|undefined;
  isDispatching:(requestId:string)=>boolean;
};

export function projectQueueListing(task:Task,round:TaskListingRound,rounds:TaskListingRoundHeader[],queue:TaskListingQueue):TaskListingItem{
  const cancelled=round.queueState==='cancelled';
  return {...task,state:cancelled?'cancelled':'queued',result:'',turnId:undefined,rounds,
    error:cancelled?(round.localError||'已取消排队任务'):undefined,
    queueReason:queue.queueReason||undefined,queuePosition:queue.queuePosition??undefined,
    queuedAt:queue.queuedAt,...(queue.batchId?{batchId:queue.batchId}:{}),
    ...(queue.key?{key:queue.key}:{}),...(queue.dependsOn.length?{dependsOn:queue.dependsOn}:{}),
    ...(queue.afterTaskId?{afterTaskId:queue.afterTaskId}:{})};
}

export function projectPersistedListing(input:{
  task:Task;round:TaskListingRound;rounds:TaskListingRoundHeader[];mail?:TaskListingMail;queue?:TaskListingQueue;
  context:TaskListingProjectionContext;
}):TaskListingItem|undefined{
  const {task,round,rounds,mail,queue,context}=input;
  if(queue)return projectQueueListing(context.displayName(task),round,rounds,queue);
  if(round.queueState!=='queued'&&round.queueState!=='cancelled'&&round.completion&&round.resultVersion&&!round.localError&&!round.localState&&task.execution!=='native-schedule'&&!context.isDispatching(round.requestId)){
    let persisted:Partial<CrossHarnessCompletion>|undefined;
    try{persisted=JSON.parse(round.completion) as Partial<CrossHarnessCompletion>;}catch{persisted=undefined;}
    const pState=typeof persisted?.state==='string'?persisted.state:'';
    if(persisted&&['completed','failed','interrupted'].includes(pState)&&(!persisted.version||persisted.version===round.resultVersion)&&(!persisted.childId||!task.childId||persisted.childId===task.childId)){
      const pResult=typeof persisted.result==='string'?persisted.result:'',pError=persisted.error||undefined;
      const notification=round;
      const notificationState=notification?.notifyParent===1?(
        notification.deliveredAt&&notification.deliveredVersion===notification.resultVersion?'delivered'
        :notification.parentConsumedAt&&notification.parentConsumedVersion===notification.resultVersion?'consumed'
        :notification.deliveryUncertainAt&&notification.deliveryUncertainVersion===notification.resultVersion?'uncertain'
        :notification.parentNotifiedAt?'queued':'pending'
      ):undefined;
      const peer=context.peerSummary(task.id,mail?.peers),remotePeer=context.remotePeerSummary(task.id,mail?.remote);
      return {...context.displayName(task),...(task.childId?{reuse:{lastRoundAt:rounds.at(-1)?.createdAt,...(persisted.lastModelAt?{lastModelAt:persisted.lastModelAt}:{})}}:{}),state:pState,result:pResult,turnId:undefined,rounds,error:pError,
        ...(peer?{peer}:{}),...(remotePeer?{remotePeer}:{}),
        ...(notificationState?{parentNotification:{state:notificationState,...(notification?.notificationError?{error:notification.notificationError}:{})}}:{})};
    }
  }
  return undefined;
}

export function projectNativeListing(row:NativeTaskListing,now:number,context:TaskListingProjectionContext):{item:TaskListingItem|undefined;validUntil:number}{
  const mail=row.mail??{peers:[],remote:[]};
  const item=projectPersistedListing({task:row.task,round:row.latest,rounds:row.rounds,mail,queue:row.queue,context});
  let validUntil=Infinity;
  for(const peer of mail.peers??[]){
    const expiry=Date.parse(peer.expiresAt??'');
    if(expiry>now)validUntil=Math.min(validUntil,expiry);
  }
  return {item,validUntil};
}
