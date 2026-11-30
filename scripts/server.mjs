import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { resolve,relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { localDB } from './local-db.mjs';
import { handleRequest,tick } from '../src/app.mjs';
import { assetResponse } from '../src/static.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
process.umask(0o077);
const publicDir=resolve(root,'public'),db=localDB(process.env.SLOT_DB_FILE || resolve(root,'var/arcade.sqlite'));
const env={...process.env,DB:db}, background=new Set();
const ctx={waitUntil(p){background.add(p);p.catch(()=>{}).finally(()=>background.delete(p));}};
const files=new Map();
for(const entry of await readdir(publicDir,{recursive:true,withFileTypes:true})) {
  if (!entry.isFile() || entry.name.startsWith('.')) continue;
  const path=resolve(entry.parentPath,entry.name),key='/'+relative(publicDir,path);
  const bytes=await readFile(path),tag=createHash('sha256').update(bytes).digest('hex').slice(0,20);
  files.set(key,{bytes,tag});
}
function staticFile(path) {const file=files.get(path); return assetResponse(path,file?.bytes,file?.tag);}
const server=createServer(async(req,res)=>{
  try {
    const host=req.headers.host;
    if(!host||!/^([a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\])(:[0-9]{1,5})?$/.test(host)) {res.writeHead(400).end();return;}
    const method=req.method??'GET',origin=process.env.SLOT_PUBLIC_ORIGIN || 'http://'+host;
    if(!req.url?.startsWith('/')||req.url.startsWith('//')) {res.writeHead(400).end();return;}
    const request=new Request(new URL(req.url,origin),{method,headers:req.headers,...(['GET','HEAD'].includes(method)?{}:{body:Readable.toWeb(req),duplex:'half'})});
    const response=await handleRequest(request,env,ctx,staticFile);
    const headers=Object.fromEntries(response.headers);
    const cookies=response.headers.getSetCookie?.(); if(cookies?.length) headers['set-cookie']=cookies;
    res.writeHead(response.status,headers);
    if (!response.body) res.end(); else Readable.fromWeb(response.body).pipe(res);
  } catch {if(!res.headersSent) res.writeHead(500);res.end('The request could not be completed.');}
});
server.requestTimeout=20000; server.headersTimeout=16000;
const timer=setInterval(()=>ctx.waitUntil(tick(env)),12000); timer.unref();
server.listen(Number(process.env.PORT || 4488),process.env.HOST || '127.0.0.1',()=>{console.log('Margin Call Arcade service ready.');ctx.waitUntil(tick(env));});
async function stop() {clearInterval(timer);server.close(async()=>{await Promise.allSettled([...background]);db?.close();process.exit(0);});}
process.once('SIGTERM',stop);process.once('SIGINT',stop);
