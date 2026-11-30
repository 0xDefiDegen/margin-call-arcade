import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { Contract, ContractFactory, JsonRpcProvider, sha256 } from 'ethers';
import { localDB } from './local-db.mjs';
import { handleRequest } from '../src/app.mjs';
import { tickDraw } from '../src/draw.mjs';
import { VAULT_USDC } from '../src/vault.mjs';

// Public EVMNET round 10,000,000. Fixed historical time makes the entire payout reproducible.
const week = 1756684800;
const sealTime = 1757520979;
const revealTime = 1757521072;
const signature = '2c7b65b5acfe55256910ca71cf0a0fa71ac34c2a1167f86a22930a03e70ebec00f7a530796e7ee38600b06da0390634a9b154e3eebc3b323dde2111e1c8ebdf3';
const vector = { round: 10000000, signature, randomness: sha256('0x' + signature).slice(2) };
const artifact = async (path) => JSON.parse(await readFile(new URL('../out/' + path, import.meta.url)));

async function listen() {
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return port;
}

async function addEntrant(db, id) {
  const wallet = '0x' + String(id).padStart(40, '0');
  const player = 'test-' + id;
  const w = week * 1000;
  await db.prepare('INSERT INTO slot_wallets VALUES(?,?,?)').bind(player, wallet, w + 1000).run();
  await db.prepare(`INSERT INTO game_rounds(id,player_id,request_id,commitment,seed,digest,client_nonce,max_leverage,asset,direction,leverage,status,created_at,entry_at,close_at,week_start,settled_at,pnl_units)
    VALUES(?,?,?,?,?,?,?,1,'ETH','up',1,?,?,?,?,?,?,?)`).bind(player, player, player, player, player, player, player,
      id === 2 ? 'won' : 'lost', w + 1000, w + 60000, w + 120000, w, w + 121000, id === 2 ? 10 : -10).run();
}

async function api(env, path, data) {
  const request = new Request('https://arcade.test' + path, data ? {
    method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(data)
  } : {});
  const response = await handleRequest(request, env, null, () => new Response(''));
  return { status: response.status, body: await response.json() };
}

const port = await listen();
const origin = 'http://127.0.0.1:' + port;
const chain = spawn('anvil', ['--host','127.0.0.1','--port',String(port),'--chain-id','999','--timestamp',String(week + 60),'--silent'],
  { stdio:'ignore' });
const db = localDB();
let provider;
try {
  let ready = false;
  for (let i = 0; i < 60 && chain.exitCode === null; i++) {
    try {
      const r = await fetch(origin, {method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'eth_chainId',params:[]})});
      if (BigInt((await r.json()).result) === 999n) {ready = true; break;}
    } catch { /* Wait for this local process to listen. */ }
    await delay(100);
  }
  assert.ok(ready, 'local Anvil must be available');
  provider = new JsonRpcProvider(origin, 999, { pollingInterval:60, cacheTimeout:-1 });
  const [operator,reserve,studio,caller] = await Promise.all([0,1,2,3].map(i=>provider.getSigner(i)));
  const mock = await artifact('MarginCallVault.t.sol/MockUSDC.json');
  await provider.send('anvil_setCode', [VAULT_USDC,mock.deployedBytecode.object]);
  const token = new Contract(VAULT_USDC, mock.abi, operator);
  const contract = await artifact('MarginCallVault.sol/MarginCallVault.json');
  const vault = await new ContractFactory(contract.abi, contract.bytecode.object, operator)
    .deploy(VAULT_USDC, operator.address, reserve.address, studio.address);
  await vault.waitForDeployment();
  const vaultAddress = await vault.getAddress();
  await (await token.mint(operator.address,11_000_000n)).wait();
  await (await token.approve(vaultAddress,11_000_000n)).wait();
  await (await vault.fundYield(10_000_000n)).wait();
  await (await vault.fundBuilderFees(1_000_000n)).wait();
  const env = { DB:db, VAULT_ADDRESS:vaultAddress, VAULT_RPC_URL:origin, BEACON_FETCH:async()=>Response.json(vector) };
  await tickDraw(env, week * 1000 + 1000);
  for (const i of [2,3,1]) await addEntrant(db, i);
  await tickDraw(env, sealTime * 1000);
  const endpoint = '/api/draw/proof?week=' + (week * 1000);
  const readProof = async ()=>(await api(env,endpoint)).body;
  const frozen = await readProof();
  assert.equal(frozen.status, 'awaiting_seal');
  assert.equal(frozen.entries, 3);
  assert.ok(frozen.sealTx?.data);
  await provider.send('evm_setNextBlockTimestamp',[sealTime]);
  await (await operator.sendTransaction(frozen.sealTx)).wait();
  await provider.send('evm_setNextBlockTimestamp',[revealTime]);
  await provider.send('evm_mine',[]);
  // Exercise the production cache lifetime. The browser and Worker see the same transitions.
  await delay(10200);
  const drawn = await readProof();
  assert.equal(drawn.status,'drawn');
  assert.equal(drawn.round,vector.round);
  assert.equal(drawn.prizeUsdc,'8');
  assert.equal(drawn.paid,false);
  assert.ok(drawn.claimTx?.data);
  const payout = await (await caller.sendTransaction(drawn.claimTx)).wait();
  assert.equal(await token.balanceOf(drawn.winner),8_000_000n);
  await assert.rejects(caller.call(drawn.claimTx));
  assert.equal(await vault.reserveAccrued(),1_500_000n);
  assert.equal(await vault.studioAccrued(),1_500_000n);
  assert.equal(await vault.cumulativePrizePaid(),8_000_000n);
  assert.equal(await token.balanceOf(vaultAddress),3_000_000n);
  await provider.send('anvil_mine',['0x50']);
  await delay(10200);
  const body = {weekStart:week * 1000,transactionHash:payout.hash};
  const recorded = await api(env,'/api/draw/receipt',body);
  assert.equal(recorded.status,200,JSON.stringify(recorded.body));
  assert.equal(recorded.body.paid,true);
  assert.equal((await api(env,'/api/draw/receipt',body)).status,200);
  const paid = await readProof();
  assert.equal(paid.paid,true);
  assert.equal(paid.txHash,payout.hash);
  assert.equal(paid.claimTx,null);
  console.log('Passed funded week: deposit, allocation, wallet roster, seal, signed beacon, third-party claim, payout receipt and replay protection.');
} finally {
  provider?.destroy();
  db.close();
  chain.kill('SIGTERM');
}
