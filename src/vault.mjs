import { Interface, ZeroAddress, getAddress, isAddress, isHexString } from 'ethers';

export const VAULT_CHAIN_ID = 999;
export const VAULT_USDC = '0xb88339CB7199b77E23DB6E890353E22632Ba630f';
const VAULT_VERSION = 'margin-call-vault-v1';
const RPCS = ['https://rpc.hyperliquid.xyz/evm', 'https://hyperliquid.drpc.org'];
const WEEK = 604800;
const MONDAY = 345600;
const STATUSES = ['open', 'sealed', 'rolled', 'paid'];

export const VAULT_ABI = [
  'constructor(address tokenAddress, address operatorAddress, address reserveAddress, address studioAddress)',
  'function VERSION() view returns (string)',
  'function token() view returns (address)',
  'function operator() view returns (address)',
  'function reserve() view returns (address)',
  'function studio() view returns (address)',
  'function currentWeek() view returns (uint64)',
  'function cumulativeYield() view returns (uint256)',
  'function cumulativeBuilderFees() view returns (uint256)',
  'function cumulativeStudioYield() view returns (uint256)',
  'function cumulativePrizePaid() view returns (uint256)',
  'function prizeLiability() view returns (uint256)',
  'function reserveAccrued() view returns (uint256)',
  'function studioAccrued() view returns (uint256)',
  'function drawWeeks(uint64) view returns (uint256 prize,bytes32 rosterRoot,uint32 entrantCount,uint64 beaconRound,uint8 status,address winner,uint32 winningIndex)',
  'function fundYield(uint256 amount)',
  'function fundClaimedYield(bytes32 claimId,bytes32 settlementId,uint256 amount)',
  'function fundedClaims(bytes32 claimId) view returns (bool)',
  'function fundedSettlements(bytes32 settlementId) view returns (bool)',
  'function fundBuilderFees(uint256 amount)',
  'function sealWeek(uint64 weekStart,bytes32 rosterRoot,uint32 entrantCount)',
  'function claim(uint64 weekStart,bytes signature,address winner,uint32 index,bytes32[] proof)',
  'function releaseReserve()',
  'function releaseStudio()',
];

export const vaultInterface = new Interface(VAULT_ABI);
export const usdcInterface = new Interface([
  'function balanceOf(address account) view returns (uint256)',
  'function approve(address spender,uint256 amount) returns (bool)',
]);

export function validWeekStart(value) {
  return Number.isSafeInteger(value) && value >= MONDAY && (value - MONDAY) % WEEK === 0;
}

export function encodeVaultClaim({ weekStart, signature, winner, index, proof }) {
  if (!validWeekStart(weekStart) || !isHexString(signature, 64) ||
      !isAddress(winner) || winner === ZeroAddress ||
      !Number.isSafeInteger(index) || index < 0 || index > 0xffff_ffff ||
      !Array.isArray(proof) || proof.length > 32 || !proof.every(node => isHexString(node, 32))) {
    throw new TypeError('Incomplete or invalid vault claim');
  }
  return vaultInterface.encodeFunctionData('claim', [weekStart, signature, winner, index, proof]);
}

async function rpc(url, methods) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(methods.map(([method, params], id) => ({ jsonrpc: '2.0', id, method, params }))),
    signal: AbortSignal.timeout(3500),
  });
  if (!response.ok) throw new Error('RPC response failed');
  const body = await response.json();
  if (!Array.isArray(body) || body.length !== methods.length) throw new Error('Invalid RPC response');
  return methods.map((_, id) => {
    const entry = body.find(response => response.id === id);
    if (!entry || entry.error || typeof entry.result !== 'string') throw new Error('RPC method failed');
    return entry.result;
  });
}

const raw = n => n.toString();
const unavailable = (address, reason) => ({
  available: false, reason, chainId: VAULT_CHAIN_ID, address, token: null, operator: null,
  reserve: null, studio: null, balanceRaw: null, prizeLiabilityRaw: null, reserveAccruedRaw: null,
  studioAccruedRaw: null, cumulativeYieldRaw: null, cumulativeBuilderFeesRaw: null,
  cumulativeStudioYieldRaw: null, cumulativePrizePaidRaw: null, solvent: null, currentWeek: null, week: null,
});

async function onChainStatus(url, address, requestedWeek) {
  const [chainId, block] = await rpc(url, [['eth_chainId', []], ['eth_blockNumber', []]]);
  if (BigInt(chainId) !== BigInt(VAULT_CHAIN_ID) || !/^0x[0-9a-f]+$/i.test(block)) throw new Error('Unexpected chain');
  const call = (to, data) => ['eth_call', [{ to, data }, block]];
  const names = [
    'VERSION', 'token', 'operator', 'reserve', 'studio', 'currentWeek', 'prizeLiability',
    'reserveAccrued', 'studioAccrued', 'cumulativeYield', 'cumulativeBuilderFees', 'cumulativeStudioYield', 'cumulativePrizePaid',
  ];
  const [code, balanceResult, ...values] = await rpc(url, [
    ['eth_getCode', [address, block]],
    call(VAULT_USDC, usdcInterface.encodeFunctionData('balanceOf', [address])),
    ...names.map(name => call(address, vaultInterface.encodeFunctionData(name))),
  ]);
  const [version, token, operator, reserve, studio, current, prizeLiability, reserveAccrued, studioAccrued,
    cumulativeYield, cumulativeBuilderFees, cumulativeStudioYield, cumulativePrizePaid] = values.map(
    (result, index) => vaultInterface.decodeFunctionResult(names[index], result)[0],
  );
  const currentWeek = Number(current);
  if (!isHexString(code) || code.length <= 2 || version !== VAULT_VERSION ||
      token.toLowerCase() !== VAULT_USDC.toLowerCase() || !validWeekStart(currentWeek) ||
      [operator, reserve, studio].some(account => account === ZeroAddress)) throw new Error('Invalid escrow');
  const weekStart = requestedWeek ?? currentWeek;
  const [weekResult] = await rpc(url, [call(address, vaultInterface.encodeFunctionData('drawWeeks', [weekStart]))]);
  const [prize, rosterRoot, entrantCount, beaconRound, status, winner, winningIndex] =
    vaultInterface.decodeFunctionResult('drawWeeks', weekResult);
  if (!STATUSES[Number(status)]) throw new Error('Invalid week status');
  const [balance] = usdcInterface.decodeFunctionResult('balanceOf', balanceResult);
  return {
    available: true, chainId: VAULT_CHAIN_ID, address, token, operator, reserve, studio,
    balanceRaw: raw(balance), prizeLiabilityRaw: raw(prizeLiability), reserveAccruedRaw: raw(reserveAccrued),
    studioAccruedRaw: raw(studioAccrued), cumulativeYieldRaw: raw(cumulativeYield),
    cumulativeBuilderFeesRaw: raw(cumulativeBuilderFees), cumulativeStudioYieldRaw: raw(cumulativeStudioYield),
    cumulativePrizePaidRaw: raw(cumulativePrizePaid), solvent: balance >= prizeLiability + reserveAccrued + studioAccrued,
    blockNumber: Number(BigInt(block)), currentWeek,
    week: {
      weekStart, prizeRaw: raw(prize), rosterRoot, entrantCount: Number(entrantCount), beaconRound: Number(beaconRound),
      status: STATUSES[Number(status)], winner: winner === ZeroAddress ? null : winner,
      winningIndex: Number(status) === 3 ? Number(winningIndex) : null,
    },
  };
}

export async function vaultStatus(env, weekStart) {
  if (!env.VAULT_ADDRESS) return unavailable(null, 'vault_unconfigured');
  if (!isAddress(env.VAULT_ADDRESS) || getAddress(env.VAULT_ADDRESS) === ZeroAddress) {
    return unavailable(null, 'invalid_vault_address');
  }
  const address = getAddress(env.VAULT_ADDRESS);
  if (weekStart !== undefined && !validWeekStart(weekStart)) return unavailable(address, 'invalid_week');
  const rpcs = [...new Set([env.VAULT_RPC_URL, ...RPCS].filter(Boolean))];
  for (const url of rpcs) {
    try {
      return await onChainStatus(url, address, weekStart);
    } catch {
      // Retry through the next provider before reporting the vault unavailable.
    }
  }
  return unavailable(address, 'vault_unreachable_or_unverified');
}
