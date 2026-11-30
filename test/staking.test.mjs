import assert from 'node:assert/strict';
import test from 'node:test';
import { Interface, TypedDataEncoder } from 'ethers';
import { PAPER_STAKING, PAPER_TOKEN, claimedYieldDeposit, stakingIntent, stakingInterface, stakingStatus } from '../src/staking.mjs';
import { VAULT_USDC, vaultInterface, usdcInterface } from '../src/vault.mjs';

const wallet = '0x0000000000000000000000000000000000000021';
const vault = '0x0000000000000000000000000000000000000022';
const sender = '0x0000000000000000000000000000000000000023';
const exchange = '0x6cd5661646289fb6e65ea5c032310fded797d0a2';
const env = { PAPER_STAKING_WALLET: wallet };
const claimHash = '0x' + '12'.repeat(32);
const settlementHash = '0x' + '34'.repeat(32);
const tokenInterface = new Interface([
  'function decimals() returns (uint8)',
  'function balanceOf(address) returns (uint256)',
  'event Transfer(address indexed from,address indexed to,uint256 value)',
]);

function receipt(hash, blockNumber, logIndex, address, iface, event, args) {
  return {
    transactionHash: hash, status: '0x1', blockNumber,
    logs: [{ address, logIndex, ...iface.encodeEventLog(event, args) }],
  };
}

function mockRpc(t, options = {}) {
  return t.mock.method(globalThis, 'fetch', async (_, { body, redirect }) => {
    assert.equal(redirect, 'manual');
    const replies = JSON.parse(body).map(({ id, method, params }) => {
      let result;
      if (method === 'eth_chainId') result = options.chain ?? '0x3e7';
      if (method === 'eth_blockNumber') result = '0x65';
      if (method === 'eth_getTransactionReceipt') {
        result = params[0] === claimHash
          ? receipt(claimHash, '0x60', '0x1', PAPER_STAKING, stakingInterface, 'Claimed', [wallet, 2_000_001_999_999_999_999n])
          : receipt(settlementHash, options.settlementBlock ?? '0x62', '0x2', VAULT_USDC, tokenInterface, 'Transfer',
            [sender, options.recipient ?? wallet, options.amount ?? 2_000_001n]);
      }
      if (method === 'eth_call') {
        const [{ to, data }, block] = params;
        assert.equal(block, '0x65');
        const iface = to === vault ? vaultInterface : to === PAPER_STAKING ? stakingInterface : tokenInterface;
        const { name } = iface.parseTransaction({ data });
        const values = {
          VERSION: 'margin-call-vault-v1', operator: wallet, token: VAULT_USDC,
          fundedClaims: options.usedClaim ?? false, fundedSettlements: options.usedSettlement ?? false,
          decimals: to === PAPER_TOKEN ? 18 : 6,
          balanceOf: to === PAPER_TOKEN ? 10n ** 18n : 3_000_000n,
          stakedBalance: 2n * 10n ** 18n, pendingReward: 1_000_000_000_000_000_001n,
          DOMAIN_SEPARATOR: options.domain ?? '0x71706bb9d1f26f9036fb3b6af7c7346f9f3d80c158f75d13b5bedad9ada17cd6',
          exchange,
        };
        if (!options.domain && name === 'DOMAIN_SEPARATOR') {
          values[name] = TypedDataEncoder.hashDomain({ name: 'PaperStaking', version: '1', chainId: 999, verifyingContract: PAPER_STAKING });
        }
        result = iface.encodeFunctionResult(name, [values[name]]);
      }
      assert.notEqual(result, undefined);
      return { id, result };
    });
    return Response.json(replies.reverse());
  });
}

test('reports unavailable and never invents balances for an unconfigured wallet', async t => {
  const fetch = mockRpc(t, { chain: '0x1' });
  assert.equal((await stakingStatus({})).pendingUsdc, null);
  assert.equal(fetch.mock.callCount(), 0);
  const state = await stakingStatus(env);
  assert.equal(state.configured, true);
  assert.equal(state.available, false);
  assert.equal(state.paperBalanceRaw, null);
});

test('reads verified balances at a consistent block with each token’s own precision', async t => {
  mockRpc(t);
  const state = await stakingStatus(env);
  assert.equal(state.available, true);
  assert.equal(state.blockNumber, 101);
  assert.equal(state.paperBalance, '1.0');
  assert.equal(state.stakedPaper, '2.0');
  assert.equal(state.pendingUsdc, '1.000000000000000001');
  assert.equal(state.walletUsdc, '3.0');
});

test('builds official unsigned typed data with a fresh nonce and bounded deadline', () => {
  const expected = { name: 'PaperStaking', version: '1', chainId: 999, verifyingContract: PAPER_STAKING };
  const stake = stakingIntent(wallet, 'Stake', 10n ** 18n);
  const claim = stakingIntent(wallet, 'Claim');
  assert.deepEqual(stake.domain, expected);
  assert.deepEqual(stake.types.Stake.map(field => field.name), ['user', 'amount', 'nonce', 'deadline']);
  assert.deepEqual(claim.types.Claim.map(field => field.name), ['user', 'nonce', 'deadline']);
  assert.equal(stake.message.amount, '1000000000000000000');
  assert.equal(Number(stake.message.nonce) % 256, 0);
  assert.ok(Number(stake.message.deadline) - Math.floor(Date.now() / 1000) >= 3599);
  assert.throws(() => stakingIntent(wallet, 'Stake', -1n), /positive PAPER/);
});

test('encodes exact approval and one-shot funding only for confirmed same-wallet USDC', async t => {
  mockRpc(t);
  const result = await claimedYieldDeposit(env, vault, claimHash, 1, settlementHash, 2);
  const [approve, fund] = result.transactions;
  assert.equal(result.amountRaw, '2000001');
  assert.equal(approve.from, wallet);
  assert.equal(approve.to, VAULT_USDC);
  assert.equal(approve.value, '0x0');
  assert.deepEqual([...usdcInterface.decodeFunctionData('approve', approve.data)], [vault, 2_000_001n]);
  assert.equal(fund.to, vault);
  assert.deepEqual([...vaultInterface.decodeFunctionData('fundClaimedYield', fund.data)],
    [result.claimId, result.settlementId, 2_000_001n]);
});

for (const [name, options, expected] of [
  ['foreign recipient', { recipient: sender }, /exact withdrawable/],
  ['wrong amount', { amount: 2_000_000n }, /exact withdrawable/],
  ['settlement before claim', { settlementBlock: '0x5f' }, /exact withdrawable/],
  ['shallow confirmation', { settlementBlock: '0x65' }, /three confirmations/],
  ['used claim', { usedClaim: true }, /already funded/],
  ['used settlement', { usedSettlement: true }, /already funded/],
]) {
  test('rejects ' + name, async t => {
    mockRpc(t, options);
    await assert.rejects(claimedYieldDeposit(env, vault, claimHash, 1, settlementHash, 2), expected);
  });
}
