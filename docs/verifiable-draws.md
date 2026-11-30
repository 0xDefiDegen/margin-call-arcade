# Verifiable Weekly Draws (drand BLS & Merkle Proofs)

## 1. Entry Qualification Rules
* Every UTC week runs from **Monday `00:00:00 UTC` to the following Monday `00:00:00 UTC`** (`WEEK = 604,800 seconds`, `FIRST_MONDAY = 345,600`).
* A player's **first committed spin** during a UTC week qualifies their session for that week's prize draw, regardless of whether the position wins or liquidates.
* Linking an external browser wallet (not a temporary session wallet, whose key is discarded) before the Monday `00:00 UTC` cutoff enters that wallet address into the week's canonical draw roster (maximum **1 entry per unique wallet address per week**).

## 2. Deterministic Roster Merkle Tree (`src/draw-math.mjs` & `MarginCallVault.sol`)
* At weekly cutoff, eligible wallet addresses are sorted canonically and hashed into a positional binary Merkle tree:
  * **Leaf Node:** `keccak256(abi.encodePacked(weekStart, uint32(index), address(entrant)))`
  * **Internal Node:** `keccak256(abi.encodePacked(left, right))` (odd trailing nodes pair with an explicit self-sibling `sibling == node`).
* The operator seals `(weekStart, rosterRoot, entrantCount)` on-chain via `MarginCallVault.sealWeek()`.

## 3. On-Chain BN254 BLS12-381 drand Verification & Unbiased Selection
* `sealWeek()` pins a future drand round (`GENESIS = 1,727,521,075`, `PERIOD = 3 seconds`):
  `beaconRound = uint64((block.timestamp + 90 - GENESIS) / PERIOD) + 2`
* Once the League of Entropy drand network publishes `beaconRound`, anyone can call `MarginCallVault.claim(weekStart, signature, winner, index, proof)`:
  1. `checkedBeacon()` unmarshals the `64`-byte G1 signature and calls `BLS.verifySingle` against the hardcoded drand quicknet G2 public key using domain separation tag `BLS_SIG_BN254G1_XMD:KECCAK-256_SVDW_RO_NUL_`.
  2. `randomness = sha256(signature)`.
  3. `selectWinner()` performs rejection sampling over `keccak256(abi.encodePacked(randomness, weekStart, root, counter))` with `threshold = addmod(type(uint256).max, 1, count)` to eliminate modulo bias and select `winningIndex = uint32(candidate % count)`.
  4. `contains()` verifies `winner` at `winningIndex` against `rosterRoot` and transfers `draw.prize` USDC directly to `winner`.
