import fs from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {transform,build} from 'esbuild';

// Copied UI sources are pinned; generated sections use existing public assets,
// so a frontend-only update does not require restarting an active gateway.
const source=new URL('../vendor/deepseek-harness/',import.meta.url);
const revision='fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159';
const notice='/*\n'+await fs.readFile(new URL('LICENSE',source),'utf8')+'\nSources: https://github.com/deepseek-ai/deepseek-harness/tree/'+revision+'/packages/client\nDOM integration: Codex Mobile Control.\n*/\n';
const replaceSection=async(file,kind,content)=>{
 const url=new URL('../public/'+file,import.meta.url),begin='/* DSH-'+kind+'-BEGIN */',end='/* DSH-'+kind+'-END */';
 let text=await fs.readFile(url,'utf8');const at=text.indexOf(begin);
 if(at>=0){const until=text.indexOf(end,at);if(until<0)throw Error('Unclosed DSH section in '+file);text=text.slice(0,at)+text.slice(until+end.length);}
 await fs.writeFile(url,text.trimEnd()+'\n\n'+begin+'\n'+notice+content+'\n'+end+'\n');
};
const js=await transform(await fs.readFile(new URL('chat-model.ts',source),'utf8'),{loader:'ts',format:'esm',target:'es2022'});
const zcode=new URL('../vendor/zcode/',import.meta.url);
const process=await build({entryPoints:[fileURLToPath(new URL('process-model.ts',zcode))],bundle:true,write:false,format:'esm',target:'es2022',treeShaking:true});
const zcodeNotice='/*\n'+await fs.readFile(new URL('NOTICE',zcode),'utf8')+'\n'+await fs.readFile(new URL('LICENSE',zcode),'utf8')+'\n*/\n';
await replaceSection('console-dsh-model.js','MODEL',js.code+'\n'+zcodeNotice+process.outputFiles[0].text);
const names={'ToolRow':'tool','ChatGroupSeat':'process','ReasoningRow':'think','DisclosureRow':'disclosure','TerminalBlock':'terminal'};
let styles='';
for(const [name,prefix] of Object.entries(names)){
 const css=await fs.readFile(new URL(name+'.module.css',source),'utf8');
 styles+='\n/* '+name+'.module.css; CSS-module names scoped for the gateway DOM. */\n'+css.replace(/\.([A-Za-z_][\w-]*)/g,(_match,name)=>'.dsh-'+prefix+'-'+name).replace(/:global\(([^)]+)\)/g,'$1');
}
styles+='\n'+await fs.readFile(new URL('gateway.css',source),'utf8');
await replaceSection('console-dsh-process.css','STYLES',styles);
console.log('DSH chat models and component styles built from '+revision.slice(0,12));
