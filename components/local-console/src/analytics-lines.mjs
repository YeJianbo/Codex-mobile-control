import chain from 'stream-chain';
import {parser} from 'stream-json';
import {filter} from 'stream-json/filters/filter.js';
import Assembler from 'stream-json/assembler.js';

const MAX_LINE=1024*1024;
// Large screenshots/tool results dominate rollout size. Keep the fields used by
// analytics while streaming past their bodies, rather than dropping the event.
const fields=/^(?:type|timestamp|payload\.(?:id|timestamp|creator_account_id|model_provider|forked_from_id|forkedFromId|forked_from|type|thread_id|thread_settings|threadSettings|turn_id|turnId|collaboration_mode|model|effort|reasoning_effort|service_tier|serviceTier|name|call_id|info|rate_limits|arguments|input))(?:\.|$)/;
function projection(){
  const stream=chain([parser({packStrings:false,streamStrings:true,streamKeys:false}),filter({filter:fields,acceptObjects:true})]);
  const assembler=new Assembler();let string='',error;
  stream.on('data',token=>{
    if(token.name==='startString')string='';
    else if(token.name==='stringChunk')string+=token.value.slice(0,Math.max(0,MAX_LINE-string.length));
    else if(token.name==='endString')assembler.stringValue(string);
    else assembler[token.name]?.(token.value);
  });
  const done=new Promise(resolve=>{stream.once('end',resolve);stream.once('error',e=>{error=e;resolve();});});
  return {
    async write(bytes){if(error)return;await new Promise(resolve=>stream.write(bytes,e=>{if(e)error=e;resolve();}));},
    async finish(){stream.end();await done;return error?{error}:{record:assembler.current};}
  };
}

export class AnalyticsLines{
  constructor(offset=0){this.offset=offset;this.start=offset;this.parts=[];this.size=0;this.large=null;}
  async push(chunk){
    const rows=[];let at=0;
    while(at<chunk.length){
      const newline=chunk.indexOf(10,at),end=newline<0?chunk.length:newline,part=chunk.subarray(at,end);
      if(!this.large&&this.size+part.length>MAX_LINE){
        this.large=projection();for(const bytes of this.parts)await this.large.write(bytes);this.parts=[];
      }
      if(this.large)await this.large.write(part);else this.parts.push(part);
      this.size+=part.length;this.offset+=part.length;
      if(newline<0)break;
      this.offset++;
      let result;
      if(this.large)result=await this.large.finish();
      else{try{result={record:JSON.parse(Buffer.concat(this.parts,this.size).toString('utf8'))};}catch(error){result={error};}}
      rows.push({...result,position:this.start,end:this.offset});
      this.start=this.offset;this.parts=[];this.size=0;this.large=null;at=newline+1;
    }
    return rows;
  }
}
