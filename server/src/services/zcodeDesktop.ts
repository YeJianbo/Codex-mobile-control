import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {zcodeHome} from './zcodeAccount.js';
import {rustWriteSync} from './rustSync.js';

type DesktopSession={title?:string;model?:string;mode?:string;status:'running'|'completed'|'error'|'interrupted'};

/** Register the original CLI session in the desktop catalog via Rust writer, never copy its messages. */
export function syncZcodeDesktopSession(sessionId:string,state:DesktopSession):boolean{
  const home=zcodeHome(),storage=process.env.ZCODE_STORAGE_DIR||path.join(home,'cli');
  // The desktop cannot read an isolated CLI store through its local catalog.
  if(path.resolve(storage)!==path.resolve(home,'cli'))return false;
  const nativeFile=path.join(storage,'db','db.sqlite'),indexFile=path.join(home,'v2','tasks-index.sqlite');
  if(!fs.existsSync(nativeFile)||!fs.existsSync(indexFile))return false;
  const out=rustWriteSync(['--zcode-sync'],{
    nativeFile,
    indexFile,
    sessionId,
    now:Date.now(),
    title:state.title??null,
    mode:state.mode??null,
    model:state.model??null,
    status:state.status,
    newProjectId:randomUUID(),
    baseName:'',
  });
  return out==='true';
}
