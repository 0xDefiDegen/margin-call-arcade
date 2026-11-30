#!/usr/bin/env node
import { readBuilderStatus, unsignedBuilderClaim } from '../src/protocol.mjs';

const usage = `Papertrade builder administration on HyperEVM, chain 999

Set PAPERTRADE_BUILDER_ADDRESS to the project's public builder address.
  node scripts/builder.mjs status
  node scripts/builder.mjs claim

Status reports exchange credit. Claim prints unsigned transaction data for the
project wallet. This credits the Papertrade exchange account subject to its
payout queue. A separate withdrawal is required to collect spendable USDC.`;

try {
  const [command, ...args] = process.argv.slice(2);
  if (args.length) throw new Error('Set the public address through PAPERTRADE_BUILDER_ADDRESS.');
  if (!command || command === 'help') process.stdout.write(usage + '\n');
  else if (command === 'status' || command === 'claim') {
    const result = await (command === 'status' ? readBuilderStatus(process.env) : unsignedBuilderClaim(process.env));
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else throw new Error('Use status or claim.');
} catch (error) {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
}
