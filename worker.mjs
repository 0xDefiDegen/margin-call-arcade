import { handleRequest,tick } from './src/app.mjs';
import { assetResponse } from './src/static.mjs';
import assets from 'cabinet-assets';

function staticFile(path) {
  const asset=Object.hasOwn(assets,path)?assets[path]:null;
  return assetResponse(path,asset ? Uint8Array.from(atob(asset.body),c=>c.charCodeAt(0)) : null,asset?.etag);
}
export default {
  fetch(request,env,ctx) {return handleRequest(request,env,ctx,staticFile);},
  scheduled(event,env,ctx) {ctx.waitUntil(tick(env));}
};
