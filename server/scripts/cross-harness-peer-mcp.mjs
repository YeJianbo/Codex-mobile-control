// Dedicated peer-only MCP entry. The host binds this script as its own stdio
// server so a peer client sees exactly the discovery/history/send tools and
// never the general dispatch surface. It deliberately has no argv branching:
// this process exists only to serve the peer-only server.
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {createCrossHarnessMcpServer} from './cross-harness-mcp.mjs';

const server=createCrossHarnessMcpServer({peerOnly:true});
await server.connect(new StdioServerTransport());
