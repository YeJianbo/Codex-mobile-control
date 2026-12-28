import {build} from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const wasmPath=path.join(root,'dist','services','gateway-policy.wasm');
const wasmBase64=fs.readFileSync(wasmPath).toString('base64');

// Inline gateway-policy.wasm so standalone plugin bundles (installed into the
// gateway plugins/ dir or Codex plugin cache) never depend on relative dist/.
const inlineGatewayPolicy={
  name:'inline-gateway-policy',
  setup(b){
    b.onLoad({filter:/gatewayPolicy\.[jt]s$/},()=>({
      contents:`const wasmBytes=Buffer.from(${JSON.stringify(wasmBase64)},'base64');
const instance=new WebAssembly.Instance(new WebAssembly.Module(wasmBytes));
export const gatewayPolicy=instance.exports;`,
      loader:'js',
    }));
  },
};

for(const [entry,output] of [['cross-harness-mcp.mjs','server.mjs'],['cross-harness-panel-host.mjs','panel.mjs']])await build({
  entryPoints:[path.join(root,'scripts',entry)],
  outfile:path.join(root,'plugins','cross-harness-subagents',output),
  bundle:true,
  platform:'node',
  format:'esm',
  target:'node22',
  packages:'bundle',
  legalComments:'linked',
  plugins:[inlineGatewayPolicy],
});
