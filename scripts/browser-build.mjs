import {build} from 'esbuild';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
const url=relative=>fileURLToPath(new URL(relative,import.meta.url));
const source=url('../src/protocol-signer.mjs');
if(existsSync(source)) await build({entryPoints:[source],outfile:url('../public/protocol-signer.js'),platform:'browser',format:'esm',bundle:true,minify:true,target:'es2022',legalComments:'eof'});
