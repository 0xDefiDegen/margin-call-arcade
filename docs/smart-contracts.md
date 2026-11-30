# Smart Contracts (`MarginCallVault.sol`)

`contracts/MarginCallVault.sol` (Solidity `^0.8.30`) is a non-upgradeable, reentrancy-protected HyperEVM USDC prize and revenue-split vault with on-chain **BN254 BLS12-381** signature verification (`contracts/vendor/randamu/BLS.sol`).

## Immutable Configuration
* `VERSION`: `"margin-call-vault-v1"`
* `HYPER_EVM_USDC`: `0xb88339CB7199b77E23DB6E890353E22632Ba630f` (enforced by the constructor whenever `block.chainid == 999`)
* `token`: Canonical USDC `IUSDC` instance
* `operator`: Project operator address authorized to fund yield, fund builder fees, and seal weekly Merkle roots
* `reserve`: Immutable beneficiary for the `15%` reserve share
* `studio`: Immutable beneficiary for the `5%` yield share + `100%` of builder fees

## State & Accounting Invariants
* `cumulativeYield`: Total USDC yield deposited via `fundYield` and `fundClaimedYield`
* `cumulativeBuilderFees`: Total USDC builder fees deposited via `fundBuilderFees`
* `prizeLiability`: Sum of all unpaid weekly prizes currently held in the contract
* `reserveAccrued` & `studioAccrued`: Unreleased USDC balances owed to `reserve` and `studio`
* **Exact-Balance Transfer Guard (`pullExact` & `sendExact`):** Every deposit and payout verifies `token.balanceOf(address(this))` and the counterparty balance before and after the transfer, reverting with `InexactTransfer()` on any fee-on-transfer or discrepancy.

## Key External Functions

### `fundYield(uint256 amount)` & `fundClaimedYield(bytes32 claimId, bytes32 settlementId, uint256 amount)`
* Callable by `onlyOperator`.
* `fundClaimedYield` records `fundedClaims[claimId] = true` and `fundedSettlements[settlementId] = true` to prevent double-counting any `PaperStaking` claim or HyperEVM USDC transfer receipt.
* Splits `amount` `80% / 15% / 5%` across `drawWeeks[currentWeek()].prize`, `reserveAccrued`, and `studioAccrued`.

### `fundBuilderFees(uint256 amount)`
* Callable by `onlyOperator`.
* Pulls `amount` USDC into the vault and credits `100%` to `cumulativeBuilderFees` and `studioAccrued`.

### `sealWeek(uint64 weekStart, bytes32 rosterRoot, uint32 entrantCount)`
* Callable by `onlyOperator` after a UTC week closes (`weekStart < currentWeek()`, aligned to Monday `00:00 UTC`).
* If `entrantCount == 0` and `rosterRoot == bytes32(0)`, rolls the week's prize into `currentWeek()` (`Status.Rolled`).
* Otherwise, locks `rosterRoot`, `entrantCount`, and assigns the future drand beacon round:
  `beaconRound = uint64((block.timestamp + 90 - GENESIS) / PERIOD) + 2` (at least `90+` seconds in the future after sealing).

### `claim(uint64 weekStart, bytes calldata signature, address winner, uint32 index, bytes32[] calldata proof)`
* Permissionless: any wallet may submit the claim transaction once `beaconRound` is published; the payout always transfers directly to `winner`.
* Verifies the `64`-byte BN254 G1 BLS signature against the drand quicknet G2 public key (`checkedBeacon`), derives `randomness = sha256(signature)`, computes the unbiased winning index via rejection sampling (`selectWinner`), verifies the positional Merkle inclusion proof (`contains`), marks the week `Status.Paid`, and transfers `draw.prize` USDC to `winner`.

### `releaseReserve()` & `releaseStudio()`
* Permissionless triggers that transfer `reserveAccrued` to `reserve` and `studioAccrued` to `studio`.
