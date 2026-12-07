import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const here=path.dirname(fileURLToPath(import.meta.url));
export function spawnBackgroundNode(args,options){
  if(process.platform!=='win32')return spawn(process.execPath,args,options);
  const shipped=path.resolve(here,'../gateway/dist/services/hidden-console-launcher.exe');
  const launcher=fs.existsSync(shipped)?shipped:path.resolve(here,'../../../server/dist/services/hidden-console-launcher.exe');
  // Keep an inherited hidden console for CLI grandchildren; windowsHide alone
  // leaves a console-less Node process whose grandchildren open new terminals.
  return spawn(launcher,['--background',process.execPath,...args],{...options,windowsHide:true});
}
