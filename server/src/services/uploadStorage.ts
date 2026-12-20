import type {FastifyInstance} from 'fastify';
import type {StateStore} from './stateStore.js';

export type UploadRef={kind:'image'|'file';id:string};
const imageId=/^[a-f\d-]{36}\.(png|jpg|gif|webp)$/;
const fileId=/^[a-f\d-]{36}$/;
const key=(ref:UploadRef)=>`${ref.kind}:${ref.id}`;
function refs(value:unknown):UploadRef[]{
  if(!Array.isArray(value)||value.length>10000)throw Error('附件列表无效');
  return [...new Map(value.map(row=>{
    if(!row||!['image','file'].includes(row.kind)||typeof row.id!=='string'||!(row.kind==='image'?imageId:fileId).test(row.id))throw Error('附件标识无效');
    return [key(row),{kind:row.kind,id:row.id} as UploadRef] as const;
  })).values()];
}
function ownerId(value:unknown){if(typeof value!=='string'||!/^[-a-zA-Z0-9_]{8,100}$/.test(value))throw Error('草稿设备标识无效');return value;}

export class UploadStorage {
  private uploading=new Set<object>();
  constructor(private store:StateStore,private busy:()=>Promise<string>){ }
  private cleaning=new Set<string>();
  async pin(owner:unknown,ref:UploadRef){
    if(owner)await this.store.addUploadDraft(ownerId(owner),ref);
  }
  // Only submissions referencing a selected ID can race its deletion.
  assertAvailable(message:{images?:{id:string}[];files?:{id:string}[]}){
    if(this.cleaning.size&&(message.images?.some(x=>this.cleaning.has(x.id))||message.files?.some(x=>this.cleaning.has(x.id))))
      throw Error('所选附件正在清理，请刷新后再发送');
  }
  async list(){
    const {items,totalBytes}=await this.store.listUploads();
    const blockedReason=await this.busy()||(this.uploading.size?'附件正在上传，完成后再清理':'');
    return {items,totalBytes,blockedReason};
  }
  async cleanup(value:unknown){
    const selected=refs(value);if(selected.length>1000)throw Error('一次最多清理 1000 个附件');
    const reason=await this.busy()||(this.uploading.size?'附件正在上传，完成后再清理':this.cleaning.size?'正在清理附件':'');
    if(reason||!selected.length)return {deletedCount:0,deletedBytes:0,skipped:selected.map(({id})=>({id,reason})),failed:[]};
    this.cleaning=new Set(selected.map(ref=>ref.id));
    try{return await this.store.cleanupUploads(selected);}
    finally{this.cleaning.clear();}
  }
  register(app:FastifyInstance){
    app.addHook('onRequest',async request=>{if(request.method==='POST'&&['/api/uploads/images','/api/uploads/files'].includes(request.url.split('?')[0]))this.uploading.add(request);});
    app.addHook('onResponse',async request=>{this.uploading.delete(request);});
    app.addHook('onError',async request=>{this.uploading.delete(request);});
    app.get('/api/uploads/storage',()=>this.list());
    app.put('/api/uploads/drafts',async request=>{
      const body=request.body as {owner?:unknown;items?:unknown};
      const items=refs(body?.items);
      if(items.some(ref=>this.cleaning.has(ref.id)))throw Error('所选附件正在清理，请刷新后再保存');
      await this.store.setUploadDrafts(ownerId(body?.owner),items);
      return {ok:true};
    });
    app.post('/api/uploads/cleanup',request=>this.cleanup((request.body as {items?:unknown})?.items));
  }
}
