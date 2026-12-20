import type {FastifyInstance} from 'fastify';
import type {ServerConfig} from '../types.js';
import type {StateStore} from '../services/stateStore.js';
import type {EventHub} from '../services/eventHub.js';
import {watchDeepSeekSessions} from '../services/deepseekNativeSessions.js';
import {watchZcodeSessions} from '../services/zcodeNativeSessions.js';
import {watchClaudeDesktopSessions} from '../services/claudeDesktopSessions.js';
import {watchAgyDesktopSessions} from '../services/agyDesktopSessions.js';
import {harnessEnabled} from './switches.js';

/**
 * Harness session watchers, keyed by the harness they synchronize. A disabled
 * harness must stop its watcher, and re-enabling it has to hot-mount without a
 * gateway restart, so each lane is registered as a start/stop pair instead of
 * one startup-time fire-and-forget.
 */
export type HarnessWatcherLane={agent:'deepseek'|'zcode'|'claude-desktop'|'antigravity-desktop';start:()=>Promise<()=>Promise<void>>;stop?:()=>Promise<void>;};

export type HarnessWatchersOptions={
  config:ServerConfig;
  store:StateStore;
  hub:EventHub;
  /** Whether a gateway-owned turn is live on the thread; native mirrors must not overwrite it. */
  owns:(threadId:string)=>boolean;
  log:FastifyInstance['log'];
};

// Desktop watchers follow the same harness switch as their CLI counterpart:
// turning off Claude or Antigravity must also stop the desktop session sync.
const laneHarness=(agent:HarnessWatcherLane['agent']) => agent==='claude-desktop'?'claude':agent==='antigravity-desktop'?'antigravity':agent;

export class HarnessWatchers {
  private readonly nativeWatchers:Promise<()=>Promise<void>>[]=[];
  private readonly lanes:HarnessWatcherLane[];

  constructor(private readonly options:HarnessWatchersOptions){
    const {store,hub,owns}=options;
    this.lanes=[
      {agent:'deepseek',start:async()=>watchDeepSeekSessions(store,hub,owns)},
      {agent:'zcode',start:async()=>watchZcodeSessions(store,hub,owns)},
      {agent:'claude-desktop',start:async()=>watchClaudeDesktopSessions(store,hub,owns)},
      {agent:'antigravity-desktop',start:async()=>watchAgyDesktopSessions(store,hub,owns)},
    ];
  }

  async mount():Promise<void>{
    const {config,log}=this.options;
    for(const lane of this.lanes){
      if(!harnessEnabled(config,laneHarness(lane.agent)))continue;
      if(lane.stop)continue;
      const watcher=Promise.resolve().then(lane.start);
      watcher.catch(error=>log.error({error},'会话同步初始化失败'));
      this.nativeWatchers.push(watcher);
      lane.stop=await watcher.then(stop=>stop,()=>undefined);
    }
  }

  async unmount(agent:'deepseek'|'zcode'|'claude'|'antigravity'):Promise<void>{
    for(const lane of this.lanes.filter(row=>laneHarness(row.agent)===agent)){
      if(!lane.stop)continue;
      const stop=lane.stop;lane.stop=undefined;
      await stop().catch(error=>this.options.log.warn({error},'会话同步停止失败'));
    }
  }

  /** Gateway shutdown: every watcher ever mounted is released, including lanes stopped earlier. */
  async close():Promise<void>{
    for(const watcher of await Promise.allSettled(this.nativeWatchers))if(watcher.status==='fulfilled')await watcher.value();
  }
}
