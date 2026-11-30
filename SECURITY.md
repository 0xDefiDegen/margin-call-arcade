# Security Policy & Crypto Custody Architecture

## Non-Custodial Wallet & Session-Key Rules
* **Zero Persistent Key Material in Browser Storage:** Neither mnemonic seed phrases nor raw signing keys are ever written to `localStorage`, `sessionStorage`, cookies, or server databases.
* **Temporary Session Wallets & Scoped Papertrade Session Keys:**
  * The Privy SDK is not bundled. The in-app wallet is a temporary key held only in one browser tab's memory and discarded on reload. It is labelled `session-ephemeral`, refuses to send transactions, is excluded from every USDC draw roster and must never be sent funds. Only a browser wallet whose key the player controls can receive a prize.
  * Papertrade EIP-712 session keys exist only inside browser memory closures.
  * Papertrade session keys (`RegisterSessionKey`) are scoped strictly to opening and closing positions for the authorized round and cannot withdraw funds.
* **SIWE Replay & Origin Protection:**
  * Every `/api/wallet/challenge` nonce is single-use, expires in 5 minutes, and is consumed atomically with wallet registration in a single SQLite/D1 batch transaction.
  * All state-changing `POST` endpoints enforce strict same-origin (`Origin` and `Sec-Fetch-Site`) and `16 KB` payload bounds, with `HttpOnly; SameSite=Lax; Secure` session cookies (`__Host-mca` on HTTPS).
* **No Secrets in Git:**
  * `.env*` files, local SQLite databases (`var/`), and build artifacts are excluded via `.gitignore`.
  * GitHub Secret Scanning, Push Protection, and CI secret checks run on every push and pull request.
