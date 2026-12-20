import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import {issueFilePreviewGrant,registerPreviewProxy,clearAllFilePreviewGrants} from '../src/services/previewProxy.ts';

const previousHome=process.env.CODEX_MOBILE_CONTROL_HOME;
const root=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-preview-cors-'));
process.env.CODEX_MOBILE_CONTROL_HOME=path.join(root,'data');
after(async()=>{
  clearAllFilePreviewGrants();
  if(previousHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previousHome;
  await fs.rm(root,{recursive:true,force:true});
});

async function fixture(){
  const projectDir=path.join(root,'project');
  await fs.mkdir(path.join(projectDir,'scripts'),{recursive:true});
  await fs.writeFile(path.join(projectDir,'index.html'),'<!doctype html><html><body><script type="module" src="scripts/main.js"></script></body></html>');
  await fs.writeFile(path.join(projectDir,'scripts','main.js'),'export const ok = true;');
  await fs.writeFile(path.join(projectDir,'secret.ts'),'export const secret = 1;');
  return {projectDir,config:{host:'127.0.0.1',port:0,token:'fixture-token',projectRoots:[projectDir],https:{enabled:false}}};
}

test('a sandboxed preview may load its own modules while unrelated origins and expired tickets get no CORS grant',async()=>{
  const {config}=await fixture();
  const projectDir=config.projectRoots[0];
  const app=Fastify({logger:false});
  registerPreviewProxy(app,config);
  try{
    const projectId=(await (await import('../src/services/projects.ts')).listProjects(config))[0].id;
    const {url}=await issueFilePreviewGrant(config,{projectId,path:'index.html'});

    const html=await app.inject({method:'GET',url,headers:{origin:'null'}});
    assert.equal(html.statusCode,200);
    assert.equal(html.headers['access-control-allow-origin'],'null');
    assert.equal(html.headers.vary,'Origin');
    assert.equal(html.headers['x-content-type-options'],'nosniff');
    assert.equal(html.headers['referrer-policy'],'no-referrer');
    assert.match(html.headers['content-security-policy']??'',/^sandbox\b/);
    assert.doesNotMatch(html.headers['content-security-policy']??'',/allow-same-origin|allow-top-navigation/);

    const moduleUrl=url.replace(/index\.html$/, 'scripts/main.js');
    const module=await app.inject({method:'GET',url:moduleUrl,headers:{origin:'null'}});
    assert.equal(module.statusCode,200);
    assert.equal(module.headers['access-control-allow-origin'],'null');
    assert.equal(module.headers.vary,'Origin');
    assert.equal(module.body,'export const ok = true;');

    for(const headers of [{origin:'https://other.example'},{}]){
      const denied=await app.inject({method:'GET',url:moduleUrl,headers});
      assert.equal(denied.statusCode,200);
      assert.equal(denied.headers['access-control-allow-origin'],undefined);
      assert.equal(denied.headers['access-control-allow-credentials'],undefined);
    }

    const sibling=await app.inject({method:'GET',url:url.replace(/index\.html$/,'secret.ts'),headers:{origin:'null'}});
    assert.equal(sibling.statusCode,403);
    assert.equal(sibling.headers['access-control-allow-origin'],undefined);

    const expired=await issueFilePreviewGrant(config,{projectId,path:'scripts/main.js',ttlMs:-1});
    const gone=await app.inject({method:'GET',url:expired.url,headers:{origin:'null'}});
    assert.equal(gone.statusCode,410);
    assert.equal(gone.headers['access-control-allow-origin'],undefined);

    const unknown=await app.inject({method:'GET',url:'/preview/file/00000000-0000-0000-0000-000000000000/scripts/main.js',headers:{origin:'null'}});
    assert.equal(unknown.statusCode,410);
    assert.equal(unknown.headers['access-control-allow-origin'],undefined);

    const api=await app.inject({method:'POST',url:'/api/preview/file',headers:{origin:'null'},payload:{projectId,path:'scripts/main.js'}});
    assert.equal(api.statusCode,200);
    assert.equal(api.headers['access-control-allow-origin'],undefined);
  }finally{await app.close();}
});

test('site preview grants cannot target the gateway or a management listener, and a redirect cannot escape the grant origin to one',async()=>{
  const gatewayPort=49901,consolePort=25818;
  const previousConsole=process.env.LOCAL_CONSOLE_UI_PORT;
  process.env.LOCAL_CONSOLE_UI_PORT=String(consolePort);
  const app=Fastify({logger:false});
  registerPreviewProxy(app,{host:'127.0.0.1',port:gatewayPort,token:'fixture-token',projectRoots:[],https:{enabled:false}});
  const upstream=http.createServer((request,response)=>{
    if(request.url==='/to-gateway'){
      response.writeHead(302,{location:`http://127.0.0.1:${gatewayPort}/api/devices`});
      response.end();
      return;
    }
    response.writeHead(200,{'content-type':'text/html; charset=utf-8'});
    response.end('<!doctype html><html><body>dev preview</body></html>');
  });
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
  try{
    for(const target of [
      `http://127.0.0.1:${gatewayPort}/`,
      `http://localhost:${gatewayPort}/api/devices`,
      `http://[::1]:${gatewayPort}/`,
      `http://127.0.0.1:${consolePort}/`,
    ]){
      const blocked=await app.inject({method:'POST',url:'/api/preview',payload:{url:target}});
      assert.equal(blocked.statusCode,403,target);
    }

    const issued=await app.inject({method:'POST',url:'/api/preview',payload:{url:`http://127.0.0.1:${upstream.address().port}/`}});
    assert.equal(issued.statusCode,200);
    const base=issued.json().url.replace(/\/+$/,'');
    // A legitimate dev-server page still renders through its grant.
    const page=await app.inject({method:'GET',url:base+'/'});
    assert.equal(page.statusCode,200);
    assert.match(page.body,/dev preview/);

    // The grant origin pins redirects: a 302 aimed at the gateway is refused
    // before anything is fetched from it.
    const redirected=await app.inject({method:'GET',url:base+'/to-gateway'});
    assert.equal(redirected.statusCode,403);
  }finally{
    if(previousConsole===undefined)delete process.env.LOCAL_CONSOLE_UI_PORT;else process.env.LOCAL_CONSOLE_UI_PORT=previousConsole;
    await app.close();
    await new Promise(resolve=>upstream.close(resolve));
  }
});

test('site previews answer Origin null for modules, XML documents and preflight only after their grant passes',async()=>{
  const upstream=http.createServer((request,response)=>{
    const url=request.url??'/';
    if(url.startsWith('/main.js')){response.writeHead(200,{'content-type':'text/javascript'});response.end('export const ok = true;');return;}
    if(url.startsWith('/feed.xml')){response.writeHead(200,{'content-type':'text/xml'});response.end('<feed/>');return;}
    response.writeHead(200,{'content-type':'text/html; charset=utf-8'});response.end('<!doctype html><html><head></head><body><script type="module" src="/main.js"></script></body></html>');
  });
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
  const port=upstream.address().port,origin=`http://127.0.0.1:${port}`;
  const app=Fastify({logger:false});
  registerPreviewProxy(app,{host:'127.0.0.1',port:0,token:'fixture-token',projectRoots:[path.join(root,'project')],https:{enabled:false}});
  try{
    const issued=await app.inject({method:'POST',url:'/api/preview',headers:{origin:'null'},payload:{url:`${origin}/`}});
    assert.equal(issued.statusCode,200);
    assert.equal(issued.headers['access-control-allow-origin'],undefined);
    const base=issued.json().url.replace(/\/+$/,'');

    const document=await app.inject({method:'GET',url:base+'/',headers:{origin:'null'}});
    assert.equal(document.statusCode,200);
    assert.equal(document.headers['access-control-allow-origin'],'null');
    assert.equal(document.headers.vary,'Origin');
    assert.equal(document.headers['referrer-policy'],'no-referrer');
    assert.match(document.headers['content-security-policy']??'',/^sandbox\b/);

    const module=await app.inject({method:'GET',url:base+'/main.js',headers:{origin:'null'}});
    assert.equal(module.statusCode,200);
    assert.equal(module.headers['access-control-allow-origin'],'null');
    assert.equal(module.body,'export const ok = true;');

    const xml=await app.inject({method:'GET',url:base+'/feed.xml',headers:{origin:'null'}});
    assert.equal(xml.statusCode,200);
    assert.equal(xml.headers['access-control-allow-origin'],'null');
    assert.match(xml.headers['content-security-policy']??'',/^sandbox\b/);

    const preflight=await app.inject({method:'OPTIONS',url:base+'/main.js',headers:{origin:'null','access-control-request-method':'POST','access-control-request-headers':'content-type'}});
    assert.equal(preflight.statusCode,204);
    assert.equal(preflight.headers['access-control-allow-origin'],'null');
    assert.equal(preflight.headers.vary,'Origin');
    assert.equal(preflight.headers['access-control-allow-methods'],'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
    assert.equal(preflight.headers['access-control-allow-headers'],'Content-Type, Authorization, Accept');
    assert.equal(preflight.headers['access-control-allow-credentials'],undefined);

    const foreign=await app.inject({method:'GET',url:base+'/main.js',headers:{origin:'https://other.example'}});
    assert.equal(foreign.headers['access-control-allow-origin'],undefined);
    const foreignPreflight=await app.inject({method:'OPTIONS',url:base+'/main.js',headers:{origin:'https://other.example','access-control-request-method':'POST'}});
    assert.equal(foreignPreflight.headers['access-control-allow-origin'],undefined);

    const noGrant=await app.inject({method:'GET',url:'/preview/site/00000000-0000-0000-0000-000000000000/main.js',headers:{origin:'null'}});
    assert.equal(noGrant.statusCode,410);
    assert.equal(noGrant.headers['access-control-allow-origin'],undefined);
    const noGrantPreflight=await app.inject({method:'OPTIONS',url:'/preview/site/00000000-0000-0000-0000-000000000000/main.js',headers:{origin:'null','access-control-request-method':'GET'}});
    assert.equal(noGrantPreflight.statusCode,410);
    assert.equal(noGrantPreflight.headers['access-control-allow-origin'],undefined);
  }finally{await app.close();await new Promise(resolve=>upstream.close(resolve));}
});
