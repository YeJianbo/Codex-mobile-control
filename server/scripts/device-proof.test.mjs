import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createSign} from 'node:crypto';
import selfsigned from 'selfsigned';
import {verifyDeviceProof} from '../dist/services/deviceProof.js';
import {createRustGateway,rustGatewayBinaryPath} from '../dist/transport/rustGateway.js';

const host='127.0.0.1';

async function startGateway(t){
  const gateway=createRustGateway({binaryPath:rustGatewayBinaryPath()});
  const worker=gateway.serverFactory((req,res)=>{
    if(req.url==='/health')return res.end('{"ok":true}');
    res.writeHead(404).end();
  },{});
  await new Promise(resolve=>worker.listen(0,host,resolve));
  t.after(async()=>{
    await gateway.close();
    worker.closeAllConnections();
    await new Promise(resolve=>worker.close(resolve));
  });
  const reservation=createServer();
  await new Promise(resolve=>reservation.listen(0,host,resolve));
  const port=reservation.address().port;
  await new Promise(resolve=>reservation.close(resolve));
  await gateway.start({host,port,upstreamPort:worker.address().port,publicProxySecret:'device-proof-secret-'+'p'.repeat(24)});
  return gateway;
}

async function certificate(){
  const issued=await selfsigned.generate([{name:'commonName',value:'test phone'}],{keySize:2048});
  return {privateKey:issued.private,certificate:Buffer.from(issued.cert).toString('base64')};
}

function sign(privateKey,method,target,time,nonce){
  const signer=createSign('sha256');signer.update(`${method}\n${target}\n${time}\n${nonce}`);signer.end();
  return {'x-device-time':String(time),'x-device-nonce':nonce,'x-device-signature':signer.sign(privateKey).toString('base64')};
}

test('device proof binds method, URL, time and nonce to a registered certificate',async t=>{
  const gateway=await startGateway(t);
  const {privateKey,certificate:cert}=await certificate();
  const time=Date.now();
  const path='/api/projects/p/file?path=src%2Fmain.kt';
  const headers=sign(privateKey,'GET',path,time,'fresh-device-nonce-1234');
  assert.equal(await verifyDeviceProof(gateway,cert,'GET',path,headers),true);
  assert.equal(await verifyDeviceProof(gateway,cert,'GET',path,headers),false,'replayed nonce');
  assert.equal(await verifyDeviceProof(gateway,cert,'PUT',path,sign(privateKey,'GET',path,time,'fresh-device-nonce-5678')),false,'method changed');
  assert.equal(await verifyDeviceProof(gateway,cert,'GET','/api/projects/p/file?path=outside',sign(privateKey,'GET',path,time,'fresh-device-nonce-9012')),false,'path changed');
  assert.equal(await verifyDeviceProof(gateway,cert,'GET',path,sign(privateKey,'GET',path,time-180000,'fresh-device-nonce-3456')),false,'expired proof');
});

test('concurrent proofs with one nonce succeed once, tampering leaves the nonce unused',async t=>{
  const gateway=await startGateway(t);
  const {privateKey,certificate:cert}=await certificate();
  const path='/api/projects/p/file?path=src%2Fmain.kt';
  const concurrent=sign(privateKey,'GET',path,Date.now(),'concurrent-nonce-0001');
  const results=await Promise.all(Array.from({length:8},()=>verifyDeviceProof(gateway,cert,'GET',path,concurrent)));
  assert.equal(results.filter(Boolean).length,1,'exactly one concurrent proof with the same nonce succeeds');
  const original=sign(privateKey,'GET',path,Date.now(),'tampered-nonce-0001');
  assert.equal(await verifyDeviceProof(gateway,cert,'GET','/api/projects/p/file?path=outside',original),false,'tampered target reuses original nonce');
  assert.equal(await verifyDeviceProof(gateway,cert,'GET',path,original),true,'original request still succeeds with the same nonce');
});

test('device proof fails once the gateway entry is closed',async t=>{
  const gateway=await startGateway(t);
  const {privateKey,certificate:cert}=await certificate();
  const path='/api/projects/p/file?path=src%2Fmain.kt';
  assert.equal(await verifyDeviceProof(gateway,cert,'GET',path,sign(privateKey,'GET',path,Date.now(),'before-close-nonce-1')),true,'entry verifies a fresh proof before close');
  await gateway.close();
  assert.equal(await verifyDeviceProof(gateway,cert,'GET',path,sign(privateKey,'GET',path,Date.now(),'after-close-nonce-01')),false,'closed gateway cannot verify');
});
