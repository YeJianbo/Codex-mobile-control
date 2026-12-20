import fs from 'node:fs/promises';
import {rustReceiptStore} from './rustRead.js';
import type {CommandReceipt} from './commandReceipts.js';

type StoreReply =
  | ({status:'ok'} & Record<string,unknown>)
  | {status:'error';message?:string}
  | {status:'failed'};

function unconfirmed(operation:string){
  return new Error(`提交记录${operation}未确认，请检查 cmc-write 和回执数据库`);
}

// Every request keeps its identity on disk; only the working set belongs in memory.
export class ReceiptStore {
  readonly databasePath:string;

  constructor(private readonly legacyFile:string){
    this.databasePath=legacyFile.replace(/\.json$/i,'')+'.sqlite';
  }

  private async request<T>(input:Record<string,unknown>,operation:string):Promise<T>{
    const reply=await rustReceiptStore<StoreReply>({file:this.databasePath,...input});
    if(!reply)throw unconfirmed(operation);
    if(reply.status==='error'){
      throw new Error(typeof reply.message==='string'&&reply.message?reply.message:`提交记录${operation}失败`);
    }
    if(reply.status!=='ok')throw unconfirmed(operation);
    return reply as unknown as T;
  }

  async open():Promise<void>{
    await this.request({action:'open',legacyFile:this.legacyFile},'初始化');
  }

  async get(id:string):Promise<CommandReceipt|undefined>{
    const reply=await this.request<{row?:unknown}>({action:'get',id},'读取');
    const row=reply.row;
    if(row===undefined)throw unconfirmed('读取');
    return row===null?undefined:row as CommandReceipt;
  }

  async put(row:CommandReceipt):Promise<void>{
    await this.request({action:'put',row},'保存');
  }

  async list():Promise<CommandReceipt[]>{
    const reply=await this.request<{rows?:unknown}>({action:'list'},'读取');
    if(!Array.isArray(reply.rows))throw unconfirmed('读取');
    return reply.rows as CommandReceipt[];
  }

  // Explicit export supports a code rollback without losing newer request identities.
  async exportJson(file:string):Promise<void>{
    const reply=await this.request<{rows?:unknown}>({action:'export'},'读取');
    if(!Array.isArray(reply.rows))throw unconfirmed('读取');
    const temporary=file+'.tmp';
    await fs.writeFile(temporary,JSON.stringify(reply.rows),{mode:0o600});
    await fs.rename(temporary,file);
  }

  close():void{}
}
