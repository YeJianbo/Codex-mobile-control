export function filterRelayTools(body,flags={}){
  const blocked=type=>flags.filterImages&&type==='image_generation'||flags.filterWebSearch&&(type==='web_search'||type==='web_search_preview'||/^web_search_\d+$/.test(type||''));
  const payload={...body};
  if(Array.isArray(body.tools))payload.tools=body.tools.filter(t=>!blocked(t.type));
  if(body.tool_choice&&blocked(body.tool_choice.type))delete payload.tool_choice;
  if(body.tool_choice?.type==='allowed_tools'&&Array.isArray(body.tool_choice.tools)){const tools=body.tool_choice.tools.filter(t=>!blocked(t.type));if(tools.length)payload.tool_choice={...body.tool_choice,tools};else delete payload.tool_choice;}
  return payload;
}

// OpenCode's Responses adapter accepts JSON function tools, while Codex can
// expose its execution tool as freeform text. Preserve that text in one field
// and restore the original call type before Codex dispatches the result.
export function functionRelayTools(body){
  const names=new Set();
  const tool=value=>{
    if(value.type==='namespace')return {...value,tools:value.tools.map(tool)};
    if(value.type!=='custom')return value;
    names.add(value.name);
    return {type:'function',name:value.name,description:`Pass the tool's exact text input in the input field.\n${value.description||''}${value.format?.definition?'\nInput grammar:\n'+value.format.definition:''}`,
      parameters:{type:'object',properties:{input:{type:'string'}},required:['input'],additionalProperties:false},strict:true};
  };
  const tools=body.tools?.map(tool);
  // A reasoning item without its encrypted payload is a lookup in the issuer's
  // store. OpenCode cannot resolve IDs from older turns or another provider;
  // keep self-contained reasoning and the actual messages/tool results.
  const textOutputsByCall=new Map();
  const input=Array.isArray(body.input)?body.input.flatMap(item=>{
    if(item.type==='reasoning'&&(typeof item.encrypted_content!=='string'||!item.encrypted_content.length))return [];
    if(item.type==='custom_tool_call'){
      names.add(item.name);
      const {input,...rest}=item;
      return [{...rest,type:'function_call',arguments:JSON.stringify({input})}];
    }
    if(item.type==='custom_tool_call_output'){
      const result={...item,type:'function_call_output'};
      if(typeof item.call_id==='string'&&item.call_id&&typeof item.output==='string'){
        const previous=textOutputsByCall.get(item.call_id);
        if(previous){
          // A yielded exec can emit a cell receipt and progress under one call ID.
          const separator=previous.output&&!previous.output.endsWith('\n')?'\n':'';
          previous.output+=separator+item.output;
          return [];
        }
        textOutputsByCall.set(item.call_id,result);
      }
      return [result];
    }
    return [item];
  }):body.input;
  const choice=value=>value?.type==='custom'?{...value,type:'function'}:value?.type==='allowed_tools'?{...value,tools:value.tools.map(choice)}:value;
  return {body:{...body,...(tools?{tools}:{}),...(input!==undefined?{input}:{}),...(body.tool_choice?{tool_choice:choice(body.tool_choice)}:{})},names};
}

export async function restoreRelayTools(response,names){
  if(!response.ok||!names.size)return response;
  const input=argumentsText=>{
    const value=JSON.parse(argumentsText);
    if(typeof value.input!=='string')throw Error('上游工具调用没有返回文本 input');
    return value.input;
  };
  const item=value=>{
    if(value?.type!=='function_call'||!names.has(value.name))return value;
    const {arguments:args,...rest}=value;
    return {...rest,type:'custom_tool_call',input:args?input(args):''};
  };
  const result=value=>Array.isArray(value?.output)?{...value,output:value.output.map(item)}:value;
  const headers=new Headers(response.headers);headers.delete('content-length');headers.delete('content-encoding');
  if(!headers.get('content-type')?.includes('text/event-stream')){
    return new Response(JSON.stringify(result(await response.json())),{status:response.status,headers});
  }
  const calls=new Map();
  const events=value=>{
    if(value.type==='response.output_item.added'&&value.item?.type==='function_call'&&names.has(value.item.name)){
      calls.set(value.item.id,{args:'',emitted:false});
      return [{...value,item:item(value.item)}];
    }
    const call=calls.get(value.item_id||value.item?.id);
    if(call&&value.type==='response.function_call_arguments.delta'){call.args+=value.delta;return [];}
    const emit=(args)=>{
      if(call.emitted)return [];
      call.emitted=true;const text=input(args||call.args);
      const base={item_id:value.item_id||value.item.id,output_index:value.output_index};
      return [{...base,type:'response.custom_tool_call_input.delta',delta:text},{...base,type:'response.custom_tool_call_input.done',input:text}];
    };
    if(call&&value.type==='response.function_call_arguments.done')return emit(value.arguments);
    if(call&&value.type==='response.output_item.done')return [...emit(value.item.arguments),{...value,item:item(value.item)}];
    if(value.response)return [{...value,response:result(value.response)}];
    return [value];
  };
  let pending='';const decoder=new TextDecoder(),encoder=new TextEncoder();
  const frame=(text,controller)=>{
    const data=text.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');
    let value;try{value=JSON.parse(data);}catch{controller.enqueue(encoder.encode(text+'\n\n'));return;}
    for(const event of events(value))controller.enqueue(encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
  };
  const drain=controller=>{let boundary;while((boundary=/\r?\n\r?\n/.exec(pending))){const text=pending.slice(0,boundary.index);pending=pending.slice(boundary.index+boundary[0].length);frame(text,controller);}};
  const stream=response.body.pipeThrough(new TransformStream({
    transform(chunk,controller){pending+=decoder.decode(chunk,{stream:true});drain(controller);},
    flush(controller){pending+=decoder.decode();drain(controller);if(pending)frame(pending,controller);},
  }));
  return new Response(stream,{status:response.status,headers});
}
