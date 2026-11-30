# Margin Call Arcade (Bitcoin Slots)

4-reel Bitcoin perp slot machine (`Market`, `Direction`, `Leverage`, `Take Profit`) on **HyperEVM (`Chain ID 999`)**, with **EIP-1193 browser wallet** sign-in, a **temporary session wallet** for test play, and **Papertrade** integration (archive mode: existing positions can be closed, new real-money spins are disabled).

> The Privy SDK is not bundled. `PRIVY_APP_ID` is served to the client for a future integration only. Until then the in-app wallet is a temporary key that lives in one browser tab, is discarded on reload, cannot enter the USDC draw and must never be sent funds.

## Quick Start

```bash
npm install
cp .env.example .env
npm test
npm start
```

Opens locally at `http://127.0.0.1:4488`.

## Wallet & Papertrade Integration

- **Wallet Config & SIWE:** `src/wallet.mjs` (`/api/wallet/config`, `/api/wallet/challenge`, `/api/wallet/verify`, `/api/wallet/unlink`)
- **Temporary Session Wallet (EIP-1193) & Papertrade Signer:** `src/protocol-signer.mjs` -> bundled via `esbuild` to `public/protocol-signer.js`
- **Papertrade Session Keys & Orders:** `public/protocol.js`, `src/protocol.mjs`, and `src/protocol-native.mjs` (`authorizePapertrade`, `openPapertrade`, `closePapertrade`)
- **Frontend UI:** `public/index.html`, `public/app.js`, `public/reels.js`, `public/style.css`
