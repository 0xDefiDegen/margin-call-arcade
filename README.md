# Margin Call Arcade (Bitcoin Slots)

4-reel Bitcoin perp slot machine (`Market`, `Direction`, `Leverage`, `Take Profit`) on **HyperEVM (`Chain ID 999`)**, integrated with **Privy Embedded Wallets**, **EIP-1193 Browser Wallets**, and **Papertrade** session-key execution.

## Quick Start

```bash
npm install
cp .env.example .env
npm test
npm start
```

Opens locally at `http://127.0.0.1:4488`.

## Privy & Papertrade Integration

- **Wallet Config & SIWE:** `src/wallet.mjs` (`/api/wallet/config`, `/api/wallet/challenge`, `/api/wallet/verify`, `/api/wallet/unlink`)
- **Privy Embedded EIP-1193 Provider & Papertrade Signer:** `src/protocol-signer.mjs` -> bundled via `esbuild` to `public/protocol-signer.js`
- **Papertrade Session Keys & Orders:** `public/protocol.js`, `src/protocol.mjs`, and `src/protocol-native.mjs` (`authorizePapertrade`, `openPapertrade`, `closePapertrade`)
- **Frontend UI:** `public/index.html`, `public/app.js`, `public/reels.js`, `public/style.css`
