import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import {rawFileResponseHeaders} from '../src/services/rawFileHeaders.ts';
import {registerWorkspaceRoutes} from '../src/routes/workspace.ts';

const contentTypeFor=(fileName)=>{
  const lower=fileName.toLowerCase();
  if(lower.endsWith('.html'))return 'text/html; charset=utf-8';
  if(lower.endsWith('.png'))return 'image/png';
  if(lower.endsWith('.svg'))return 'image/svg+xml';
  if(lower.endsWith('.pdf'))return 'application/pdf';
  return 'text/plain; charset=utf-8';
};

test('active documents get a scriptless sandbox while images, PDFs and text only get nosniff',()=>{
  for(const type of ['text/html; charset=utf-8','application/xhtml+xml','image/svg+xml','application/xml','text/xml','IMAGE/SVG+XML']){
    const headers=rawFileResponseHeaders(type);
    assert.equal(headers['X-Content-Type-Options'],'nosniff',type);
    assert.equal(headers['Content-Security-Policy'],'sandbox',type);
  }
  for(const type of ['image/png','image/jpeg','application/pdf','text/plain; charset=utf-8','application/json; charset=utf-8','application/octet-stream']){
    const headers=rawFileResponseHeaders(type);
    assert.equal(headers['X-Content-Type-Options'],'nosniff',type);
    assert.equal(headers['Content-Security-Policy'],undefined,type);
  }
});

test('the raw project file route sandboxes HTML/SVG but still returns images and text intact',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-raw-headers-'));
  const projectId=crypto.createHash('sha256').update(path.resolve(root).toLowerCase()).digest('hex').slice(0,16);
  const html='<!doctype html><script>document.title="ran"</script><p>hello</p>';
  const svg='<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect width="4" height="4"/></svg>';
  const png=Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,0]);
  const text='plain notes';
  await fs.writeFile(path.join(root,'index.html'),html);
  await fs.writeFile(path.join(root,'logo.svg'),svg);
  await fs.writeFile(path.join(root,'pixel.png'),png);
  await fs.writeFile(path.join(root,'notes.txt'),text);
  const app=Fastify();
  registerWorkspaceRoutes(app,{config:{host:'127.0.0.1',port:0,token:'test',projectRoots:[root]},localTerminal:{},store:{},contentTypeFor});
  const get=file=>app.inject({method:'GET',url:`/raw/projects/${projectId}/file?path=${encodeURIComponent(file)}`});
  try{
    const htmlResponse=await get('index.html');
    assert.equal(htmlResponse.statusCode,200);
    assert.equal(htmlResponse.headers['content-type'],'text/html; charset=utf-8');
    assert.equal(htmlResponse.headers['x-content-type-options'],'nosniff');
    assert.equal(htmlResponse.headers['content-security-policy'],'sandbox');
    assert.equal(htmlResponse.body,html);

    const svgResponse=await get('logo.svg');
    assert.equal(svgResponse.statusCode,200);
    assert.equal(svgResponse.headers['content-type'],'image/svg+xml');
    assert.equal(svgResponse.headers['x-content-type-options'],'nosniff');
    assert.equal(svgResponse.headers['content-security-policy'],'sandbox');
    assert.equal(svgResponse.body,svg);

    const pngResponse=await get('pixel.png');
    assert.equal(pngResponse.statusCode,200);
    assert.equal(pngResponse.headers['content-type'],'image/png');
    assert.equal(pngResponse.headers['x-content-type-options'],'nosniff');
    assert.equal(pngResponse.headers['content-security-policy'],undefined);
    assert.deepEqual(pngResponse.rawPayload,png);

    const textResponse=await get('notes.txt');
    assert.equal(textResponse.statusCode,200);
    assert.equal(textResponse.headers['content-type'],'text/plain; charset=utf-8');
    assert.equal(textResponse.headers['x-content-type-options'],'nosniff');
    assert.equal(textResponse.headers['content-security-policy'],undefined);
    assert.equal(textResponse.body,text);
  }finally{await app.close();await fs.rm(root,{recursive:true,force:true});}
});
