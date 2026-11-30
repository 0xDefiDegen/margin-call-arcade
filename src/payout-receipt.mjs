import { Interface, isAddress, isHexString } from 'ethers';
import { ApiError, input, json } from './http.mjs';
import { validWeekStart, vaultInterface, VAULT_CHAIN_ID, VAULT_USDC } from './vault.mjs';

const PUBLIC_RPCS = ['https://rpc.hyperliquid.xyz/evm', 'https://hyperliquid.drpc.org'];
const PAYOUT_ABI = new Interface([
  'event WeekPaid(uint64 indexed weekStart,address indexed winner,uint32 winningIndex,uint256 prize,bytes32 randomness)'
]);
const WEEK_PAID = PAYOUT_ABI.getEvent('WeekPaid').topicHash;

function quantity(value) {
  if (typeof value !== 'string' || !/^0x[0-9a-f]+$/i.test(value)) throw new Error('Invalid RPC quantity.');
  return BigInt(value);
}

async function rpc(url, queries) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    redirect: 'manual',
    signal: AbortSignal.timeout(3500),
    body: JSON.stringify(queries.map(([method, params], id) => ({ jsonrpc: '2.0', id, method, params })))
  });
  if (!response.ok) throw new Error('RPC request failed.');
  const envelope = await response.json();
  if (!Array.isArray(envelope) || envelope.length !== queries.length) throw new Error('Invalid RPC response.');
  return queries.map((_, id) => {
    const item = envelope.find(entry => entry?.id === id);
    if (!item || item.error || !Object.hasOwn(item, 'result')) throw new Error('RPC method failed.');
    return item.result;
  });
}

function payoutEvent(receipt, row, prize, randomness, transactionHash) {
  if (!Array.isArray(receipt.logs)) throw new Error('Invalid RPC receipt.');
  const matching = receipt.logs.filter(log =>
    log.address?.toLowerCase() === row.vault_address.toLowerCase() &&
    log.topics?.[0]?.toLowerCase() === WEEK_PAID && !log.removed &&
    log.transactionHash?.toLowerCase() === transactionHash &&
    log.blockHash?.toLowerCase() === receipt.blockHash.toLowerCase()
  ).some(log => {
    try {
      const event = PAYOUT_ABI.decodeEventLog('WeekPaid', log.data, log.topics);
      return event.weekStart === BigInt(row.week_start / 1000)
        && event.winner.toLowerCase() === row.winner.toLowerCase()
        && event.winningIndex === BigInt(row.winner_idx)
        && event.prize === prize && event.randomness.toLowerCase() === randomness;
    } catch {
      return false;
    }
  });
  if (!matching) throw new ApiError(422, 'This transaction does not contain the vault payout for this draw.');
}

async function finalizedPayout(url, row, transactionHash, prize, randomness) {
  const [chainId, receipt, finalized] = await rpc(url, [
    ['eth_chainId', []], ['eth_getTransactionReceipt', [transactionHash]], ['eth_getBlockByNumber', ['finalized', false]]
  ]);
  if (quantity(chainId) !== BigInt(VAULT_CHAIN_ID)) throw new Error('Unexpected receipt chain.');
  if (!receipt || !finalized || quantity(receipt.blockNumber) > quantity(finalized.number)) return false;
  if (receipt.transactionHash?.toLowerCase() !== transactionHash || !isHexString(receipt.blockHash, 32)) {
    throw new Error('RPC returned a mismatched receipt.');
  }
  const [block] = await rpc(url, [['eth_getBlockByNumber', [receipt.blockNumber, false]]]);
  if (!block || block.hash?.toLowerCase() !== receipt.blockHash.toLowerCase()
    || quantity(block.number) !== quantity(receipt.blockNumber)) return false;
  if (quantity(receipt.status) !== 1n) throw new ApiError(422, 'This transaction reverted on HyperEVM.');
  payoutEvent(receipt, row, prize, randomness, transactionHash);
  const address = row.vault_address;
  const call = (name, args = []) => [
    'eth_call', [{ to: address, data: vaultInterface.encodeFunctionData(name, args) }, receipt.blockNumber]
  ];
  const [code, versionResult, tokenResult, weekResult] = await rpc(url, [
    ['eth_getCode', [address, receipt.blockNumber]], call('VERSION'), call('token'), call('drawWeeks', [row.week_start / 1000])
  ]);
  const [version] = vaultInterface.decodeFunctionResult('VERSION', versionResult);
  const [token] = vaultInterface.decodeFunctionResult('token', tokenResult);
  const [onChainPrize, root, entrants, beaconRound, status, winner, index] = vaultInterface.decodeFunctionResult('drawWeeks', weekResult);
  if (!isHexString(code) || code === '0x' || version !== 'margin-call-vault-v1' || token.toLowerCase() !== VAULT_USDC.toLowerCase()
    || status !== 3n || root.toLowerCase() !== row.root.toLowerCase() || entrants !== BigInt(row.entries)
    || beaconRound !== BigInt(row.beacon_round) || winner.toLowerCase() !== row.winner.toLowerCase()
    || index !== BigInt(row.winner_idx) || onChainPrize !== prize) {
    throw new ApiError(422, 'HyperEVM vault state does not match the drawn payout.');
  }
  return true;
}

async function verify(env, row, transactionHash, prize, randomness) {
  for (const url of new Set([env.VAULT_RPC_URL, ...PUBLIC_RPCS].filter(Boolean))) {
    try {
      return await finalizedPayout(url, row, transactionHash, prize, randomness);
    } catch (error) {
      if (error instanceof ApiError) throw error;
    }
  }
  throw new ApiError(503, 'HyperEVM verification is temporarily unavailable.');
}

function accepted(weekStart, transactionHash) {
  return json({ status: 'verified', weekStart, transactionHash, paid: true });
}

export async function payoutReceiptApi(request, env) {
  if (request.method !== 'POST') throw new ApiError(405, 'Use POST to report a draw payout receipt.');
  const body = await input(request);
  const weekStart = body.weekStart;
  if (!Number.isSafeInteger(weekStart) || !validWeekStart(weekStart / 1000) || !isHexString(body.transactionHash, 32)) {
    throw new ApiError(400, 'Provide the UTC draw week and a 32-byte transaction hash.');
  }
  const transactionHash = body.transactionHash.toLowerCase();
  const { DB: db } = env;
  const draw = () => db.prepare('SELECT * FROM slot_draw_weeks WHERE week_start = ?').bind(weekStart).first();
  const row = await draw();
  if (!row) throw new ApiError(404, 'This weekly draw does not exist.');
  if (row.status !== 'drawn') throw new ApiError(409, 'Wait for the draw result before verifying its payout.');
  if (row.tx_hash === transactionHash) return accepted(weekStart, transactionHash);
  if (row.tx_hash) throw new ApiError(409, 'This draw already has a different verified payout.');
  if (!isAddress(row.vault_address) || !isAddress(row.winner) || !isHexString(row.root, 32) ||
    !/^(0x)?[0-9a-f]{64}$/i.test(row.randomness ?? '') || !/^[1-9][0-9]*$/.test(row.prize_raw ?? '') ||
    !Number.isSafeInteger(row.winner_idx) || row.winner_idx < 0 || row.winner_idx >= row.entries ||
    !Number.isSafeInteger(row.beacon_round) || row.beacon_round <= 0) {
    throw new ApiError(409, 'This draw has no verifiable cash prize.');
  }
  const other = await db.prepare('SELECT week_start FROM slot_draw_weeks WHERE tx_hash = ?').bind(transactionHash).first();
  if (other) throw new ApiError(409, 'This payout transaction was already recorded for another draw.');
  const prize = BigInt(row.prize_raw);
  const randomness = '0x' + row.randomness.toLowerCase().replace(/^0x/, '');
  if (!await verify(env, row, transactionHash, prize, randomness)) {
    return json({ status: 'pending', weekStart, transactionHash, paid: false }, 202);
  }
  // Lock the verified facts to the immutable result and accept retries at the same hash.
  await db.prepare(`UPDATE OR IGNORE slot_draw_weeks SET tx_hash = ?, paid = 1
    WHERE week_start = ? AND status = 'drawn' AND tx_hash IS NULL AND vault_address = ?
      AND winner = ? AND winner_idx = ? AND prize_raw = ? AND randomness = ?
      AND root = ? AND entries = ? AND beacon_round = ?`)
    .bind(transactionHash, weekStart, row.vault_address, row.winner, row.winner_idx, row.prize_raw,
      row.randomness, row.root, row.entries, row.beacon_round).run();
  if ((await draw())?.tx_hash !== transactionHash) {
    throw new ApiError(409, 'The draw changed or this payout was already attached elsewhere.');
  }
  return accepted(weekStart, transactionHash);
}
