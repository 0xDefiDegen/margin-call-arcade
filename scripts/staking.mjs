#!/usr/bin/env node
import { parseUnits } from 'ethers';
import { claimedYieldDeposit, stakingIntent, stakingStatus } from '../src/staking.mjs';

const usage = `Project PAPER staking on HyperEVM with PAPER_STAKING_WALLET
  node scripts/staking.mjs status
  node scripts/staking.mjs stake PAPER_AMOUNT
  node scripts/staking.mjs claim
  node scripts/staking.mjs fund VAULT CLAIM_TX CLAIM_LOG_INDEX USDC_RECEIPT_TX USDC_LOG_INDEX

Stake and claim print unsigned Papertrade typed data for its authorized relayer.
The official Papertrade app also supports these actions with the project wallet.
Claim credits Papertrade Exchange USDC. Withdraw to HyperCore and move USDC
to the same HyperEVM project wallet before preparing a prize deposit.
Fund verifies both HyperEVM receipts. Supply the USDC receipt from that claim's
withdrawal. The vault records both event identities and only credits completed deposits.`;

async function main([action, ...args], env) {
  if (!action || action === 'help') return usage;
  if (action === 'fund' && args.length === 5) {
    const [vault, claimHash, claimLog, receiptHash, receiptLog] = args;
    if (![claimLog, receiptLog].every(index => /^\d+$/.test(index))) throw new Error('Use decimal log indices');
    return claimedYieldDeposit(env, vault, claimHash, Number(claimLog), receiptHash, Number(receiptLog));
  }
  if (action === 'status' && args.length === 0) return stakingStatus(env);
  if ((action === 'stake' && args.length === 1) || (action === 'claim' && args.length === 0)) {
    const state = await stakingStatus(env);
    if (!state.available) throw new Error('Project wallet staking balances could not be verified');
    const isStake = action === 'stake';
    let amount;
    if (isStake) {
      if (!/^\d+(?:\.\d{1,18})?$/.test(args[0])) throw new Error('Use an exact PAPER amount up to 18 decimals');
      amount = parseUnits(args[0], 18);
      if (amount <= 0n || amount > BigInt(state.paperBalanceRaw)) throw new Error('The project wallet does not hold that PAPER amount');
    } else if (BigInt(state.pendingUsdcRaw) === 0n) {
      throw new Error('The project wallet has no pending staking USDC');
    }
    return { stakingUrl: state.stakingUrl, typedData: stakingIntent(state.wallet, isStake ? 'Stake' : 'Claim', amount) };
  }
  throw new Error(usage);
}

try {
  const result = await main(process.argv.slice(2), process.env);
  process.stdout.write((typeof result === 'string' ? result : JSON.stringify(result, null, 2)) + '\n');
} catch (error) {
  process.stderr.write((error.shortMessage || error.message) + '\n');
  process.exitCode = 1;
}
