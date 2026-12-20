// A real AgentHost in its own process, for the split-process fixture.
//
// It speaks the production protocol over a loopback socket: on `handle` it emits
// the same trusted `thread-created` message the real host emits, and it holds no
// mailbox of its own. That is the point of running it out of process: a binding
// can only appear in the gateway because the gateway processed that message.
import fs from 'node:fs';
import {AgentHostServer} from '../src/services/agentHostProtocol.js';

const scope = process.env.WFP_SCOPE;
const report = process.env.WFP_REPORT;
if (!scope || !report) throw Error('the fixture host needs WFP_SCOPE and WFP_REPORT');

const written = new Set();
const server = new AgentHostServer(
  'wfp-token',
  JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version,
  async (method, params) => {
    if (method !== 'handle') return {};
    const command = params[0] ?? {};
    const threadId = `zcode-host-${String(command.requestId ?? '').slice(-8)}`;
    // Record what actually crossed the process boundary. `binder: 'none'` is the
    // honest state of this process: it has no mailbox and no gateway wiring.
    fs.writeFileSync(report, JSON.stringify({
      method,
      requestId: command.requestId ?? null,
      threadId,
      model: command.model ?? null,
      workflowPeer: command.workflowPeer ?? null,
      binder: 'none',
      written: [...written],
    }));
    written.add(threadId);
    // The trusted event. The gateway binds from this and from nothing else.
    server.threadCreated(command.requestId, threadId);
    return {requestId: command.requestId, threadId, state: 'accepted'};
  },
  () => [],
  () => {},
);
await server.listen(scope);
process.stdout.write('host-ready\n');
