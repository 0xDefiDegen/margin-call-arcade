export const mime = {
  html:'text/html; charset=utf-8',js:'text/javascript; charset=utf-8',css:'text/css; charset=utf-8',
  txt:'text/plain; charset=utf-8',svg:'image/svg+xml',png:'image/png',webp:'image/webp',woff2:'font/woff2',ico:'image/x-icon',json:'application/json',pdf:'application/pdf'
};
export function assetResponse(path,bytes,tag) {
  if (!bytes) return new Response('Page not found.',{status:404});
  return new Response(bytes,{headers:{'Content-Type':mime[path.split('.').pop()]??'application/octet-stream',
    'Cache-Control':path.startsWith('/assets/')?'public, max-age=3600':'no-cache', ...(tag?{ETag:'"'+tag+'"'}:{})}});
}
