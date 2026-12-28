import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {appHome} from '../services/paths.js';
import {rustReadSync,rustWriteSync} from '../services/rustSync.js';
import {rustRead} from '../services/rustRead.js';
import type {ChannelAccount,ChannelBinding} from './types.js';

export class ChannelStore {
  private bindingsCache?:ChannelBinding[];
  private readonly bindingsByThread=new Map<string,ChannelBinding[]>();
  // Accounts and private values change only through this store's writes, so
  // they follow the same write-through cache as bindings: every read used to
  // spawn a process, and the channel service reads them per thread event.
  private accountsCache?:ChannelAccount[];
  private readonly privateCache=new Map<string,unknown>();
  private initialized=false;
  constructor(private readonly file=path.join(appHome(),'channels.sqlite')){}
  // Called before the store is handed to the service or its event subscriber.
  async prepareRestore(){
    const read=<T>(action:string,extra:Record<string,unknown>={})=>
      rustRead<T>('channels_store',{file:this.file,action,...extra});
    const [accounts,bindings]=await Promise.all([read<ChannelAccount[]>('accounts'),read<ChannelBinding[]>('bindings')]);
    if(bindings){
      this.bindingsCache=bindings;
      for(const binding of bindings)this.indexBinding(binding);
    }
    if(!accounts)return;
    this.accountsCache=accounts;
    await Promise.all(accounts.map(async({id,channel})=>{
      const load=async(key:string)=>{
        const value=await read<unknown>('privateValue',{accountId:id,key});
        if(value!==undefined)this.privateCache.set(ChannelStore.privateKey(id,key),value??undefined);
        return value;
      };
      if(await load('enabled')){
        await load(channel);
        if(channel==='weixin')await load('weixin-cursor');
      }
    }));
  }
  private static privateKey(accountId:string,key:string){return accountId+'\u0000'+key;}
  private dropPrivate(accountId:string){
    const prefix=accountId+'\u0000';
    for(const key of [...this.privateCache.keys()])if(key.startsWith(prefix))this.privateCache.delete(key);
  }
  private ensureDir(){
    if(!this.initialized){
      mkdirSync(path.dirname(this.file),{recursive:true});
      this.initialized=true;
    }
  }
  private read<T>(action:string,extra:Record<string,unknown>={}):T{
    return rustReadSync<T>('channels_store',{file:this.file,action,...extra});
  }
  private write<T=Record<string,unknown>>(action:string,extra:Record<string,unknown>={}):T{
    this.ensureDir();
    const raw=rustWriteSync(['--channels'],{id:1,input:{file:this.file,action,...extra}});
    const parsed=JSON.parse(raw) as {value?:T&{status?:string}};
    if(parsed.value?.status!=='ok')throw Object.assign(new Error(`channels_store.${action} 写入未确认，请检查 cmc-write 和 channels.sqlite`),{statusCode:503});
    return parsed.value;
  }
  private loadBindings(){
    if(this.bindingsCache)return;
    this.bindingsCache=this.read<ChannelBinding[]>('bindings')??[];
    this.bindingsByThread.clear();
    for(const row of this.bindingsCache)this.indexBinding(row);
  }
  private indexBinding(row:ChannelBinding){
    const list=this.bindingsByThread.get(row.threadId);
    if(list)list.push(row);else this.bindingsByThread.set(row.threadId,[row]);
  }
  private unindexBinding(row:ChannelBinding){
    const list=this.bindingsByThread.get(row.threadId);
    if(!list)return;
    const at=list.findIndex(item=>item.id===row.id);
    if(at>=0)list.splice(at,1);
    if(!list.length)this.bindingsByThread.delete(row.threadId);
  }
  private dropCachedBindings(predicate:(row:ChannelBinding)=>boolean){
    if(!this.bindingsCache)return;
    const removed=this.bindingsCache.filter(predicate);
    if(!removed.length)return;
    this.bindingsCache=this.bindingsCache.filter(row=>!predicate(row));
    for(const row of removed)this.unindexBinding(row);
  }
  private dropAllBindings(){this.bindingsCache=undefined;this.bindingsByThread.clear();}
  accounts(){if(!this.accountsCache)this.accountsCache=this.read<ChannelAccount[]>('accounts')??[];return this.accountsCache.slice();}
  account(id:string){const row=this.accounts().find(item=>item.id===id);return row?{...row}:undefined;}
  addAccount(channel:ChannelAccount['channel'],label:string){
    const id=randomUUID();
    try{return this.write<{row:ChannelAccount}>('addAccount',{id,channel,label}).row;}
    finally{this.accountsCache=undefined;}
  }
  bindings(){this.loadBindings();return this.bindingsCache!.slice();}
  bindingsForThread(threadId:string){this.loadBindings();return (this.bindingsByThread.get(threadId)??[]).slice();}
  hasBindingForThread(threadId:string){this.loadBindings();return (this.bindingsByThread.get(threadId)?.length??0)>0;}
  bind(input:Omit<ChannelBinding,'id'>){
    this.loadBindings();
    let result:{row:ChannelBinding};
    try{result=this.write<{row:ChannelBinding}>('bind',{id:randomUUID(),...input});}
    catch(error){this.dropAllBindings();throw error;}
    const row=result.row;
    const index=this.bindingsCache!.findIndex(item=>item.id===row.id);
    if(index>=0){this.unindexBinding(this.bindingsCache![index]);this.bindingsCache![index]=row;}
    else this.bindingsCache!.push(row);
    this.indexBinding(row);
    return row;
  }
  unbind(id:string){try{this.write('unbind',{id});}finally{this.dropCachedBindings(row=>row.id===id);}}
  removeAccount(id:string){
    try{this.write('removeAccount',{id});}
    finally{this.dropCachedBindings(row=>row.accountId===id);this.accountsCache=undefined;this.dropPrivate(id);}
  }
  resetIdentity(id:string){
    try{this.write('resetIdentity',{id});}
    finally{this.dropCachedBindings(row=>row.accountId===id);this.dropPrivate(id);}
  }
  privateValue<T>(accountId:string,key:string):T|undefined{
    const cacheKey=ChannelStore.privateKey(accountId,key);
    if(this.privateCache.has(cacheKey))return this.privateCache.get(cacheKey) as T|undefined;
    const value=this.read<T|null>('privateValue',{accountId,key});
    const parsed=value===null?undefined:value;
    this.privateCache.set(cacheKey,parsed);
    return parsed;
  }
  putPrivate(accountId:string,key:string,value:unknown){
    try{this.write('putPrivate',{accountId,key,rawValue:JSON.stringify(value)});}
    finally{this.privateCache.delete(ChannelStore.privateKey(accountId,key));}
  }
  assignRequest(accountId:string,requestId:string,threadId:string){
    return this.write<{changed:boolean}>('assignRequest',{accountId,requestId,threadId}).changed;
  }
  acceptThread(requestId:string,threadId:string){
    let result:{binding:ChannelBinding|null};
    try{result=this.write<{binding:ChannelBinding|null}>('acceptThread',{requestId,threadId,suggestedBindingId:randomUUID()});}
    catch(error){this.dropAllBindings();throw error;}
    const row=result.binding;
    if(row&&this.bindingsCache){
      const index=this.bindingsCache.findIndex(item=>item.id===row.id);
      if(index>=0){this.unindexBinding(this.bindingsCache[index]);this.bindingsCache[index]=row;}
      else this.bindingsCache.push(row);
      this.indexBinding(row);
    }
  }
  /** Resident-reader read: inbound messages must not block the event loop. A
   * missing reply is a read failure, never "no earlier request", so a replay
   * cannot be resubmitted on an uncertain answer. */
  async findRequestAsync(accountId:string,chatId:string,senderId:string,messageId:string) {
    const row=await rustRead<{requestId:string;threadId:string}|null>('channels_store',{file:this.file,action:'findRequest',accountId,chatId,senderId,messageId});
    if(row===undefined)throw Error('读取通道请求记录未得到结果');
    return row??undefined;
  }
  request(binding:ChannelBinding,messageId:string){
    // Persist the ID and original thread before submitting; replays never target a newly bound thread.
    const result=this.write<{row:{requestId:string;threadId:string}}>('request',{
      accountId:binding.accountId,messageId,chatId:binding.chatId,senderId:binding.senderId,threadId:binding.threadId,requestId:randomUUID(),
    });
    return result.row;
  }
  revokeQqAccess(accountId:string){
    try{this.write('revokeQqAccess',{accountId});}
    finally{this.dropCachedBindings(row=>row.accountId===accountId);this.dropPrivate(accountId);}
  }
  claimQqPairing(accountId:string,senderId:string,digestHex:string,nowMs:number):boolean{
    // The claim rewrites qq-authorized and qq-pairing inside the same write.
    try{return this.write<{accepted:boolean}>('claimQqPairing',{accountId,senderId,digestHex,nowMs}).accepted;}
    finally{this.dropPrivate(accountId);}
  }
  close(){this.dropAllBindings();this.accountsCache=undefined;this.privateCache.clear();}
}
