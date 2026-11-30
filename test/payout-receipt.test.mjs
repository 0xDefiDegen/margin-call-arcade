import assert from 'node:assert/strict';
import test from 'node:test';
import { Interface } from 'ethers';
import { localDB } from '../scripts/local-db.mjs';
import { handleRequest } from '../src/app.mjs';
import { VAULT_USDC, vaultInterface } from '../src/vault.mjs';

const UI = 'https://arcade.invalid';
const rpcUrl = 'https://example.invalid/rpc';
const hash = '0x' + 'ab'.repeat(32);
const blockHash = '0x' + 'bc'.repeat(32);
const root = '0x' + 'cd'.repeat(32);
const randomness = 'de'.repeat(32);
const address = '0x' + '11'.repeat(20);
const winner = '0x' + '22'.repeat(20);
const wrongVault = '0x' + '33'.repeat(20);
const WEEK = Date.UTC(2021, 0, 4);
const prize = 12345678n;
const beaconRound = 1000010n;
const event = new Interface([
  'event WeekPaid(uint64 indexed weekStart,address indexed winner,uint32 winningIndex,uint256 prize,bytes32 randomness)'
]);

async function fixture(t) {
  const DB = localDB();
  t.after(() => DB.close());
  await DB.prepare(`INSERT INTO slot_draw_weeks (week_start, status, vault_address, entries, root,
    beacon_round, randomness, winner_idx, winner, prize_raw) VALUES (?, 'drawn', ?, 3, ?, ?, ?, 1, ?, ?)`)
    .bind(WEEK, address, root, Number(beaconRound), randomness, winner, prize.toString()).run();
  const state = {
    finalBlock: '0x80',
    canonicalHash: blockHash,
    receipt: null,
    onChainIndex: 1n,
    eventPrize: prize,
    eventRandomness: '0x' + randomness,
    logVault: address
  };
  const upstream = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'manual');
    assert.equal(url, rpcUrl);
    const methods = JSON.parse(options.body);
    return Response.json(methods.map(({ id, method, params }) => {
      let result;
      if (method === 'eth_chainId') result = '0x3e7';
      else if (method === 'eth_getTransactionReceipt') {
        assert.equal(params[0], hash);
        if (state.receipt) {
          const log = event.encodeEventLog('WeekPaid', [WEEK / 1000, winner, 1, state.eventPrize, state.eventRandomness]);
          result = { ...state.receipt, logs: [{ ...log, address: state.logVault, blockHash, transactionHash: hash }] };
        } else result = null;
      } else if (method === 'eth_getBlockByNumber') {
        result = params[0] === 'finalized' ? { number: state.finalBlock } : { number: params[0], hash: state.canonicalHash };
      } else if (method === 'eth_getCode') {
        assert.deepEqual(params, [address, '0x81']);
        result = '0x6001';
      } else if (method === 'eth_call') {
        assert.equal(params[1], '0x81');
        const { to, data } = params[0];
        assert.equal(to, address);
        const decoded = vaultInterface.parseTransaction({ data });
        if (decoded.name === 'VERSION') result = vaultInterface.encodeFunctionResult('VERSION', ['margin-call-vault-v1']);
        else if (decoded.name === 'token') result = vaultInterface.encodeFunctionResult('token', [VAULT_USDC]);
        else {
          assert.equal(decoded.name, 'drawWeeks');
          assert.equal(decoded.args[0], BigInt(WEEK / 1000));
          result = vaultInterface.encodeFunctionResult('drawWeeks', [prize, root, 3, beaconRound, 3, winner, state.onChainIndex]);
        }
      }
      return { jsonrpc: '2.0', id, result };
    }).reverse());
  });
  async function post(body, origin = UI) {
    const response = await handleRequest(new Request(UI + '/api/draw/receipt', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body)
    }), { DB, VAULT_RPC_URL: rpcUrl });
    return { status: response.status, data: await response.json() };
  }
  const successful = { status: '0x1', transactionHash: hash, blockHash, blockNumber: '0x81' };
  return { DB, post, state, successful, upstream };
}

test('waits for canonical finality, records a payout once and returns its transaction through proof', async t => {
  const { DB, post, state, successful, upstream } = await fixture(t);
  const body = { weekStart: WEEK, transactionHash: '0x' + 'AB'.repeat(32) };
  assert.equal((await post(body, 'https://other.invalid')).status, 403);
  assert.equal((await post({ ...body, transactionHash: '0x1' })).status, 400);
  assert.equal((await post(body)).status, 202);
  state.receipt = successful;
  assert.equal((await post(body)).status, 202);
  state.finalBlock = '0x88';
  state.canonicalHash = '0x' + 'ff'.repeat(32);
  assert.equal((await post(body)).status, 202);
  state.canonicalHash = blockHash;
  const results = await Promise.all([post(body), post(body)]);
  for (const result of results) assert.deepEqual(result,
    { status: 200, data: { status: 'verified', weekStart: WEEK, transactionHash: hash, paid: true } });
  const calls = upstream.mock.callCount();
  assert.deepEqual(await post(body), results[0]);
  assert.equal(upstream.mock.callCount(), calls);
  assert.deepEqual({ ...await DB.prepare('SELECT paid,tx_hash FROM slot_draw_weeks WHERE week_start = ?').bind(WEEK).first() },
    { paid: 1, tx_hash: hash });
  assert.equal((await post({ ...body, transactionHash: blockHash })).status, 409);
  const response = await handleRequest(new Request(UI + '/api/draw/proof?week=' + WEEK), { DB, VAULT_RPC_URL: rpcUrl });
  assert.equal((await response.json()).txHash, hash);
});

test('rejects revert, unrelated event, wrong prize and paid-state mismatch without recording the hash', async t => {
  const { DB, post, state, successful } = await fixture(t);
  const body = { weekStart: WEEK, transactionHash: hash };
  state.finalBlock = '0x88';
  state.receipt = { ...successful, status: '0x0' };
  assert.equal((await post(body)).status, 422);
  state.receipt = successful;
  state.logVault = wrongVault;
  assert.equal((await post(body)).status, 422);
  state.logVault = address;
  state.eventPrize = prize + 1n;
  assert.equal((await post(body)).status, 422);
  state.eventPrize = prize;
  state.eventRandomness = blockHash;
  assert.equal((await post(body)).status, 422);
  state.eventRandomness = '0x' + randomness;
  state.onChainIndex = 2n;
  assert.equal((await post(body)).status, 422);
  assert.deepEqual({ ...await DB.prepare('SELECT paid,tx_hash FROM slot_draw_weeks WHERE week_start = ?').bind(WEEK).first() },
    { paid: 0, tx_hash: null });
});
