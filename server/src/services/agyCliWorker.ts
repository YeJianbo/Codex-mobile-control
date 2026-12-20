import {spawn} from 'node:child_process';
import path from 'node:path';
import {execa} from 'execa';
import {agyProcess} from './agyProcess.js';
import {agentChildEnvironment} from './agentChildEnv.js';

// The IPC channel closes when the gateway exits, including a Windows forced stop.
// Own and terminate only this worker's AGY tree so idle CLI processes cannot become orphans.
const [command,...args]=process.argv.slice(2);
if(!command)throw Error('Missing AGY executable');
const target=agyProcess(command,args);
const modelIndex=args.indexOf('--model');
let environment:Record<string,string>;
try{
  // Built before the spawn so an invalid isolation config surfaces as a
  // single readable stderr line (the turn fails loudly, never back to keyring).
  environment=agentChildEnvironment('antigravity',{},modelIndex<0?undefined:args[modelIndex+1]);
}catch(error){
  process.stderr.write(String((error as Error)?.message||error)+'\n');
  process.exit(1);
}
const child=execa(target.command,target.args,{cwd:process.cwd(),env:environment,windowsHide:true,reject:false,buffer:false,stdin:'pipe'});
void child.catch(()=>{});
process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
child.stdin.on('error',()=>{});
let stopping=false;
function stop(){
  if(stopping)return;stopping=true;
  if(child.exitCode!==null||!child.pid)return;
  if(process.platform==='win32'){
    const killer=spawn(path.join(process.env.SystemRoot!,'System32','taskkill.exe'),['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
    killer.on('error',()=>child.kill());
  }else child.kill('SIGTERM');
}
process.on('disconnect',stop);
process.stdout.on('error',stop);
process.stderr.on('error',stop);
process.on('SIGTERM',stop);
process.on('SIGINT',stop);
child.on('error',error=>{process.stderr.write(error.message+'\n');process.exitCode=1;process.stdin.unpipe(child.stdin);process.stdin.destroy();if(process.connected)process.disconnect();});
child.on('close',(code,signal)=>{process.exitCode=code??(signal?1:0);process.stdin.unpipe(child.stdin);process.stdin.destroy();if(process.connected)process.disconnect();});
