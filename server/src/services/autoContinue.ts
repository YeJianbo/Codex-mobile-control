import {createHash} from 'node:crypto';
import type {GatewayEvent} from '../types.js';

/** A terminal turn that may start one automatic continuation. */
export type ContinueTurn={key:string;status:'completed'|'error'};

/**
 * Pick the terminal turn a continuation may start from.
 *
 * The newest turn lifecycle event must be a completion carrying a stable turn
 * identity, and nothing may have been typed after it: a user message means the
 * thread already moved on. `nativeKey` supplies that identity for desktop
 * sessions whose live event has no turn id (ZCode publishes completion from the
 * native completion marker); without an identity the terminal is not a trigger,
 * because a request id derived from it would not deduplicate across polls.
 *
 * A manual stop is never continued: `interrupted` is the user's decision for
 * that turn, and auto-continuation must not race the stop button.
 */
export function latestContinueTurn(events:GatewayEvent[],nativeKey?:(status:string)=>string|undefined):ContinueTurn|undefined{
  let latest:{event:Extract<GatewayEvent,{type:'turn.started'|'turn.completed'}>;at:number;index:number}|undefined;
  events.forEach((event,index)=>{
    if(event.type!=='turn.started'&&event.type!=='turn.completed')return;
    const at=Date.parse(event.createdAt||'')||0;
    if(!latest||at>=latest.at)latest={event,at,index};
  });
  if(!latest||latest.event.type!=='turn.completed')return undefined;
  const status=latest.event.status;
  if(status!=='completed'&&status!=='error')return undefined;
  if(events.slice(latest.index+1).some(event=>event.type==='user.message'))return undefined;
  const turnId=latest.event.turnId;
  const key=typeof turnId==='string'&&turnId?`turn:${turnId}`:nativeKey?.(status);
  return key?{key,status}:undefined;
}

/** One request id per terminal turn: retries reuse it, so the durable submission
 * receipt (not the poll loop) decides whether the continuation was sent once. */
export function continueRequestId(threadId:string,turnKey:string):string{
  return 'auto-continue-'+createHash('sha256').update(threadId).update('\0').update(turnKey).digest('hex').slice(0,40);
}

/** ZCode's live completion event carries no turn id; the native completion
 * timestamp is the stable per-turn identity. An error settles at the recorded
 * thread update, which no later poll changes. */
export function zcodeTerminalKey(session:{sessionId:string;completedAt:number;thread:{status:string;updatedAt:string}},status:string):string|undefined{
  if(session.thread.status!==status)return undefined;
  if(status==='completed')return session.completedAt>0?`zcode:${session.sessionId}:${session.completedAt}`:undefined;
  if(status==='error')return `zcode:${session.sessionId}:error:${session.thread.updatedAt}`;
  return undefined;
}

export type ContinueSnapshot={events:GatewayEvent[];nativeKey?:(status:string)=>string|undefined};
export type RuntimeTurnState='running'|'idle'|'unknown';

/**
 * Decide whether one poll may start a continuation, and with which request id.
 * Every input is injected so the ordering the task depends on can be asserted
 * without a live gateway:
 *
 *  1. a manual queue already waiting ends the check (its consumer owns the next turn);
 *  2. a running/queued/starting turn is left alone;
 *  3. the newest lifecycle event must be an identified terminal;
 *  4. a desktop runtime must answer "idle" — "running" keeps the turn, and
 *     "unknown" (a dropped probe) must also keep it, because a connection
 *     failure is not evidence that the turn ended;
 *  5. the snapshot, switch and queue are read again after the probe, since the
 *     probe takes time and the user may have stopped or typed meanwhile.
 */
export async function planAutoContinue(input:{
  threadId:string;
  snapshot:()=>ContinueSnapshot;
  switchOn:()=>boolean;
  pendingDelivery:()=>boolean;
  status:()=>Promise<string>;
  ledgerStatus:()=>Promise<string>;
  probeRuntime?:()=>Promise<RuntimeTurnState>;
}):Promise<string|undefined>{
  if(input.pendingDelivery())return undefined;
  if(['running','queued','starting'].includes(await input.status()))return undefined;
  const before=input.snapshot();
  if(!latestContinueTurn(before.events,before.nativeKey))return undefined;
  if(input.probeRuntime&&await input.probeRuntime()!=='idle')return undefined;
  // The probe took time. Re-read everything that decides the send.
  const after=input.snapshot();
  const terminal=latestContinueTurn(after.events,after.nativeKey);
  if(!terminal)return undefined;
  if(!input.switchOn())return undefined;
  if(input.pendingDelivery())return undefined;
  if(await input.ledgerStatus()==='running')return undefined;
  return continueRequestId(input.threadId,terminal.key);
}

