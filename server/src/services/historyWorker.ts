import {parentPort} from 'node:worker_threads';
import {warmRustReader} from './rustRead.js';
// A reclaimed worker should only load the reader it serves. In particular,
// the ZCode metadata lane doesn't need any Codex, Claude or DeepSeek parsers.
const codex=()=>import('./codexSessions.js');
const native=()=>import('./zcodeNativeSessions.js');
const tokens=()=>import('./codexTokenUsage.js');
const agy=async()=>{
  const reader=await import('./agySessionTokens.js');
  return {
    async readAgySessionTokens(...args:Parameters<typeof reader.readAgySessionTokensAsync>){
      return reader.readAgySessionTokensAsync(...args);
    },
    async readAgyThreadTokens(...args:Parameters<typeof reader.readAgyThreadTokensAsync>){
      return reader.readAgyThreadTokensAsync(...args);
    },
    async agyContextWindow(...args:Parameters<typeof reader.agyContextWindowAsync>){
      return reader.agyContextWindowAsync(...args);
    },
  };
};
const methods={
  ping:async()=>({ping:async(_key:string,withReader:boolean)=>{
    if(withReader){
      void warmRustReader().catch(()=>{});
      await codex();
    }
    return true;
  }}),
  readAgyDesktopIndex:()=>import('./agyDesktopSessions.js'),
  readAgyDesktopSession:()=>import('./agyDesktopSessions.js'),
  readAgySessionTokens:agy,
  readAgyThreadTokens:agy,
  agyContextWindow:agy,
  readTokenSnapshot:tokens,
  readTokenSnapshots:tokens,
  retentionInventory:()=>import('./subagentRetention.js'),
  pruneRetiredHistory:()=>import('./subagentRetention.js'),
  readCodexThreadUsage:codex,
  readCodexUsageBatch:codex,
  readCodexThreadCompletion:codex,
  readCodexThreadCompletions:codex,
  readStoredThreadEvents:()=>import('./storedThreadHistory.js'),
  readAgyDesktopPage:codex,
  readCodexConversationPreview:codex,
  readZcodeNativeEvents:native,
  readZcodeNativeMetadata:native,
  readZcodeEventsByIds:native,
  readDeepSeekNativeSession:()=>import('./deepseekNativeSessions.js'),
  readClaudeDesktopEvents:()=>import('./claudeDesktopSessions.js'),
  invalidateCodexHistory:codex,
  readRecentSearchEvents:codex,
  readCodexThreadEvents:codex,
  readCodexQuestionEvents:codex,
  readCodexConversationEvents:codex,
  readCodexActivityEventsByIds:codex,
  readCodexThreadEventById:codex,
  readCodexOutputEventById:codex,
  readCodexOutputSourceEventById:codex,
  readCodexThreadEmbeddedImage:codex,
  readCodexHistoryImageSource:codex,
};
parentPort!.on('message',async(message:{id:number;method:keyof typeof methods;args:any[];env:Record<string,string|undefined>})=>{
  try{
    for(const [key,value]of Object.entries(message.env)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
    if(!Object.hasOwn(methods,message.method))throw new Error('不支持的历史读取操作');
    const reader=await methods[message.method]() as Record<string,(...args:any[])=>unknown>;
    const method=reader[message.method];
    const value=await method(...message.args);parentPort!.postMessage({id:message.id,value});
  }catch(error){
    const statusCode=error instanceof Error&&'statusCode' in error?error.statusCode:undefined;
    parentPort!.postMessage({id:message.id,error:error instanceof Error?error.message:'历史读取失败',statusCode});
  }
});
