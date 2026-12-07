import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
// Installed layouts nest the gateway under the component root; a source
// checkout keeps it in the repo-level server directory instead.
const here=path.dirname(fileURLToPath(import.meta.url));
const gatewayRoot=fs.existsSync(path.join(here,'..','gateway','scripts','public-services.mjs'))?path.join(here,'..','gateway'):path.resolve(here,'..','..','server');
const {PublicServices}=await import(pathToFileURL(path.join(gatewayRoot,'scripts','public-services.mjs')).href);
// A fresh offline installation has a password but no user's Cloudflare tunnel.
// Reuse the existing guard once both credential/configuration files are ready.
const configured=PublicServices.prototype.configured;
PublicServices.prototype.configured=function(){return configured.call(this)&&fs.existsSync(this.tunnelConfig);};
await import('../src/supervisor.mjs');
