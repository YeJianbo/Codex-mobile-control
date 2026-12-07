// Deterministic UI gate for the local console management backend.
//
// Loads every route in a real browser and fails on anything a human would call
// broken: a JS error, an unhandled console error, a failed HTTP request, or
// horizontal overflow. Output is one JSON line so callers can branch on it
// without parsing prose.
//
//   node scripts/ui-gate.mjs [--base http://127.0.0.1:25819] [--json]
//
// Exit code 0 means every route passed. Any failure exits 1 and names the route.

import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const here=path.dirname(fileURLToPath(import.meta.url));
const repoRoot=path.resolve(here,'..');
const require=createRequire(path.join(repoRoot,'server','package.json'));
const {chromium}=require('playwright-core');

const ROUTES=[
  ['overview','总览'],
  ['assistant','助理'],
  ['statistics','统计'],
  ['requests','请求记录'],
  ['accounts','账号'],
  ['usage','额度总览'],
  ['quotas','全部额度'],
  ['access','接入'],
  ['channels','QQ / 微信'],
  ['modelAccounts','模型与供应商'],
  ['models','模型目录'],
  ['providers','连接与中转'],
  ['harnesses','运行状态'],
  ['subagents','子代理'],
  ['sessions','会话'],
  ['extensions','扩展'],
  ['diagnostics','维护'],
];

/** Errors that are noise in this app and never indicate a broken page. */
const IGNORED=/favicon|net::ERR_ABORTED| ERR_INTERNET_DISCONNECTED/i;

function arg(name,fallback){
  const index=process.argv.indexOf('--'+name);
  return index>=0&&process.argv[index+1]?process.argv[index+1]:fallback;
}
const base=arg('base','http://127.0.0.1:25819').replace(/\/+$/,'');
const jsonOnly=process.argv.includes('--json');
const waitMs=Number(arg('wait','4500'));

const failures=[];
const results=[];

const browser=await chromium.launch({channel:'chrome',headless:true});
try{
  for(const [hash,label] of ROUTES){
    const page=await browser.newPage({viewport:{width:1440,height:900}});
    const problems={js:[],http:[],console:[]};
    page.on('pageerror',error=>{
      const text=String(error?.message||error);
      if(!IGNORED.test(text))problems.js.push(text.slice(0,200));
    });
    page.on('console',message=>{
      if(message.type()!=='error')return;
      const text=message.text();
      if(IGNORED.test(text))return;
      problems.console.push(text.slice(0,200));
    });
    page.on('response',response=>{
      if(response.status()<400)return;
      const url=response.url();
      if(IGNORED.test(url))return;
      problems.http.push(`${response.status()} ${url.replace(base,'')}`);
    });

    let layout=null;
    try{
      await page.goto(`${base}/#${hash}`,{waitUntil:'domcontentloaded',timeout:45000});
      await page.waitForTimeout(waitMs);
      layout=await page.evaluate(()=>{
        const doc=document.documentElement;
        const main=document.querySelector('#app main');
        const overflow=doc.scrollWidth-doc.clientWidth;
        // A page that renders nothing is broken even without an error.
        const text=(main?.textContent||'').trim().length;
        const height=main?Math.round(main.getBoundingClientRect().height):0;
        // Elements poking past the viewport are the usual cause of horizontal scroll.
        const bleeding=[];
        for(const node of document.querySelectorAll('#app main *')){
          const box=node.getBoundingClientRect();
          const style=getComputedStyle(node);
          if(style.display==='none'||box.width<2)continue;
          if(box.right>doc.clientWidth+2&&bleeding.length<3){
            bleeding.push({cls:(node.className||'').toString().slice(0,40),right:Math.round(box.right)});
          }
        }
        return {overflow,text,height,bleeding};
      });
    }catch(error){
      problems.js.push(`navigation failed: ${String(error?.message||error).slice(0,160)}`);
    }

    const issues=[
      ...problems.js.map(x=>`js: ${x}`),
      ...problems.console.map(x=>`console: ${x}`),
      ...problems.http.map(x=>`http: ${x}`),
    ];
    if(layout&&layout.overflow>0)issues.push(`overflow: ${layout.overflow}px (${JSON.stringify(layout.bleeding)})`);
    if(layout&&layout.text===0)issues.push('empty: main rendered no text');

    results.push({route:`#${hash}`,label,issues,height:layout?.height??0});
    if(issues.length)failures.push({route:`#${hash}`,label,issues});
    await page.close();
  }
}finally{
  await browser.close();
}

const summary={
  ok:failures.length===0,
  base,
  routes:results.length,
  failed:failures.length,
  failures,
  routesScanned:results.map(row=>({route:row.route,height:row.height,ok:row.issues.length===0})),
};

if(jsonOnly){
  process.stdout.write(JSON.stringify(summary)+'\n');
}else{
  for(const row of results){
    const mark=row.issues.length?'FAIL':'ok';
    process.stdout.write(`${mark.padEnd(4)} ${row.route.padEnd(16)} ${row.label}${row.issues.length?' — '+row.issues.join(' | '):''}\n`);
  }
  process.stdout.write(failures.length?`\n${failures.length} route(s) failed\n`:`\nall ${results.length} routes passed\n`);
}

process.exitCode=failures.length===0?0:1;
