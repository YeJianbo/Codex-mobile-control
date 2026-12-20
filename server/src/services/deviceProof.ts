import type { RustGateway } from '../transport/rustGateway.js';
import type { IncomingHttpHeaders } from 'node:http';
import {isPublicProxyRequest} from '../routes/auth.js';

// Only the authenticated public proxy may preserve the signed external target
// while forwarding the prefix-free gateway route.
export function deviceProofTarget(url:string,headers:IncomingHttpHeaders):string {
  const original=headers['x-public-request-target'];
  return isPublicProxyRequest(headers)&&typeof original==='string'?original:url;
}
export async function verifyDeviceProof(gateway:RustGateway,certificate:string,method:string,target:string,headers:IncomingHttpHeaders):Promise<boolean>{
  const time=headers['x-device-time'],nonce=headers['x-device-nonce'],signature=headers['x-device-signature'];
  if(typeof time!=='string'||typeof nonce!=='string'||typeof signature!=='string')return false;
  return gateway.verifyDeviceProof({certificate,method,target,time,nonce,signature});
}
