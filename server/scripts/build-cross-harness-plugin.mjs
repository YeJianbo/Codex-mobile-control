import {build} from 'esbuild';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
for(const [entry,output] of [['cross-harness-mcp.mjs','server.mjs'],['cross-harness-panel-host.mjs','panel.mjs']])await build({
  entryPoints:[path.join(root,'scripts',entry)],
  outfile:path.join(root,'plugins','cross-harness-subagents',output),
  bundle:true,
  platform:'node',
  format:'esm',
  target:'node22',
  packages:'bundle',
  legalComments:'linked',
});
