import './browser-build.mjs';
import { build } from 'esbuild';
import { mkdir,readdir,readFile,writeFile,copyFile,cp } from 'node:fs/promises';
import { resolve, relative, join, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const dist=resolve(root,'dist'),hosting=join(dist,'.openai'),drizzle=join(root,'drizzle');
await mkdir(join(drizzle,'meta'),{recursive:true}); await mkdir(hosting,{recursive:true});
const migrations=(await readdir(join(root,'migrations'))).filter(f=>f.endsWith('.sql')).sort();
const journal={version:'7',dialect:'sqlite',entries:[]};
for(const [idx,file] of migrations.entries()) {
  const source=await readFile(join(root,'migrations',file),'utf8');
  const statements=source.includes('--> statement-breakpoint')
    ? source.split('--> statement-breakpoint').map(s=>s.trim()).filter(Boolean)
    : source.trim().split(/;\s*\n/).map(s=>s.trim()).filter(Boolean);
  const text=statements.map(s=>s.endsWith(';')?s:s+';').join('\n--> statement-breakpoint\n')+'\n';
  await writeFile(join(drizzle,file),text);
  journal.entries.push({idx,version:'6',when:1795200000000+idx,tag:basename(file,'.sql'),breakpoints:true});
}
await writeFile(join(drizzle,'meta/_journal.json'),JSON.stringify(journal,null,2)+'\n');
await cp(drizzle,join(hosting,'drizzle'),{recursive:true});
try { await copyFile(join(root,'.openai/hosting.json'),join(hosting,'hosting.json')); } catch {}
const files={},dir=join(root,'public');
for(const e of await readdir(dir,{recursive:true,withFileTypes:true})) {
  if(!e.isFile()||e.name.startsWith('.'))continue;
  const path=join(e.parentPath,e.name),bytes=await readFile(path);
  files['/'+relative(dir,path)]={body:bytes.toString('base64'),etag:createHash('sha256').update(bytes).digest('hex').slice(0,20)};
}
await build({entryPoints:[join(root,'worker.mjs')],outfile:join(dist,'server/index.js'),format:'esm',target:'es2022',platform:'browser',
  bundle:true,minify:true,legalComments:'eof',plugins:[{name:'cabinet',setup(p){
    p.onResolve({filter:/^cabinet-assets$/},()=>({path:'assets',namespace:'pack'}));
    p.onLoad({filter:/.*/,namespace:'pack'},()=>({loader:'json',contents:JSON.stringify(files)}));
  }}]});
console.log('Worker built with '+Object.keys(files).length+' assets and '+migrations.length+' schema migrations.');
