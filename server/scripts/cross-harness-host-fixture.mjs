import {appendFileSync} from 'node:fs';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {createCrossHarnessMcpServer} from './cross-harness-mcp.mjs';
const server=createCrossHarnessMcpServer({env:{},api:async(method,pathname)=>{
  const url=new URL(pathname,'http://fixture.local');
  appendFileSync(process.env.CMC_PARENT_PROBE_FILE,JSON.stringify({method,pathname,parentId:url.searchParams.get('parentId')})+'\n');
  return {tasks:[]};
}});
await server.connect(new StdioServerTransport());
