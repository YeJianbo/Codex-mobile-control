import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {AgentHostServer,AgentHostClient} from '../src/services/agentHostProtocol.ts';
import {HostPeerProofIssuer} from '../src/services/huddleSubagents.ts';
import {PeerProofStore} from '../src/services/peerProofStore.ts';
import {CrossHarnessTasks} from '../src/services/crossHarnessTasks.ts';
import {acquirePiRpc,closeAllPiRpc,setPiPeerExtensionForTest,setPiRpcModuleForTest} from '../src/services/piRpc.ts';
import {EventEmitter} from 'node:events';

// The production split: the agent host process launches Pi/ZCode and mints
// proofs there; the gateway process verifies them at the HTTP peer gate.
// Both sides share only the peer_proofs table in cross-harness.sqlite. This
// fixture runs a real AgentHostServer/Client roundtrip for issuance, a
// second independent store connection as a concurrent scoped host, a
// restart (fresh store, same file), and the Pi launch env binding. No model
// is contacted and no real process is spawned.

const version=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;

test('agent host mints a per-session proof the gateway verifies from the shared proof DB',async()=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'cmc-peer-proof-host-'));
  const previousHome=process.env.CODEX_MOBILE_CONTROL_HOME;
  const previousScope=process.env.CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE;
  process.env.CODEX_MOBILE_CONTROL_HOME=home;
  delete process.env.CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE;
  const dbFile=path.join(home,'cross-harness.sqlite');
  const project=path.join(home,'project');fs.mkdirSync(project,{recursive:true});
  const piSession={sessionId:'pi-11111111-1111-4111-8111-111111111111',agent:'pi',model:'pi::test',name:'Pi ordinary',projectPath:project,running:true,canSteer:false};
  const otherSession={sessionId:'zcode-22222222-2222-4222-8222-222222222222',agent:'zcode',model:'zcode::test',name:'ZCode ordinary',projectPath:project,running:true,canSteer:false};
  // Host-side store: exactly what agentHost.ts wires into agents.peerProofIssuer.
  const hostStore=new HostPeerProofIssuer(dbFile);
  let issueCalls=0;
  const server=new AgentHostServer('host-token',version,async(method,params)=>{
    if(method==='issuePeerProof'){issueCalls++;return hostStore.issue(params[0]);}
    throw Error(`unexpected method ${method}`);
  },()=>[],()=>{});
  let client;
  const gatewayPort={
    submit:async()=>{},receipt:async()=>undefined,requestThread:()=>undefined,events:async()=>[],
    running:()=>false,allowsUnattributedStart:()=>false,interrupt:async()=>{},relate:()=>{},
    liveSessions:()=>[piSession,otherSession],
  };
  const gateway=new CrossHarnessTasks(dbFile,gatewayPort);
  try{
    await server.listen('');
    client=new AgentHostClient(()=>{},()=>{},()=>{});
    await client.connect();

    // New ordinary session: its id is host-determined at launch; the proof is
    // requested over the authenticated host socket and verified gateway-side.
    const proofPi=await client.request('issuePeerProof',[piSession.sessionId]);
    assert.equal(typeof proofPi,'string');assert.ok(proofPi.length>=32);
    assert.equal(issueCalls,1);
    assert.equal(await gateway.verifyPeerProof(piSession.sessionId,proofPi),true);
    assert.equal(await gateway.peerProofRequired(piSession.sessionId),true);
    await gateway.assertPeerProof(piSession.sessionId,proofPi);
    // Possession of pi's proof authenticates nobody else.
    assert.equal(await gateway.verifyPeerProof(otherSession.sessionId,proofPi),false);
    await assert.rejects(()=>gateway.assertPeerProof(otherSession.sessionId,proofPi),/会话证明/);
    await assert.rejects(()=>gateway.assertPeerProof(otherSession.sessionId,undefined),/会话证明/);

    // An unauthenticated socket gets no handler call and no ready.
    const callsBefore=issueCalls;
    await new Promise(resolve=>{
      const socket=net.createConnection({host:'127.0.0.1',port:JSON.parse(fs.readFileSync(path.join(home,'agent-host.json'),'utf8')).port});
      let settled=false;const done=()=>{if(!settled){settled=true;socket.destroy();resolve();}};
      socket.once('connect',()=>socket.write(JSON.stringify({type:'hello',token:'wrong-token'})+'\n'));
      socket.once('close',done);socket.once('error',done);
      setTimeout(done,800);
    });
    assert.equal(issueCalls,callsBefore,'an unauthenticated caller never reaches issuance');

    // A second scoped host (separate connection, same DB) issuing for other
    // sessions concurrently does not disturb the first host's proofs.
    const scopedStore=new PeerProofStore(dbFile);
    try{
      const [proofOther,proofThird]=await Promise.all([
        Promise.resolve().then(()=>scopedStore.issue(otherSession.sessionId)),
        Promise.resolve().then(()=>hostStore.issue('pi-33333333-3333-4333-8333-333333333333')),
      ]);
      assert.equal(await gateway.verifyPeerProof(otherSession.sessionId,proofOther),true);
      assert.equal(scopedStore.verify('pi-33333333-3333-4333-8333-333333333333',proofThird),true);
      assert.equal(await gateway.verifyPeerProof(piSession.sessionId,proofPi),true,'concurrent scoped issuance leaves existing proofs valid');
      // Same child issued from another process keeps both active hashes.

      const rotated=scopedStore.issue(piSession.sessionId);
      assert.notEqual(rotated,proofPi);
      assert.equal(await gateway.verifyPeerProof(piSession.sessionId,proofPi),true);
      assert.equal(await gateway.verifyPeerProof(piSession.sessionId,rotated),true);
    }finally{scopedStore.close();}

    // Host restart: a fresh store (cold cache) reissues on next launch; the
    // gateway accepts both the replacement and the still-live peer's proof.
    await hostStore.close();
    const restartedStore=new HostPeerProofIssuer(dbFile);
    try{
      const proofAfterRestart=await restartedStore.issue(piSession.sessionId);
      assert.notEqual(proofAfterRestart,proofPi);
      assert.equal(await gateway.verifyPeerProof(piSession.sessionId,proofAfterRestart),true);
      assert.equal(await gateway.verifyPeerProof(piSession.sessionId,proofPi),true);

      // Launch binding: the proof the issuer returns is what piRpc puts into
      // exactly this session's process env (stub RpcClient, no real Pi).
      const clients=[];
      class RpcClient{
        constructor(config){this.config=config;this.emitter=new EventEmitter();this.process=new EventEmitter();this.stopped=false;clients.push(this);}
        async start(){}
        async stop(){this.stopped=true;}
        async getState(){return {sessionId:'sess-proof',isStreaming:false};}
        onEvent(listener){this.emitter.on('event',listener);return ()=>this.emitter.off('event',listener);}
      }
      const extensionDir=fs.mkdtempSync(path.join(os.tmpdir(),'cmc-peer-proof-ext-'));
      const extensionFile=path.join(extensionDir,'piPeerExtension.js');
      fs.writeFileSync(extensionFile,'export default function(){}\n');
      setPiRpcModuleForTest({module:{RpcClient},root:'stub',cliPath:'stub'});
      setPiPeerExtensionForTest(extensionFile);
      try{
        const bound=await acquirePiRpc({cwd:project,session:'sess-proof',peer:{childId:piSession.sessionId,proof:proofAfterRestart},onEvent:()=>{}});
        assert.equal(clients[0].config.env.CODEX_MOBILE_CONTROL_PEER_CHILD_ID,piSession.sessionId);
        assert.equal(clients[0].config.env.CODEX_MOBILE_CONTROL_PEER_PROOF,proofAfterRestart,'the launched Pi process carries this session\'s proof');
        assert.equal(process.env.CODEX_MOBILE_CONTROL_PEER_PROOF,undefined,'the host/gateway process env never gains the proof');
        const plain=await acquirePiRpc({cwd:project,session:'sess-plain',onEvent:()=>{}});
        assert.equal(clients[1].config.env.CODEX_MOBILE_CONTROL_PEER_PROOF,undefined,'an unbound session gets no proof env');
        await bound.close();await plain.close();
      }finally{
        await closeAllPiRpc();
        setPiRpcModuleForTest(undefined);
        setPiPeerExtensionForTest(undefined);
        fs.rmSync(extensionDir,{recursive:true,force:true});
      }
    }finally{await restartedStore.close();}
  }finally{
    client?.close();
    server.close();
    await gateway.close();
    await hostStore.close();
    if(previousHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;
    else process.env.CODEX_MOBILE_CONTROL_HOME=previousHome;
    if(previousScope===undefined)delete process.env.CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE;
    else process.env.CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE=previousScope;
    fs.rmSync(home,{recursive:true,force:true});
  }
});

test('proof issuance is wired in the agent host, never through HTTP or the gateway proxy',()=>{
  const agentHost=fs.readFileSync(new URL('../src/agentHost.ts',import.meta.url),'utf8');
  assert.match(agentHost,/new HostPeerProofIssuer\(path\.join\(appHome\(\),'cross-harness\.sqlite'\)\)/,'the host opens the gateway\'s real proof DB');
  assert.match(agentHost,/agents\.peerProofIssuer=childId=>peerProofs\.issue\(childId\)/,'the launching AgentSessions mints proofs host-side');
  const index=fs.readFileSync(new URL('../src/index.ts',import.meta.url),'utf8');
  assert.equal(index.includes('sessions.agents.peerProofIssuer'),false,'the dead gateway-side proxy wiring is gone');
  assert.equal(index.includes('issuePeerProof'),false,'the gateway never mints proofs in the HTTP process wiring');
  assert.equal(/peer\/proof/.test(index),false,'there is no HTTP issuance route');
});
