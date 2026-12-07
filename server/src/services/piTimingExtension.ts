// Native request hooks preserve timing and normalize provider wire payloads
// without changing the saved assistant messages.
import piShellTimeoutExtension from './piShellTimeoutExtension.js';

export default function piTimingExtension(pi:any){
  piShellTimeoutExtension(pi);
  pi.on('before_provider_request',(event:any,ctx:any)=>{
    if(ctx.model?.provider!=='ecnu'||ctx.model.api!=='openai-responses')return;
    const payload=event.payload;
    if(!payload||!Array.isArray(payload.input))return;
    // Pi can serialize a streamed empty text placeholder before the encrypted
    // reasoning item. ECNU treats that empty assistant message as a boundary and
    // fails the following tool continuation. Keep the reasoning and call IDs;
    // omit only assistant messages with no content on the wire.
    const input=payload.input.filter((item:any)=>!(item?.role==='assistant'&&
      (item.type===undefined||item.type==='message')&&Array.isArray(item.content)&&
      item.content.every((part:any)=>['output_text','text'].includes(part?.type)&&part.text==='')));
    if(input.length!==payload.input.length)return {...payload,input};
  });
  let request:{timestamp:number;firstTextMs?:number;firstOutputMs?:number}|undefined;
  pi.on('message_start',(event:any)=>{
    if(event.message.role==='assistant')request={timestamp:event.message.timestamp};
  });
  pi.on('message_update',(event:any)=>{
    if(!request||event.message.role!=='assistant'||event.message.timestamp!==request.timestamp)return;
    const update=event.assistantMessageEvent;
    if(!['text_delta','thinking_delta','toolcall_delta'].includes(update.type)||!update.delta)return;
    const elapsed=Math.max(0,Date.now()-request.timestamp);
    request.firstOutputMs??=elapsed;
    if(update.type==='text_delta')request.firstTextMs??=elapsed;
  });
  pi.on('message_end',(event:any)=>{
    if(event.message.role!=='assistant'||!request||event.message.timestamp!==request.timestamp)return;
    const {timestamp,...timing}=request;request=undefined;
    // Native duration uses a monotonic clock; hook dispatch and wall-clock
    // rounding can put an observed first token 1ms beyond that final boundary.
    if(Number.isFinite(event.message.durationMs))for(const key of ['firstTextMs','firstOutputMs'] as const){
      if(timing[key]!==undefined)timing[key]=Math.min(timing[key],event.message.durationMs);
    }
    return {message:{...event.message,...timing}};
  });
}
