# Gameplay & 4-Reel Mechanics

## 1. Stake Approval (`$10` to `$1,000`)
* Players select a whole-dollar stake from `$10` to `$1,000` using the cabinet slider.
* Clicking **Approve trade** reserves the exact stake for up to `10` minutes and locks the current venue leverage bounds (`minLeverage` to `maxLeverage`).
* Any unused approval can be cancelled before spinning to return the reserved balance immediately.

## 2. The Four Mechanical Reels
When the player pulls the cabinet lever or presses **Spin**, the server generates the position parameters and the four reels land on:

| Reel | Parameter | Range / Behaviour |
| --- | --- | --- |
| **Reel 1** | **Market** | `BTC` (Bitcoin / USD perpetual index) |
| **Reel 2** | **Direction** | `Long (Up)` or `Short (Down)` (`50% / 50%` uniform draw) |
| **Reel 3** | **Leverage** | Uniform integer draw across the venue leverage range capable of reaching the drawn take-profit target |
| **Reel 4** | **Take Profit** | Uniform integer draw from `+50%` to `+1,000%` of stake |

## 3. Position Settlement & Price Boundaries
* **Entry Price (`entryPrice`):** Set at the next published `125 ms` BTC price bucket after spin commitment.
* **Target Price (`targetPrice`):**
  * **Long:** `entryPrice * (1 + takeProfitPct / (100 * leverage))`
  * **Short:** `entryPrice * (1 - takeProfitPct / (100 * leverage))`
* **Liquidation Price (`liquidationPrice`):**
  * **Long:** `entryPrice * (1 - 1 / leverage)`
  * **Short:** `entryPrice * (1 + 1 / leverage)`
* **Boundary Resolution:** Consecutive published BTC observations are evaluated in publication order. The first observation crossing either `targetPrice` or `liquidationPrice` settles the position (`won` pays `stake + stake * takeProfitPct / 100`; `liquidated` pays `0`).
* **Multiple Open Positions:** Players may approve and spin new independent positions while earlier positions are still open.
