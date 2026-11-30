# Security Policy & Crypto Custody Architecture

## Non-Custodial Wallet & Session-Key Rules
* **Zero Persistent Key Material in Browser Storage:** Neither mnemonic seed phrases nor raw signing keys are ever written to `localStorage`, `sessionStorage`, cookies, or server databases.
* **Privy Embedded Wallets & Scoped Papertrade Session Keys:**
  * Privy embedded signers and Papertrade EIP-712 session keys exist strictly inside isolated browser memory closures (or Privy's hardware-isolated cross-origin iframe when `PRIVY_APP_ID` is active).
  * Papertrade session keys (`RegisterSessionKey`) are scoped strictly to opening and closing positions for the authorized round and cannot withdraw funds.
* **SIWE Replay & Origin Protection:**
  * Every `/api/wallet/challenge` nonce is single-use, expires in 5 minutes, and is consumed atomically with wallet registration in a single SQLite/D1 batch transaction.
  * All state-changing `POST` endpoints enforce strict same-origin (`Origin` and `Sec-Fetch-Site`) and `16 KB` payload bounds, with `HttpOnly; SameSite=Lax; Secure` session cookies (`__Host-mca` on HTTPS).
* **No Secrets in Git:**
  * `.env*` files, local SQLite databases (`var/`), and build artifacts are excluded via `.gitignore`.
  * GitHub Secret Scanning, Push Protection, and CI secret checks run on every push and pull request.
