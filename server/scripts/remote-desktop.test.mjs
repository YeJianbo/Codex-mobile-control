import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import WebSocket,{WebSocketServer} from 'ws';
import {DesktopControl,isLocalDesktopSocket} from '../dist/services/desktopControl.js';
import {permittedPublicRequest} from './public-routes.mjs';

test('remote desktop is restricted to direct LAN connections',()=>{
  const request=(address,headers={},encrypted=true)=>({socket:{remoteAddress:address,encrypted},headers});
  for(const address of ['127.0.0.1','::1','::ffff:192.168.1.12','10.3.4.5','fd00::1'])assert.equal(isLocalDesktopSocket(request(address)),true,address);
  for(const address of ['1.1.1.1','100.64.0.1','2001:4860:4860::8888'])assert.equal(isLocalDesktopSocket(request(address)),false,address);
  assert.equal(isLocalDesktopSocket(request('127.0.0.1',{'x-public-proxy-secret':'present'})),false);
  assert.equal(isLocalDesktopSocket(request('127.0.0.1',{'x-forwarded-for':'192.168.1.5'})),false);
  assert.equal(isLocalDesktopSocket(request('192.168.1.12',{},false)),false);
  assert.equal(isLocalDesktopSocket(request('127.0.0.1',{},false)),true);
  assert.equal(permittedPublicRequest('POST','/api/desktop/session'),false);
  assert.equal(permittedPublicRequest('POST','/api/desktop/session/administrator'),false);
  assert.equal(permittedPublicRequest('GET','/ws/desktop'),false);
});

test('VNC server binds loopback and forwards a real RFB handshake through WebSocket',{skip:process.platform!=='win32',timeout:15000},async()=>{
  const desktop=new DesktopControl();const wss=new WebSocketServer({host:'127.0.0.1',port:0});
  await once(wss,'listening');
  try{
    const session=await desktop.create('owner','127.0.0.1');
    const deviceProof={certificate:'pairing certificate',time:'1',nonce:'bridge-test-nonce',signature:'handshake signature',target:'/ws/desktop?session='+session.id};
    const live=desktop.sessions.get(session.id);
    const forward=[];
    const end=live.child.stdin.end.bind(live.child.stdin);
    live.child.stdin.end=value=>{forward.push(JSON.parse(value));return end(value);};
    desktop.attach(session.id,'another phone','127.0.0.1',{close(){}},()=>true,deviceProof);
    assert.deepEqual(forward,[]);
    wss.on('connection',ws=>desktop.attach(session.id,'owner','127.0.0.1',ws,()=>true,deviceProof));
    const client=new WebSocket(`ws://127.0.0.1:${wss.address().port}`);
    const [message,binary]=await once(client,'message');
    assert.equal(binary,true);assert.match(message.toString(),/^RFB 003\./);
    assert.deepEqual(forward,[{proofId:0,method:"GET",...deviceProof}]);
    client.close();await once(client,'close');
  }finally{desktop.close();for(const client of wss.clients)client.terminate();await new Promise(resolve=>wss.close(resolve));}
});

for(const mode of ['missing-pong','shutdown'])test(`desktop ${mode} releases the bridge and session`,{skip:process.platform!=='win32',timeout:15000},async()=>{
  const desktop=new DesktopControl(150);const wss=new WebSocketServer({host:'127.0.0.1',port:0});
  await once(wss,'listening');
  try{
    const session=await desktop.create('owner','127.0.0.1');
    let serverClosed;
    wss.on('connection',ws=>{serverClosed=once(ws,'close');desktop.attach(session.id,'owner','127.0.0.1',ws,()=>true);});
    const client=new WebSocket(`ws://127.0.0.1:${wss.address().port}`,{autoPong:false});
    await once(client,'message');
    const closed=once(client,'close');
    if(mode==='shutdown')desktop.close();
    await closed;await serverClosed;
    assert.equal(desktop.sessions.size,0);
    assert.equal(wss.clients.size,0);
  }finally{desktop.close();for(const client of wss.clients)client.terminate();await new Promise(resolve=>wss.close(resolve));}
});

test('desktop downlink pauses the TCP source at the high water mark and resumes below the low one',{timeout:20000},async()=>{
  const net=await import('node:net');
  const {EventEmitter}=await import('node:events');
  const payload=Buffer.alloc(4*1024*1024);for(let i=0;i<payload.length;i++)payload[i]=i&255;
  let written=0;
  const server=net.createServer(socket=>{
    socket.on('error',()=>{});
    const pump=()=>{
      while(written<payload.length){
        const chunk=payload.subarray(written,Math.min(written+64*1024,payload.length));
        written+=chunk.length;
        if(!socket.write(chunk)){socket.once('drain',pump);return;}
      }
      socket.end();
    };
    pump();
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const desktop=new DesktopControl(60000);
  const session={id:'s',password:'',port:server.address().port,owner:'o',peer:'127.0.0.1',child:{kill(){}},used:false,createdAt:Date.now(),timer:setTimeout(()=>{},1000)};
  desktop.sessions.set('s',session);
  class FakeSocket extends EventEmitter{
    readyState=1;bufferedAmount=0;maxBuffered=0;sent=[];pauses=0;resumes=0;
    send(data,options,callback){
      const done=typeof options==='function'?options:callback;
      this.sent.push(Buffer.from(data));this.bufferedAmount+=data.length;
      this.maxBuffered=Math.max(this.maxBuffered,this.bufferedAmount);
      // Slow completions make the WebSocket queue grow past the high mark.
      setTimeout(()=>{this.bufferedAmount-=data.length;done?.();},100);
    }
    pause(){this.pauses++;}
    resume(){this.resumes++;}
    ping(){}
    terminate(){this.readyState=3;this.emit('close');}
    close(){this.terminate();}
  }
  const ws=new FakeSocket();
  try{
    desktop.attach('s','o','127.0.0.1',ws,()=>true);
    const total=()=>ws.sent.reduce((n,b)=>n+b.length,0);
    const deadline=Date.now()+15000;
    while(total()<payload.length&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(total(),payload.length,'every byte reached the WebSocket, none dropped');
    assert.ok(Buffer.concat(ws.sent).equals(payload),'the byte stream kept its order');
    // The TCP source is paused at the high mark (256KB, see desktopControl.ts):
    // without it the whole 4 MB would have piled up in the WebSocket queue
    // (maxBuffered is measured in send()).
    assert.ok(ws.maxBuffered>=256*1024,'the queue reached the high water mark');
    assert.ok(ws.maxBuffered<256*1024+256*1024,`the source stopped at the high water mark (max buffered ${ws.maxBuffered})`);
    // And resumed: all delayed send completions drain, which only happens if the
    // source keeps being read after the queue falls below the low mark.
    while(ws.bufferedAmount>0&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(ws.bufferedAmount,0,'the WebSocket queue drained after the pause');
  }finally{
    desktop.close();
    server.closeAllConnections?.();
    await new Promise(resolve=>server.close(resolve));
  }
});
