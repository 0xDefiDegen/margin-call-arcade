# Wallets & Papertrade / Builder-Code Perp DEX Integration

> **Status.** The Privy SDK is not bundled, and Papertrade runs in archive mode: `registerSessionKey`, `openPosition`, `roll` and `preview` return `410`; only closing existing positions and verifying receipts are live. Sections describing Privy or opening positions describe the intended design, not shipped behaviour.

## 1. Wallet Architecture (EIP-1193 browser wallets and the temporary session wallet)
* **Configuration Endpoint (`GET /api/wallet/config`):**
  * Serves `privyAppId`, `privyClientId`, `chainId: 999` (`HyperEVM`), `rpcUrl`, `papertradeExchangeUrl`, and enabled login methods (`email`, `wallet`, `google`, `twitter`, `discord`, `passkey`).
* **Temporary Session Wallet (`src/protocol-signer.mjs`):**
  * If a page ever injects `globalThis.privyEmbeddedProvider` (a future Privy SDK integration), `createPrivyEmbeddedProvider()` delegates to it. Nothing in this repository injects it today.
  * Otherwise it creates a random `ethers.Wallet` held only in the tab's memory (`isolatedSigners`). No seed phrase or signing key is written to `localStorage` or `sessionStorage`, so the key is gone on reload. The provider reports `providerType: 'session-ephemeral'`, refuses `eth_sendTransaction`, and its address is excluded from every draw roster (`src/draw.mjs`) so USDC can never be paid to a discarded key. Never send funds to it.
* **SIWE Challenge & Guest-to-Wallet Ledger Merge (`src/wallet.mjs`):**
  * `POST /api/wallet/challenge` issues a single-use, 5-minute EIP-4361 message bound to `Chain ID: 999` and `url.origin`.
  * `POST /api/wallet/verify` verifies the ECDSA signature via `ethers.verifyMessage`, atomically links the address in `slot_wallets`, records the client-reported, unverified wallet type and label in `slot_privy_profiles` (a claimed `privy-embedded` wallet is stored as `session-ephemeral`, since no Privy SDK is bundled to vouch for its key; EIP-1271 contract-wallet and EIP-6492 signatures are refused), and merges any guest test-USDC cabinet positions and draw qualifications into the authenticated owner profile.

---

## 2. Papertrade Session-Key & Order Execution (`public/protocol.js`, `src/protocol.mjs`, `src/protocol-native.mjs`)
Margin Call Arcade implements Papertrade's production EIP-712 typed-data protocol (`verifyingContract: 0x6cd5661646289fb6e65ea5c032310fded797d0a2`, `chainId: 999`):

1. **Browser Session Key Generation (`createPapertradeSigner`):**
   * Generates an ephemeral browser-only session key (`session.address`) that can sign `OpenPosition` and `Close` typed data but can never withdraw funds.
2. **Session Key Authorization (`authorizePapertrade` -> `RegisterSessionKey`):**
   * Calls `POST /api/protocol/native/prepare` with `{ roundId, action: 'registerSessionKey', sessionKey }`.
   * The backend verifies builder approval on `0xfdc6550436dd75ce8a0b145f935b7d3a64f53248` (`isApproved(builder)`), binds `feeAddress = PAPERTRADE_BUILDER_ADDRESS`, and returns the EIP-712 `RegisterSessionKey` payload.
   * The user's linked wallet signs `eth_signTypedData_v4`, and `POST /api/protocol/native/submit` forwards the signed registration to `https://exchange.papertrade.xyz`.
3. **Opening & Closing Positions (`openPapertrade` & `closePapertrade`):**
   * `openPapertrade(roundId, marginUsd)` prepares and signs an EIP-712 `OpenPosition` order (`user`, `instrumentId`, `isLong`, `size`, `leverage`, `useDebt: false`, `nonce`, `deadline`) using the authorized session key.
   * `closePapertrade(roundId, positionId)` prepares and signs an EIP-712 `Close` order (`user`, `positionIds`, `nonce`, `deadline`).

---

## 3. Extending to Other Builder-Code Perp DEXes (`Hyperliquid`, `Extended`, `Variational`)
Because `public/protocol.js` and `src/protocol-signer.mjs` expose standard EIP-1193 (`personal_sign`, `eth_signTypedData_v4`) and scoped EIP-712 session keys, adding a new builder-code perpetual venue requires only a venue adapter under `src/`:
* **Hyperliquid L1 (`ApproveBuilderFee` + Agent Wallet):** Sign Hyperliquid's `HyperliquidTransaction:ApproveBuilderFee` (`maxFeeRate`, `builder`) and `ApproveAgent` with the linked wallet, then sign L1 order actions (`a`, `b`, `p`, `s`, `r`, `t`, `b: builderAddress`, `f: builderFeeTenthsBps`) using the browser session key.
* **Extended / Variational (`50x` Alt Perps):** Map Reel 1 (`Market`) to the venue's instrument catalogue (`BTC`, `ETH`, `SOL`, `LIT`, `HYPE`) and attach the venue's builder/referral tag in the order prepare step.
