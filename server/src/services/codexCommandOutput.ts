import type {GatewayEvent} from '../types.js';

type PendingOutput={threadId:string;parts:string[];tools:Map<string|undefined,string[]>;length:number};
const maxPreviewChars=256*1024;
const truncatedNotice='\n[输出较长，实时预览已截断]\n';

export function commandOutputPreview(text:string):string {
  return text.length<=maxPreviewChars?text:truncatedNotice+text.slice(-maxPreviewChars);
}

/** Merge transport fragments before persisting/publishing: one terminal segment per window, tool.output grouped by itemId in first-appearance order. */
export class CodexCommandOutput {
  private pending?:PendingOutput;
  private timer?:NodeJS.Timeout;
  private readonly lengths=new Map<string,number>();
  constructor(private readonly publish:(event:GatewayEvent)=>void,private readonly intervalMs=100){}
  append(threadId:string,itemId:string|undefined,text:string):void {
    if(!text)return;
    const key=JSON.stringify([threadId,itemId??null]);
    const previous=this.lengths.get(key)??0;
    if(previous>maxPreviewChars)return;
    if(previous===maxPreviewChars){
      this.lengths.set(key,maxPreviewChars+1);
      this.flush();this.emit(threadId,itemId,truncatedNotice);return;
    }
    const remaining=maxPreviewChars-previous;
    this.lengths.set(key,previous+text.length>maxPreviewChars?maxPreviewChars+1:previous+text.length);
    if(text.length>remaining)text=text.slice(0,remaining)+truncatedNotice;
    if(this.pending&&(this.pending.threadId!==threadId||this.pending.length+text.length>32768))this.flush();
    if(text.length>=32768){this.emit(threadId,itemId,text);return;}
    if(!this.pending){
      this.pending={threadId,parts:[],tools:new Map(),length:0};
      this.timer=setTimeout(()=>this.flush(),this.intervalMs);this.timer.unref();
    }
    const pending=this.pending;
    pending.parts.push(text);
    pending.length+=text.length;
    const parts=pending.tools.get(itemId);
    if(parts)parts.push(text);else pending.tools.set(itemId,[text]);
  }
  finish(threadId:string,itemId?:string):void {
    if(this.pending?.threadId===threadId&&this.pending.tools.has(itemId))this.flush();
    this.lengths.delete(JSON.stringify([threadId,itemId??null]));
  }
  finishThread(threadId:string):void {
    if(this.pending?.threadId===threadId)this.flush();
    for(const key of this.lengths.keys())if((JSON.parse(key) as [string,unknown])[0]===threadId)this.lengths.delete(key);
  }
  flush():void {
    if(this.timer){clearTimeout(this.timer);this.timer=undefined;}
    const pending=this.pending;this.pending=undefined;
    if(!pending)return;
    const text=pending.parts.join('');
    this.publish({type:'terminal.output',threadId:pending.threadId,stream:'stdout',text});
    for(const [itemId,parts] of pending.tools){
      this.publish({type:'tool.output',threadId:pending.threadId,itemId,text:pending.tools.size===1?text:parts.join('')});
    }
  }
  private emit(threadId:string,itemId:string|undefined,text:string):void {
    this.publish({type:'terminal.output',threadId,stream:'stdout',text});
    this.publish({type:'tool.output',threadId,itemId,text});
  }
}
