import {statSync} from 'node:fs';
import path from 'node:path';
import {zcodeHome} from './zcodeAccount.js';

// Only real edits to the ZCode configuration invalidate a dispatch. The
// five-minute slot below is a picker freshness hint (it also covers the 23:00
// entitlement boundary); letting it block validation made every send that
// landed on a slot boundary wait for a fresh CLI catalog while nothing had
// actually changed.
export function zcodeConfigFilesStamp():string{
  const directory=path.join(zcodeHome(),'v2');
  return ['setting.json','credentials.json','provider_config.json'].map(name=>{
    try{const file=statSync(path.join(directory,name));return `${name}:${file.mtimeMs}:${file.size}`;}catch{return name+':missing';}
  }).join('|');
}
// Five-minute slots include the 23:00 entitlement boundary. File changes also
// invalidate the catalog after login, account or provider edits.
export function zcodeConfigStamp(now=Date.now(),files=zcodeConfigFilesStamp()):string{
  return [Math.floor(now/300000),files].join('|');
}
