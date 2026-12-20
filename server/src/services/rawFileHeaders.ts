// Raw project and thread-output files share the gateway origin, so an active
// document opened directly from a link must not run script or reach same-origin
// storage. The bare sandbox directive gives it an opaque origin and blocks
// scripts, forms and top navigation; intentional previews keep their own policy.
const activeDocumentTypes=new Set(['text/html','application/xhtml+xml','image/svg+xml','application/xml','text/xml']);
export function rawFileResponseHeaders(contentType:string):Record<string,string>{
  const type=contentType.split(';',1)[0].trim().toLowerCase();
  return {
    'X-Content-Type-Options':'nosniff',
    ...(activeDocumentTypes.has(type)?{'Content-Security-Policy':'sandbox'}:{}),
  };
}
