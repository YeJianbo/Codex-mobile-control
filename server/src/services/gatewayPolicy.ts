import {readFileSync} from 'node:fs';

// This module has no imports or I/O. Its scalar exports run synchronously so
// dispatch, focus changes and revocation cannot cross an asynchronous gap.
const binary=new URL('../../dist/services/gateway-policy.wasm',import.meta.url);
const instance=new WebAssembly.Instance(new WebAssembly.Module(readFileSync(binary)));
export const gatewayPolicy=instance.exports as Record<string,(...args:number[])=>number> & {memory:WebAssembly.Memory};
