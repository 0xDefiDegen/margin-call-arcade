#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { getAddress, isHexString, parseUnits, ZeroAddress, ZeroHash } from 'ethers';
import { encodeVaultClaim, usdcInterface, validWeekStart, vaultInterface, VAULT_CHAIN_ID, VAULT_USDC } from '../src/vault.mjs';

const usage = `Unsigned HyperEVM treasury transactions, chain 999
  treasury deploy OPERATOR RESERVE STUDIO    after forge build
  treasury fund-yield VAULT USDC_AMOUNT
  treasury fund-builder-fees VAULT USDC_AMOUNT
  treasury seal VAULT WEEK_START_SECONDS ROOT COUNT
  treasury claim VAULT DRAW_PROOF_URL
  treasury release-reserve VAULT
  treasury release-studio VAULT`;

function address(value) {
  const result = getAddress(value);
  if (result === ZeroAddress) throw new Error('A nonzero address is required');
  return result;
}

const transaction = (to, data) => ({ chainId: VAULT_CHAIN_ID, ...(to ? { to } : {}), data, value: '0x0' });
const callVault = (to, name, args = []) => transaction(to, vaultInterface.encodeFunctionData(name, args));

async function deploy(args) {
  if (args.length !== 3) throw new Error('Provide the operator, reserve and studio addresses');
  const artifact = JSON.parse(await readFile(new URL('../out/MarginCallVault.sol/MarginCallVault.json', import.meta.url)));
  const bytecode = artifact.bytecode?.object;
  if (!isHexString(bytecode) || bytecode.length < 4) throw new Error('Run forge build to produce deployable bytecode');
  return transaction(null, bytecode + vaultInterface.encodeDeploy([VAULT_USDC, ...args.map(address)]).slice(2));
}

function fund(vault, amount, method) {
  if (!/^\d+(?:\.\d{1,6})?$/.test(amount ?? '')) throw new Error('Provide the exact USDC amount, up to six decimals');
  const units = parseUnits(amount, 6);
  if (units === 0n) throw new Error('Funding must be positive');
  return [
    transaction(VAULT_USDC, usdcInterface.encodeFunctionData('approve', [vault, units])),
    callVault(vault, method, [units]),
  ];
}

function seal(vault, [week, root, countText]) {
  const weekStart = Number(week);
  const count = Number(countText);
  if (!validWeekStart(weekStart) || !/^\d+$/.test(countText ?? '') || !Number.isInteger(count) ||
      count > 0xffff_ffff || !isHexString(root, 32) || ((root.toLowerCase() === ZeroHash) !== (count === 0))) {
    throw new Error('Provide the Monday UTC week start in seconds, 32-byte root and entrant count');
  }
  return callVault(vault, 'sealWeek', [weekStart, root, count]);
}

async function claim(vault, proofUrl) {
  const url = new URL(proofUrl);
  const safeLocal = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!safeLocal && url.protocol !== 'https:') || url.pathname !== '/api/draw/proof') {
    throw new Error('Provide the full /api/draw/proof URL for a resolved draw');
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(7000) });
  if (!response.ok) throw new Error('Could not retrieve a resolved draw proof');
  const { claimTx, weekStart, signature, winner, index, siblings } = await response.json();
  if (!claimTx || claimTx.chainId !== VAULT_CHAIN_ID || address(claimTx.to) !== vault) {
    throw new Error('The draw does not have an available claim for this vault');
  }
  const data = encodeVaultClaim({
    weekStart: weekStart / 1000,
    signature: typeof signature === 'string' && !signature.startsWith('0x') ? '0x' + signature : signature,
    winner, index, proof: siblings,
  });
  if (data !== claimTx.data) throw new Error('Claim calldata differs from the published proof');
  return transaction(vault, data);
}

async function main([action, ...args]) {
  if (!action || action === 'help') return process.stdout.write(usage + '\n');
  let result;
  if (action === 'deploy') {
    result = await deploy(args);
  } else {
    const [vaultAddress, ...fields] = args;
    const vault = address(vaultAddress);
    switch (action) {
      case 'fund-yield':
      case 'fund-builder-fees':
        if (fields.length !== 1) throw new Error('Provide one amount');
        result = fund(vault, fields[0], action === 'fund-yield' ? 'fundYield' : 'fundBuilderFees');
        break;
      case 'seal':
        if (fields.length !== 3) throw new Error('Provide the week start, root and count');
        result = seal(vault, fields);
        break;
      case 'claim':
        if (fields.length !== 1) throw new Error('Provide one draw proof URL');
        result = await claim(vault, fields[0]);
        break;
      case 'release-reserve':
      case 'release-studio':
        if (fields.length !== 0) throw new Error('Provide the vault only');
        result = callVault(vault, action === 'release-reserve' ? 'releaseReserve' : 'releaseStudio');
        break;
      default: throw new Error('Unknown treasury action');
    }
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write((error.shortMessage || error.message) + '\n');
  process.exitCode = 1;
}
