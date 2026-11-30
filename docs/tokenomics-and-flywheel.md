# Tokenomics, $PAPER & Revenue Flywheel

Margin Call Arcade uses a dual-stream on-chain economic loop on **HyperEVM (`Chain ID 999`)** combining **Papertrade `$PAPER` token mechanics**, **Builder Code protocol fees**, and the immutable **`MarginCallVault.sol` USDC distribution split**.

---

## 1. Deployed HyperEVM Contract Addresses (`Chain ID 999`)

| Component | Contract Address / Constant | Precision / Role |
| --- | --- | --- |
| **Canonical HyperEVM USDC** | `0xb88339CB7199b77E23DB6E890353E22632Ba630f` | `6` decimals (`ERC-20` prize & settlement currency) |
| **Papertrade Exchange** | `0x6cd5661646289fb6e65ea5c032310fded797d0a2` | EIP-712 native session-key & perp execution |
| **Papertrade Builder Registry** | `0xfdc6550436dd75ce8a0b145f935b7d3a64f53248` | Approved builder whitelist & `50 bps` (`0.5%`) fee rate |
| **$PAPER Token** | `0xe40f17915daa230324030003a197cdaef2261c0e` | `18` decimals (minted on eligible trader losses / liquidations; non-transferable between ordinary wallets) |
| **PaperStaking Contract** | `0xaad6c7b0cc3014fc80ffedae0ed7ce5967b0f016` | EIP-712 `$PAPER` staking & USDC yield distribution |
| **MarginCallVault** | `contracts/MarginCallVault.sol` (`margin-call-vault-v1`) | Immutable `80% / 15% / 5%` USDC yield split + BLS weekly draw payout vault |

---

## 2. How Value Flows Through the Arcade

### Stream A: Player Trading & $PAPER Minting
1. **Winning Trades:** The trader keeps the full USDC payout credited by the exchange after venue fees.
2. **Losses & Liquidations:** An eligible loss or liquidation on Papertrade automatically mints **`$PAPER`** (`0xe40f17915daa230324030003a197cdaef2261c0e`) directly to the trader's wallet (`ClosePosition` / `Liquidated` events carry `paperMintedRaw`).
3. **Transfer Restriction:** The deployed `$PAPER` token restricts ordinary wallet-to-wallet transfers and is designed for staking inside `PaperStaking` (`0xaad6c7b0cc3014fc80ffedae0ed7ce5967b0f016`) to earn real USDC protocol revenue.

### Stream B: Studio Builder Fees (`50 bps` / `0.5%`)
* Every trade routed through Margin Call Arcade's approved builder address (`PAPERTRADE_BUILDER_ADDRESS`) earns the verified **`50 bps` (`0.5%`)** protocol builder fee:
  * **On an Eligible Win:** Pays `0.5%` of the trader's gain in addition to the venue win fee.
  * **On an Ordinary Loss:** The `0.5%` builder fee is paid out of the LP's gain (when the payout queue is empty and LP liquidity covers the fee).
  * **On a Liquidation:** Builder fee is `0`.
* Builder fees are claimed via `claimBuilderFees()` and deposited into `MarginCallVault.fundBuilderFees(amount)`, accruing `100%` to the `studio` balance (`cumulativeBuilderFees`).

### Stream C: Project $PAPER Staking & the 80% / 15% / 5% Vault Split
* The project treasury stakes `$PAPER` held in `PAPER_STAKING_WALLET` via `PaperStaking` (`0xaad6c7b0cc3014fc80ffedae0ed7ce5967b0f016`) and claims variable USDC distributions.
* Once claimed USDC settles on HyperEVM, `claimedYieldDeposit()` (`src/staking.mjs`) cryptographically verifies both the `Claimed(user, amount)` log from `PaperStaking` and the matching `Transfer(from, to, value)` log on canonical HyperEVM USDC (`>= 3` confirmations) before calling `MarginCallVault.fundClaimedYield(claimId, settlementId, amount)`.
* Inside `MarginCallVault.sol`, every `$1,000` USDC of deposited yield is split deterministically by `revenueSplit()`:

| Allocation Bucket | Share | Per `$1,000 USDC` Yield Deposit | Purpose |
| --- | --- | --- | --- |
| **Weekly Prize Pool** | **80%** (`16 / 20`) | **`$800 USDC`** | Added directly to `drawWeeks[currentWeek()].prize` for the Monday `00:00 UTC` player draw |
| **Project Reserve** | **15%** (`3 / 20`) | **`$150 USDC`** | Accrued in `reserveAccrued`, releasable only to the immutable `reserve` address (`releaseReserve()`) |
| **Studio Operations** | **5%** (`1 / 20`) | **`$50 USDC`** | Accrued in `studioAccrued` alongside `100%` of builder fees, releasable only to the immutable `studio` address (`releaseStudio()`) |

* **Rounding-Safe Slot Math:** `MarginCallVault.revenueSplit()` allocates every `20` base units across distinct remainder thresholds (`remainder >= 7`, `>= 14`, `>= 19` for reserve; exact cycles for studio) so incremental deposits never underflow or claw back an earlier prize unit.
* **Empty-Week Rollover:** If a funded week closes with `0` eligible entrants (`entrantCount == 0`), `sealWeek()` automatically rolls `100%` of that week's USDC prize into `drawWeeks[currentWeek()].prize` (`Status.Rolled`).
