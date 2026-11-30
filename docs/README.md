# Margin Call Arcade: Bitcoin Slots on HyperEVM

**Margin Call Arcade** is a 4-reel Bitcoin perpetuals slot cabinet and verifiable weekly prize protocol deployed on **HyperEVM (`Chain ID 999`)**.

Players approve a USDC stake and pull the lever to spin four mechanical reels that determine their trade parameters:
1. **Market:** `BTC` (expandable to multi-asset perp markets via builder-code adapters)
2. **Direction:** `Long (Up)` or `Short (Down)`
3. **Leverage:** Randomly drawn from the venue's eligible leverage range (`1x` to `1,000x`)
4. **Take-Profit Target:** Randomly drawn integer target from `+50%` to `+1,000%` of stake

## Core Architecture Pillars

* **Non-Custodial EIP-1193 Wallets:** Sign-in with external browser wallets (`MetaMask`, `Rabby`, `Coinbase Wallet`) on HyperEVM `Chain ID 999`, or a temporary in-tab session wallet for test play only (no funds, no draw entry; the Privy SDK is not bundled), authenticated via single-use EIP-4361 (SIWE) challenges.
* **Papertrade & Builder-Code Perp DEX Execution:** Native EIP-712 session keys (`RegisterSessionKey`, `OpenPosition`, `Close`) route spun trades to **Papertrade** (`0x6cd5661646289fb6e65ea5c032310fded797d0a2`) and are modularly extensible to any perpetual DEX supporting builder codes (`Hyperliquid`, `Variational`, `Extended`).
* **$PAPER Emissions & 80 / 15 / 5 USDC Yield Flywheel:** Eligible trading losses and liquidations on Papertrade mint `$PAPER` (`0xe40f17915daa230324030003a197cdaef2261c0e`). Project-staked `$PAPER` earns USDC distributions from `PaperStaking` (`0xaad6c7b0cc3014fc80ffedae0ed7ce5967b0f016`), which fund `MarginCallVault.sol` under an immutable **80% Weekly Prize / 15% Reserve / 5% Studio** split alongside **50 bps (0.5%) Builder Fees**.
* **On-Chain BN254 BLS drand Randomness:** Every linked wallet with at least one committed spin during the UTC week earns an equal entry in the weekly USDC jackpot draw, settled trustlessly on HyperEVM by verifying a future drand beacon signature over the sealed Merkle roster root.
