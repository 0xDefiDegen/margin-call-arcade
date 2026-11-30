import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { getAddress, ZeroHash } from 'ethers';
import { encodeVaultClaim, usdcInterface, VAULT_USDC, vaultInterface, vaultStatus } from '../src/vault.mjs';

const vault = getAddress('0x0000000000000000000000000000000000000001');
const winner = getAddress('0x0000000000000000000000000000000000000002');
const root = '0x2186c8225ccecfc0e91fb5e839e923cd90268fbab32ff06dc2ed862a85b9f5f0';
const week = 1756684800;
const signature = '0x2c7b65b5acfe55256910ca71cf0a0fa71ac34c2a1167f86a22930a03e70ebec00f7a530796e7ee38600b06da0390634a9b154e3eebc3b323dde2111e1c8ebdf3';

test('treasury status leaves amounts unset without a configured vault', async () => {
  const status = await vaultStatus({});
  assert.equal(status.available, false);
  assert.equal(status.balanceRaw, null);
  assert.equal(status.week, null);
});

test('treasury verifies chain, token, interface and consistent block, with RPC fallback', async t => {
  const methods = [];
  const calls = {
    VERSION: 'margin-call-vault-v1', token: VAULT_USDC, operator: winner, reserve: winner, studio: winner,
    currentWeek: week, prizeLiability: 800, reserveAccrued: 150, studioAccrued: 60, cumulativeYield: 1000,
    cumulativeBuilderFees: 10, cumulativeStudioYield: 50, cumulativePrizePaid: 0,
  };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.notEqual(init.signal, undefined);
    methods.push(url);
    const wrongToken = url === 'https://initial.example/rpc';
    const result = JSON.parse(init.body).map(({ id, method, params }) => {
      let value;
      if (method === 'eth_chainId') value = '0x3e7';
      if (method === 'eth_blockNumber') value = '0xf4240';
      if (method === 'eth_getCode') {
        assert.equal(params[1], '0xf4240');
        value = '0x6011';
      }
      if (method === 'eth_call') {
        assert.equal(params[1], '0xf4240');
        const { to, data } = params[0];
        if (to === VAULT_USDC) {
          assert.equal(usdcInterface.decodeFunctionData('balanceOf', data)[0], vault);
          value = usdcInterface.encodeFunctionResult('balanceOf', [1010]);
        } else {
          const { name } = vaultInterface.parseTransaction({ data }).fragment;
          const fields = name === 'drawWeeks' ? [800, root, 3, 10000000, 1, '0x' + '0'.repeat(40), 0] :
            [name === 'token' && wrongToken ? winner : calls[name]];
          if (name === 'drawWeeks') assert.equal(vaultInterface.decodeFunctionData(name, data)[0], BigInt(week));
          value = vaultInterface.encodeFunctionResult(name, fields);
        }
      }
      return { result: value, id, jsonrpc: '2.0' };
    });
    return Response.json(result.reverse());
  });
  const status = await vaultStatus({ VAULT_ADDRESS: vault, VAULT_RPC_URL: 'https://initial.example/rpc' }, week);
  assert.equal(status.available, true);
  assert.equal(status.solvent, true);
  assert.equal(status.cumulativeStudioYieldRaw, '50');
  assert.equal(status.cumulativeBuilderFeesRaw, '10');
  assert.equal(status.balanceRaw, '1010');
  assert.equal(status.week.status, 'sealed');
  assert.equal(status.week.winner, null);
  assert.ok(methods.includes('https://rpc.hyperliquid.xyz/evm'));
});

test('claim encoding requires exact signature length and a positional proof', () => {
  const data = encodeVaultClaim({ weekStart: week, signature, winner, index: 2, proof: [root, ZeroHash] });
  const args = vaultInterface.decodeFunctionData('claim', data);
  assert.equal(args.weekStart, BigInt(week));
  assert.equal(args.index, 2n);
  assert.deepEqual([...args.proof], [root, ZeroHash]);
  assert.throws(() => encodeVaultClaim({ weekStart: week, signature: signature + '00', winner, index: 2, proof: [] }));
  assert.throws(() => encodeVaultClaim({ weekStart: week + 1, signature, winner, index: 2, proof: [] }));
});

test('treasury CLI builds unsigned approval/funding and accepts a draw proof', async t => {
  const cmds = ['scripts/treasury.mjs'];
  const [approve, fund] = JSON.parse(execFileSync(process.execPath, [...cmds, 'fund-yield', vault, '0.000021']));
  assert.equal(approve.chainId, 999);
  assert.equal(approve.to, VAULT_USDC);
  assert.equal(usdcInterface.decodeFunctionData('approve', approve.data).amount, 21n);
  assert.equal(vaultInterface.decodeFunctionData('fundYield', fund.data).amount, 21n);

  const server = createServer((_request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({
      weekStart: week * 1000, signature: signature.slice(2), winner, index: 0, siblings: [root],
      claimTx: { chainId: 999, to: vault, data: encodeVaultClaim({ weekStart: week, signature, winner, index: 0, proof: [root] }) },
    }));
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const child = spawn(process.execPath, [...cmds, 'claim', vault, `http://127.0.0.1:${server.address().port}/api/draw/proof`]);
  child.stdout.setEncoding('utf8');
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  assert.deepEqual(await once(child, 'close'), [0, null]);
  const claim = JSON.parse(output);
  assert.equal(claim.to, vault);
  assert.equal(vaultInterface.decodeFunctionData('claim', claim.data).signature, signature);
});
