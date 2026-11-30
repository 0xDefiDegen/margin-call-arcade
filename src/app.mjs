import { weekStart,WEEK } from './game-rules.mjs';
import { ApiError, json } from './http.mjs';
import { session, walletApi } from './wallet.mjs';
import { gameApi, tickGame } from './game.mjs';
import { cabinetApi, tickCabinet } from './cabinet.mjs';
import { drawApi, tickDraw } from './draw.mjs';
import { protocolApi } from './protocol.mjs';
import { payoutReceiptApi } from './payout-receipt.mjs';

const SECURITY = {
  'X-Robots-Tag':'noindex, nofollow',
  'X-Content-Type-Options':'nosniff', 'Referrer-Policy':'strict-origin-when-cross-origin',
  'Permissions-Policy':'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy':"default-src 'self'; base-uri 'none'; object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' https: wss:; form-action 'self'; frame-ancestors 'self' https://*.chatgpt.com https://chatgpt.com https://*.chatgpt.site"
};
function wrap(response,cookie,head) {
  const headers=new Headers(response.headers);
  for (const [k,v] of Object.entries(SECURITY)) headers.set(k,v);
  if(cookie) headers.append('Set-Cookie',cookie);
  return new Response(head?null:response.body,{status:response.status,headers});
}
async function boundedRequest(request) {
  if (request.method!=='POST') return request;
  const url=new URL(request.url),origin=request.headers.get('origin');
  if ((origin && origin!==url.origin) || request.headers.get('sec-fetch-site')==='cross-site') throw new ApiError(403,'Open the arcade directly to perform this action.');
  const limit=16384;
  if (Number(request.headers.get('content-length'))>limit) throw new ApiError(413,'This request is too large.');
  const reader=request.body?.getReader();
  if(!reader) return request;
  const chunks=[]; let total=0;
  for (;;) {
    const {done,value}=await reader.read(); if(done) break;
    total+=value.byteLength;
    if(total>limit) {await reader.cancel();throw new ApiError(413,'This request is too large.');}
    chunks.push(value);
  }
  return new Request(request.url,{method:request.method,headers:request.headers,body:new Blob(chunks)});
}

const ticking = new WeakMap();
export async function tick(env) {
  const last=ticking.get(env.DB);
  if (last?.running) return last.running;
  if (last && Date.now()-last.at<4000) return;
  const task=Promise.allSettled([tickCabinet(env), tickDraw(env), tickGame(env)]).then(([cabinet])=>{
    if (cabinet.status==='rejected') throw cabinet.reason;
  });
  const record={at:Date.now(),running:task}; ticking.set(env.DB,record);
  try {await task;} finally {record.running=null;}
}

export async function handleRequest(request,env,ctx,staticFile) {
  const url=new URL(request.url),p=url.pathname;
  let auth;
  try {
    if (p==='/healthz' && request.method==='GET') {
      await env.DB.prepare('SELECT week_start FROM slot_draw_weeks LIMIT 1').first();
      return wrap(json({status:'ok',service:'margin-call-arcade'}));
    }
    if (!p.startsWith('/api/')) {
      if (!['GET','HEAD'].includes(request.method)) throw new ApiError(405,'Use GET for this resource.');
      if (p === '/slots/') {
        return wrap(new Response(null, { status: 308, headers: { Location: '/slots' + url.search } }));
      }
      return wrap(await staticFile(p==='/' || p==='/slots' ? '/index.html' : p),null,request.method==='HEAD');
    }
    if (!['GET','POST'].includes(request.method)) throw new ApiError(405,'This action requires GET or POST.');
    request=await boundedRequest(request);
    if (p==='/api/cabinet/settle') {
      if (request.method!=='POST') throw new ApiError(405,'Use POST to check due positions.');
      await tick(env);
      return wrap(json({status:'ok'}));
    }
    if (p==='/api/draw/run') {
      if(request.method!=='POST') throw new ApiError(405,'Use POST to process due weekly draws.');
      await tick(env);
      const w=weekStart(Date.now())-WEEK;
      const last=await env.DB.prepare('SELECT status,entries,beacon_round,paid FROM slot_draw_weeks WHERE week_start=?').bind(w).first();
      return wrap(json({weekStart:w,status:last?.status??'no_activity',entries:last?.entries??0,round:last?.beacon_round??null,
        paid:!!last?.paid,proofUrl:last?'/api/draw/proof?week='+w:null}));
    }
    // An on-demand tick recovers missed timers, with the same persisted state as the background clock.
    if(ctx?.waitUntil) ctx.waitUntil(tick(env));
    if (p==='/api/draw/receipt') return wrap(await payoutReceiptApi(request,env));
    if (p==='/api/treasury' || p==='/api/draw/proof') return wrap(await drawApi(request,env,{},url));
    if (p==='/api/game/proof' || p==='/api/game/market') return wrap(await gameApi(request,env,null,url));
    if (p.startsWith('/api/game/')) throw new ApiError(410,'This game mode has retired. Open Bitcoin Slots to play.');
    if (p==='/api/protocol/status' && !request.headers.has('Cookie')) return wrap(await protocolApi(request,env,null,url));
    if (!(p==='/api/wallet'||p.startsWith('/api/wallet/')||p==='/api/draw'||p.startsWith('/api/cabinet/')||p.startsWith('/api/protocol/'))) throw new ApiError(404,'Unknown arcade action.');
    auth=await session(request,env,url);
    let res;
    if(p==='/api/wallet'||p.startsWith('/api/wallet/')) res=await walletApi(request,env,auth,url);
    else if(p==='/api/draw') res=await drawApi(request,env,auth,url);
    else if(p.startsWith('/api/cabinet/')) res=await cabinetApi(request,env,auth,url);
    else res=await protocolApi(request,env,auth.playerId,url,auth);
    return wrap(res,auth.cookie);
  } catch(err) {
    const status=err instanceof ApiError?err.status:503;
    return wrap(json({error:status===503?'The arcade could not complete this request. Please retry.':err.message},status),auth?.cookie);
  }
}
