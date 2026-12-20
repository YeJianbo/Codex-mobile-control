import {spawnSync} from 'node:child_process';
import {SUPPORTED_PROTOCOL_VERSIONS} from '@modelcontextprotocol/sdk/types.js';

// Only probe discovery. Dynamic calls always run in the SDK with the caller's binding.
export function stdioCatalog(script,...args){
  const catalog={};
  for(const protocolVersion of SUPPORTED_PROTOCOL_VERSIONS){
    const frames=[
      {id:1,method:'initialize',params:{protocolVersion,capabilities:{},clientInfo:{name:'cmc-install',version:'1'}}},
      {method:'notifications/initialized'},
    ];
    if(!catalog['tools/list'])for(const method of ['tools/list','resources/list','resources/templates/list','ping'])
      frames.push({id:frames.length+1,method,params:{}});
    if(!catalog['tools/list'])frames.unshift({id:-1,method:'server/discover',params:{}});
    const probe=spawnSync(process.execPath,[script,...args],{
      input:frames.map(frame=>JSON.stringify({jsonrpc:'2.0',...frame})).join('\n')+'\n',
      encoding:'utf8',windowsHide:true,timeout:10000,
    });
    if(probe.error)throw probe.error;
    if(probe.status!==0)throw Error('MCP 目录读取失败，退出码 '+probe.status);
    const replies=probe.stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line));
    for(const {id,method} of frames){
      if(id===undefined)continue;
      const reply=replies.find(m=>m.id===id);
      if(method==='server/discover'){
        if(reply?.error?.code===-32601)catalog[method]=JSON.stringify(reply.error);
        continue;
      }
      const result=reply?.result;
      if(!result)throw Error('缺少 MCP 目录响应 '+method);
      if(method==='initialize'){
        if(result.protocolVersion===protocolVersion)catalog['initialize/'+protocolVersion]=JSON.stringify(result);
      }else catalog[method]=JSON.stringify(result);
    }
  }
  return catalog;
}
