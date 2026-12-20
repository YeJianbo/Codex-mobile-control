import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {rustGatewayBinaryPath} from '../src/transport/rustGateway.ts';
import {permittedPublicRequest,isPublicAndroidDownload} from './public-routes.mjs';
import {publishAndroidRelease} from './publish-android.mjs';
import {readSignerCertificates,assertReleaseCertificates} from './android-signature.mjs';

const metadata={applicationId:'com.localcodex.control',elements:[{versionName:'0.6.468',versionCode:440}]};
const releaseSignature={certificateDn:'CN=CMC Test Release, O=Test',certificateSha256:'a'.repeat(64)};

test('publishing keeps the served APK and update metadata together',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-app-update-'));
  const host='127.0.0.1';
  const worker=createServer((req,res)=>{
    if(req.url==='/health')return res.end('{"ok":true}');
    res.writeHead(404).end();
  });
  let child;
  try{
    const bytes=Buffer.from('fixture APK'),apk=path.join(dir,'release.apk'),metadataPath=path.join(dir,'output-metadata.json'),target=path.join(dir,'downloads');
    await fs.writeFile(apk,bytes);await fs.writeFile(metadataPath,JSON.stringify(metadata));
    await publishAndroidRelease({apk,metadataPath,targets:[target],verify:()=>releaseSignature});
    worker.listen(0,host);await once(worker,'listening');
    const reservation=createServer().listen(0,host);await once(reservation,'listening');
    const port=reservation.address().port;await new Promise(resolve=>reservation.close(resolve));
    child=spawn(rustGatewayBinaryPath(),[],{windowsHide:true,stdio:['pipe','pipe','inherit']});
    const ready=once(child.stdout,'data',{signal:AbortSignal.timeout(10000)});
    child.stdin.write(JSON.stringify({host,port,upstreamPort:worker.address().port,secret:randomBytes(32).toString('hex'),serverRoot:dir,downloadsDir:target})+'\n');
    assert.equal(String((await ready)[0]).trim(),'READY');
    const read=()=>fetch(`http://${host}:${port}/downloads/android.json`,{signal:AbortSignal.timeout(5000)});
    const first=await read();assert.equal(first.status,200);
    const release=await first.json();
    assert.equal(release.versionCode,440);assert.equal(release.sha256,createHash('sha256').update(bytes).digest('hex'));
    assert.deepEqual(await fs.readFile(path.join(target,'android.apk')),bytes);
    await fs.writeFile(path.join(target,'android.apk'),'incomplete');
    const partial=await read();assert.equal(partial.status,503);assert.match((await partial.json()).error,/正在发布/);
  }finally{
    child?.stdin.end();worker.closeAllConnections();worker.close();
    await fs.rm(dir,{recursive:true,force:true});
  }
});

test('publishing never writes an APK the signature gate rejects',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-app-update-'));
  const host='127.0.0.1';
  const worker=createServer((req,res)=>{
    if(req.url==='/health')return res.end('{"ok":true}');
    res.writeHead(404).end();
  });
  let child;
  try{
    const apk=path.join(dir,'release.apk'),metadataPath=path.join(dir,'output-metadata.json'),target=path.join(dir,'downloads');
    await fs.writeFile(apk,'fixture APK');await fs.writeFile(metadataPath,JSON.stringify(metadata));
    await assert.rejects(publishAndroidRelease({apk,metadataPath,targets:[target],verify:()=>{throw new Error('APK 使用 Android Debug 证书');}}),/Android Debug/);
    assert.equal(await fs.stat(target).then(()=>true,()=>false),false);
  }finally{await fs.rm(dir,{recursive:true,force:true});}
});

test('apksigner output separates the certificate identity from the digest',()=>{
  const certificates=readSignerCertificates([
    'Signer #1 certificate DN: C=US, O=Android, CN=Android Debug',
    'Signer #1 certificate SHA-256 digest: e07866c9ac46cef89eca2b29d190bfe1185ae745cef40d4e120533b8897c4841',
    'Signer #2 certificate DN: CN=CMC Fixture Release, O=Test',
    'Signer #2 certificate SHA-256 digest: 9d5834b040409070da805de21a8bf7cca39082261fee22464bd20caccc0f4a4d',
  ].join('\r\n'));
  assert.deepEqual(certificates,[
    {dn:'C=US, O=Android, CN=Android Debug',sha256:'e07866c9ac46cef89eca2b29d190bfe1185ae745cef40d4e120533b8897c4841'},
    {dn:'CN=CMC Fixture Release, O=Test',sha256:'9d5834b040409070da805de21a8bf7cca39082261fee22464bd20caccc0f4a4d'},
  ]);
});

test('the release gate rejects missing, incomplete and debug certificates',()=>{
  assert.throws(()=>assertReleaseCertificates([]),/没有可用的签名证书/);
  assert.throws(()=>assertReleaseCertificates([{sha256:'a'.repeat(64)}]),/签名证书信息不完整/);
  assert.throws(()=>assertReleaseCertificates([{dn:'C=US, O=Android, CN=Android Debug'}]),/Android Debug/);
  const release=[{dn:'CN=CMC Fixture Release, O=Test',sha256:'b'.repeat(64)}];
  assert.deepEqual(assertReleaseCertificates(release),release);
});

test('update metadata follows the existing public APK channel without opening other downloads',()=>{
  for(const method of ['GET','HEAD']){
    assert(isPublicAndroidDownload(method,'/downloads/android.json'));assert(permittedPublicRequest(method,'/downloads/android.json'));
  }
  assert.equal(permittedPublicRequest('POST','/downloads/android.json'),false);
  assert.equal(permittedPublicRequest('GET','/downloads/other.json'),false);
});
