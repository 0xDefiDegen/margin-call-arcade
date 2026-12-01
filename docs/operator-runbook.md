# Operator & Treasury Runbook

All operator CLI commands generate **unsigned transaction payloads** or read verified on-chain state. The operator signs financial transactions in their own wallet.

## 1. Environment Variables (`.env`)
```bash
HOST=127.0.0.1
PORT=4488
SLOT_DB_FILE=./var/arcade.sqlite

# Privy Wallets (https://dashboard.privy.io)
PRIVY_APP_ID=
PRIVY_CLIENT_ID=

# HyperEVM & Papertrade
HYPEREVM_RPC_URL=https://rpc.hyperliquid.xyz/evm
VAULT_RPC_URL=https://rpc.hyperliquid.xyz/evm
PAPERTRADE_EXCHANGE_URL=https://exchange.papertrade.xyz
PAPERTRADE_BUILDER_ADDRESS=0xYourBuilderAddress
PAPER_STAKING_WALLET=0xYourOperatorStakingWallet
VAULT_ADDRESS=0xYourDeployedMarginCallVault
```

## 2. Build, Test & Deploy Vault (`MarginCallVault.sol`)
```bash
# Run Solidity Foundry tests + Node test suite
npm run test:treasury
npm test

# Prepare unsigned MarginCallVault deployment payload
npm run treasury -- deploy <OPERATOR_ADDRESS> <RESERVE_ADDRESS> <STUDIO_ADDRESS>
```

**Gas note:** deploying the vault needs about 3.34 million gas, which is more than a standard HyperEVM block allows (3 million). Switch the deployer account to HyperEVM big blocks before sending the deployment, then switch it back. Claims (about 282,000 gas) and the other vault calls fit standard blocks.

## 3. Stake $PAPER, Claim Yield & Fund the Vault (`80 / 15 / 5` Split)
```bash
# Check project PAPER balance, staked PAPER, pending USDC rewards, and wallet USDC on HyperEVM
npm run staking -- status

# Verify PaperStaking Claimed event + HyperEVM USDC Transfer receipt (>=3 confirmations)
# and generate unsigned USDC approve + MarginCallVault.fundClaimedYield transactions:
npm run staking -- fund <VAULT_ADDRESS> <CLAIM_TX_HASH> <CLAIM_LOG_INDEX> <USDC_TX_HASH> <USDC_LOG_INDEX>
```

## 4. Direct Yield / Builder Fee Funding & Weekly Draw Settlement
```bash
# Check live vault balances (prize pool, reserve accrued, studio accrued, builder fees)
curl http://127.0.0.1:4488/api/treasury

# Prepare unsigned USDC approve + fundYield or fundBuilderFees transactions
npm run treasury -- fund-yield <VAULT_ADDRESS> <AMOUNT_USDC>
npm run treasury -- fund-builder-fees <VAULT_ADDRESS> <AMOUNT_USDC>

# Process due weekly draw in the arcade database and seal the Merkle root on HyperEVM
curl -X POST http://127.0.0.1:4488/api/draw/run
```
