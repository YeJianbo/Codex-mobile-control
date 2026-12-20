import type {GatewayEvent} from '../types.js';

export type ChannelKind='qq'|'weixin';
// A chat keeps the route it was created with; only new/unbound chats follow the
// account default. 'dot' is the global coordinator, 'harness' the project agent.
export type ChannelRouteMode='harness'|'dot';
export type ChannelAccount={id:string;channel:ChannelKind;label:string};
export type ChannelBinding={id:string;accountId:string;chatId:string;senderId:string;threadId:string};
// Identity must come from the authenticated platform event, never from message text.
export type ChannelMessage={id:string;chatId:string;senderId:string;text:string};
export type ChannelOutput={binding:ChannelBinding;event:Extract<GatewayEvent,{type:'message.delta'|'turn.started'|'turn.completed'|'goal.completed'|'error'}>};
export type ChannelReceipt={requestId:string;state:string;threadId?:string;error?:string;detail?:string};
export interface ChannelProjectSummary{name:string;path:string}
export interface ChannelWorkItem{id:string;title:string;state:string;projectPath?:string;kind:'workflow'|'task'}
/** Platform identity is explicit: the Dot port must never infer scope from text. */
export interface ChannelIdentity{accountId:string;senderId:string;chatId:string}
/** Outer Dot coordination: scoped read-only overview plus explicit, idempotent actions. */
export interface ChannelOrchestrationPort {
  projects(identity:ChannelIdentity):Promise<ChannelProjectSummary[]>;
  active(identity:ChannelIdentity):Promise<{items:ChannelWorkItem[];note?:string}>;
  startWorkflow(input:{identity:ChannelIdentity;requestId:string;workflowId:string;projectPath?:string}):Promise<ChannelReceipt|undefined>;
}
export interface ChannelTaskPort {
  validateThread(threadId:string):Promise<void>;
  submit(input:{requestId:string;threadId?:string;projectPath?:string;text:string;model?:string}):Promise<ChannelReceipt|undefined>;
  validateProject?(projectPath:string):Promise<void>;
  validateDirectModel?(model:string):Promise<void>;
  prepareWorkspace?(requestId:string,previousThreadId?:string):Promise<string>;
  requiresNewThread?(threadId:string,model?:string):Promise<boolean>;
  receipt(requestId:string):Promise<ChannelReceipt|undefined>;
  status?(threadId:string):Promise<string>;
  result?(threadId:string):Promise<string>;
  interrupt?(threadId:string,requestId:string):Promise<void>;
  dot?:ChannelOrchestrationPort;
}
export interface ChannelConnection {
  // The driver owns platform-specific buffering, reply context, limits and delivery receipts.
  onEvent(output:ChannelOutput):void;
  close():Promise<void>;
}
export interface ChannelDriver {
  kind:ChannelKind;
  state?(accountId:string):Record<string,unknown>;
  configure?(accountId:string,value:unknown):Promise<void>;
  login?(accountId:string,verifyCode?:string):Promise<Record<string,unknown>>;
  forget?(accountId:string):void;
  // Resolve only after platform authentication and event subscription succeed.
  // Credentials and QR flows belong to the driver, not to the generic account DTO.
  connect(context:{account:ChannelAccount;signal:AbortSignal;receive:(message:ChannelMessage)=>Promise<ChannelReceipt|undefined>;failed:()=>void}):Promise<ChannelConnection>;
}
