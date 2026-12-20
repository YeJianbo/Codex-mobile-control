import {createHash,timingSafeEqual} from 'node:crypto';

// Comparing digests instead of raw tokens keeps both length and content off
// the timing signal; every admin-token comparison goes through here. It lives
// apart from the auth routes so services can use it without importing routes.
export function constantTimeEquals(a:string,b:string):boolean {
  const da=createHash('sha256').update(a).digest();
  const db=createHash('sha256').update(b).digest();
  return timingSafeEqual(da,db);
}
