import {
  Interface, TypedDataEncoder, ZeroAddress, getAddress, isAddress, isHexString,
  formatUnits, solidityPackedKeccak256,
} from 'ethers';
import { VAULT_CHAIN_ID, VAULT_USDC, usdcInterface, vaultInterface } from './vault.mjs';

// Papertrade's HyperEVM deployment and typed-data bundles, verified against DOMAIN_SEPARATOR.
export const PAPER_TOKEN = '0xe40f17915daa230324030003a197cdaef2261c0e';
export const PAPER_STAKING = '0xaad6c7b0cc3014fc80ffedae0ed7ce5967b0f016';
const PAPER_EXCHANGE = '0x6cd5661646289fb6e65ea5c032310fded797d0a2';
export const STAKING_URL = 'https://exchange.papertrade.xyz/staking';
const RPCS = ['https://rpc.hyperliquid.xyz/evm', 'https://hyperliquid.drpc.org'];
const VERSION = 'margin-call-vault-v1';
const PAPER_DECIMALS = 18;
const REWARD_DECIMALS = 18;
const USDC_DECIMALS = 6;
const REWARD_TO_USDC = 10n ** BigInt(REWARD_DECIMALS - USDC_DECIMALS);
const MIN_CONFIRMATIONS = 3;
const INTENT_DEADLINE_SECS = 3600;
const DOMAIN = { name: 'PaperStaking', version: '1', chainId: VAULT_CHAIN_ID, verifyingContract: PAPER_STAKING };
const DOMAIN_HASH = TypedDataEncoder.hashDomain(DOMAIN);
export const stakingInterface = new Interface([
  'function pendingReward(address) view returns (uint256)',
  'function stakedBalance(address) view returns (uint256)',
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
  'function exchange() view returns (address)',
  'event Claimed(address indexed user,uint256 amount)',
]);
const tokenInterface = new Interface([
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'event Transfer(address indexed from,address indexed to,uint256 value)',
]);

function configuredWallet(env) {
  if (!isAddress(env.PAPER_STAKING_WALLET)) return null;
  const account = getAddress(env.PAPER_STAKING_WALLET);
  return account === ZeroAddress ? null : account;
}

async function rpc(endpoint, calls) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    redirect: 'manual',
    signal: AbortSignal.timeout(3500),
    body: JSON.stringify(calls.map(([method, params], id) => ({ jsonrpc: '2.0', id, method, params }))),
  });
  if (!response.ok) throw new Error('Staking RPC unavailable');
  const values = await response.json();
  if (!Array.isArray(values) || values.length !== calls.length) throw new Error('Unexpected staking RPC response');
  return calls.map((_, id) => {
    const entry = values.find(value => value?.id === id);
    if (!entry || entry.error || !Object.hasOwn(entry, 'result')) throw new Error('Staking RPC method failed');
    return entry.result;
  });
}

function rpcCall(to, iface, name, args, block) {
  return ['eth_call', [{ to, data: iface.encodeFunctionData(name, args) }, block]];
}

async function endpoints(env, run) {
  for (const endpoint of new Set([env.VAULT_RPC_URL, ...RPCS].filter(Boolean))) {
    try {
      const [chainId, block] = await rpc(endpoint, [['eth_chainId', []], ['eth_blockNumber', []]]);
      if (BigInt(chainId) !== BigInt(VAULT_CHAIN_ID) || !/^0x[0-9a-f]+$/i.test(block)) continue;
      return await run(endpoint, block);
    } catch (failure) {
      if (failure instanceof EvidenceError) throw failure;
    }
  }
  throw new Error('HyperEVM staking data is unavailable');
}

async function walletStats(endpoint, block, wallet) {
  const methods = [
    [PAPER_TOKEN, tokenInterface, 'balanceOf', [wallet]],
    [PAPER_STAKING, stakingInterface, 'stakedBalance', [wallet]],
    [PAPER_STAKING, stakingInterface, 'pendingReward', [wallet]],
    [VAULT_USDC, tokenInterface, 'balanceOf', [wallet]],
    [PAPER_TOKEN, tokenInterface, 'decimals', []],
    [VAULT_USDC, tokenInterface, 'decimals', []],
    [PAPER_STAKING, stakingInterface, 'DOMAIN_SEPARATOR', []],
    [PAPER_STAKING, stakingInterface, 'exchange', []],
  ];
  const values = await rpc(endpoint, methods.map(args => rpcCall(...args, block)));
  const [paper, staked, pending, walletUsdc, paperDecimals, usdcDecimals, domain, exchange] = methods.map(
    ([, iface, name], index) => iface.decodeFunctionResult(name, values[index])[0],
  );
  if (Number(paperDecimals) !== PAPER_DECIMALS || Number(usdcDecimals) !== USDC_DECIMALS ||
      domain !== DOMAIN_HASH || exchange.toLowerCase() !== PAPER_EXCHANGE) throw new Error('Unexpected Papertrade staking deployment');
  return { paper, staked, pending, walletUsdc, blockNumber: Number(BigInt(block)) };
}

function unavailable(wallet, reason) {
  return {
    available: false, configured: !!wallet, reason, wallet, chainId: VAULT_CHAIN_ID,
    paperBalanceRaw: null, stakedPaperRaw: null, pendingUsdcRaw: null, walletUsdcRaw: null,
    paperBalance: null, stakedPaper: null, pendingUsdc: null, walletUsdc: null,
    paperDecimals: PAPER_DECIMALS, pendingUsdcDecimals: REWARD_DECIMALS, walletUsdcDecimals: USDC_DECIMALS,
    stakingUrl: STAKING_URL,
  };
}

export async function stakingStatus(env) {
  const wallet = configuredWallet(env);
  if (!wallet) return unavailable(null, env.PAPER_STAKING_WALLET ? 'invalid_staking_wallet' : 'staking_wallet_unconfigured');
  try {
    const { paper, staked, pending, walletUsdc, blockNumber } = await endpoints(env, (endpoint, block) => walletStats(endpoint, block, wallet));
    return {
      available: true, configured: true, wallet, chainId: VAULT_CHAIN_ID,
      paperToken: PAPER_TOKEN, stakingContract: PAPER_STAKING, blockNumber,
      paperBalanceRaw: paper.toString(), stakedPaperRaw: staked.toString(), pendingUsdcRaw: pending.toString(),
      walletUsdcRaw: walletUsdc.toString(),
      paperBalance: formatUnits(paper, PAPER_DECIMALS), stakedPaper: formatUnits(staked, PAPER_DECIMALS),
      pendingUsdc: formatUnits(pending, REWARD_DECIMALS), walletUsdc: formatUnits(walletUsdc, USDC_DECIMALS),
      paperDecimals: PAPER_DECIMALS, pendingUsdcDecimals: REWARD_DECIMALS, walletUsdcDecimals: USDC_DECIMALS,
      stakingUrl: STAKING_URL,
    };
  } catch {
    return unavailable(wallet, 'staking_rpc_unavailable_or_unverified');
  }
}

export function stakingIntent(wallet, action, amount) {
  if (!isAddress(wallet) || getAddress(wallet) === ZeroAddress) throw new Error('Configure the project staking wallet');
  if (action !== 'Stake' && action !== 'Claim') throw new Error('Choose Stake or Claim');
  if (action === 'Stake' && (typeof amount !== 'bigint' || amount <= 0n || amount >= 1n << 256n)) {
    throw new Error('Provide a positive PAPER balance in base units');
  }
  const word = crypto.getRandomValues(new Uint8Array(3)).reduce((value, byte) => (value << 8) + byte, 0);
  const nonce = String(Math.max(1, word) * 256);
  const deadline = String(Math.floor(Date.now() / 1000) + INTENT_DEADLINE_SECS);
  const fields = [{ name: 'user', type: 'address' }];
  if (action === 'Stake') fields.push({ name: 'amount', type: 'uint256' });
  fields.push({ name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint64' });
  const message = { user: getAddress(wallet), ...(action === 'Stake' ? { amount: amount.toString() } : {}), nonce, deadline };
  return {
    domain: DOMAIN, primaryType: action,
    types: { EIP712Domain: [
      { name: 'name', type: 'string' }, { name: 'version', type: 'string' },
      { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' },
    ], [action]: fields },
    message,
  };
}

class EvidenceError extends Error {}

function confirmedLog(receipt, txHash, logIndex, head) {
  if (receipt?.transactionHash?.toLowerCase() !== txHash.toLowerCase() || receipt.status !== '0x1' ||
      BigInt(head) + 1n - BigInt(receipt.blockNumber) < MIN_CONFIRMATIONS) {
    throw new EvidenceError('Both transactions must be successful and have at least three confirmations');
  }
  const log = receipt.logs?.find(entry => BigInt(entry.logIndex) === BigInt(logIndex));
  if (!log || log.removed) throw new EvidenceError('The selected event was not found in the confirmed receipt');
  return { log, blockNumber: BigInt(receipt.blockNumber) };
}

function decodeLog(event, expectedAddress, iface, name) {
  if (event.address.toLowerCase() !== expectedAddress.toLowerCase()) throw new EvidenceError('Event is from a different contract');
  let parsed;
  try { parsed = iface.parseLog(event); } catch { /* Invalid event bytes */ }
  if (parsed?.name !== name) throw new EvidenceError('Receipt does not contain the required event');
  return parsed.args;
}

function eventId(txHash, index) {
  return solidityPackedKeccak256(['uint256', 'bytes32', 'uint256'], [VAULT_CHAIN_ID, txHash, index]);
}

export async function claimedYieldDeposit(env, vault, claimHash, claimIndex, settlementHash, settlementIndex) {
  const wallet = configuredWallet(env);
  if (!wallet) throw new Error('Configure PAPER_STAKING_WALLET for the project account');
  if (!isAddress(vault) || getAddress(vault) === ZeroAddress || !isHexString(claimHash, 32) || !isHexString(settlementHash, 32) ||
      ![claimIndex, settlementIndex].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error('Provide a vault, two HyperEVM transaction hashes and their decimal event log indices');
  }
  const address = getAddress(vault);
  const claimId = eventId(claimHash, claimIndex);
  const settlementId = eventId(settlementHash, settlementIndex);
  return endpoints(env, async (endpoint, block) => {
    const query = [
      ['VERSION', []], ['operator', []], ['token', []], ['fundedClaims', [claimId]], ['fundedSettlements', [settlementId]],
    ];
    const [claimReceipt, settlementReceipt, usdcBalance, ...values] = await rpc(endpoint, [
      ['eth_getTransactionReceipt', [claimHash]], ['eth_getTransactionReceipt', [settlementHash]],
      rpcCall(VAULT_USDC, tokenInterface, 'balanceOf', [wallet], block),
      ...query.map(([name, args]) => rpcCall(address, vaultInterface, name, args, block)),
    ]);
    const [version, operator, token, usedClaim, usedSettlement] =
      query.map(([name], i) => vaultInterface.decodeFunctionResult(name, values[i])[0]);
    if (version !== VERSION || operator !== wallet || token !== VAULT_USDC) {
      throw new EvidenceError('The vault must use canonical HyperEVM USDC and the project wallet as its operator');
    }
    if (usedClaim || usedSettlement) throw new EvidenceError('This claim or USDC settlement has already funded the vault');
    const claim = confirmedLog(claimReceipt, claimHash, claimIndex, block);
    const settlement = confirmedLog(settlementReceipt, settlementHash, settlementIndex, block);
    const [claimant, reward] = decodeLog(claim.log, PAPER_STAKING, stakingInterface, 'Claimed');
    const [sender, recipient, amount] = decodeLog(settlement.log, VAULT_USDC, tokenInterface, 'Transfer');
    if (claimant !== wallet || recipient !== wallet || sender === wallet || sender === ZeroAddress ||
        settlement.blockNumber < claim.blockNumber ||
        (settlement.blockNumber === claim.blockNumber && settlementIndex <= claimIndex) ||
        amount === 0n || amount !== reward / REWARD_TO_USDC) {
      throw new EvidenceError('The receipt must credit the project wallet with the exact withdrawable USDC after its Papertrade claim');
    }
    if (tokenInterface.decodeFunctionResult('balanceOf', usdcBalance)[0] < amount) {
      throw new EvidenceError('The confirmed USDC is no longer available in the project wallet');
    }
    const tx = (to, data) => ({ chainId: VAULT_CHAIN_ID, from: wallet, to, data, value: '0x0' });
    return {
      chainId: VAULT_CHAIN_ID, claimId, settlementId, amountRaw: amount.toString(), amountUsdc: formatUnits(amount, USDC_DECIMALS),
      verification: 'Claim event and matching received USDC verified. The operator certifies the cross-layer withdrawal link.',
      transactions: [
        tx(VAULT_USDC, usdcInterface.encodeFunctionData('approve', [address, amount])),
        tx(address, vaultInterface.encodeFunctionData('fundClaimedYield', [claimId, settlementId, amount])),
      ],
    };
  });
}
