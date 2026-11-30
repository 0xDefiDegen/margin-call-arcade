import { createReels } from "./reels.js";
import { createPrivyEmbeddedProvider, getPrivyEmbeddedSession } from "./protocol-signer.js";

let activePrivyProvider = null;
function activeWalletProvider() {
  if (activePrivyProvider) return activePrivyProvider;
  const saved = getPrivyEmbeddedSession();
  if (saved) {
    activePrivyProvider = createPrivyEmbeddedProvider({ email: saved.email });
    return activePrivyProvider;
  }
  return window.ethereum;
}

const $ = (id) => document.getElementById(id);
const reels = createReels($("reels"));
const apiRoot = new URL("./api/", document.baseURI);
const numbers = new Intl.NumberFormat("en-CA", { maximumFractionDigits: 2 });
const dollars = new Intl.NumberFormat("en-CA", {
  style: "currency",
  currency: "USD",
  currencyDisplay: "narrowSymbol",
});
const utc = new Intl.DateTimeFormat("en-CA", {
  timeZone: "UTC",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const secondsUtc = new Intl.DateTimeFormat("en-CA", {
  timeZone: "UTC",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});
const dateUtc = new Intl.DateTimeFormat("en-CA", {
  timeZone: "UTC",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const state = {
  game: null,
  online: false,
  chartPoints: [],
  pending: null,
  notice: "",
  revision: 0,
  polling: false,
  initialLoad: true,
  approvalRetry: null,
  spinRetry: null,
  latestPosition: null,
  walletAddress: null,
};
const timeValue = (value) =>
  typeof value === "number" ? value : Date.parse(value);
const timeText = (value) =>
  Number.isFinite(timeValue(value))
    ? `${utc.format(timeValue(value))} UTC`
    : "—";
const secondsText = (value) =>
  Number.isFinite(timeValue(value))
    ? `${secondsUtc.format(timeValue(value))} UTC`
    : "—";
const dateText = (value) =>
  Number.isFinite(timeValue(value))
    ? `${dateUtc.format(timeValue(value))} UTC`
    : "—";
const numberText = (value) =>
  typeof value === "number" && Number.isFinite(value)
    ? numbers.format(value)
    : "—";
const priceText = (value) =>
  typeof value === "number" && Number.isFinite(value)
    ? dollars.format(value)
    : "—";
const usdc = (value) =>
  typeof value === "string" && /^\d+(\.\d+)?$/.test(value)
    ? `${value} USDC`
    : "—";
const compact = (value) =>
  typeof value === "string" && value.length > 20
    ? `${value.slice(0, 8)}…${value.slice(-5)}`
    : value;
const titleCase = (value) =>
  value ? value.charAt(0).toUpperCase() + value.slice(1) : "—";

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function button(text, action) {
  const node = el("button", text, "subtle");
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}
function paragraph(text) {
  return el("p", text, "empty");
}
function link(title, rawUrl) {
  try {
    if (typeof rawUrl !== "string" || !rawUrl) return null;
    const url = new URL(rawUrl, document.baseURI);
    if (url.protocol !== "https:" && url.origin !== location.origin)
      return null;
    const node = el("a", title);
    node.href = url.href;
    node.target = "_blank";
    node.rel = "noopener noreferrer";
    return node;
  } catch {
    return null;
  }
}
function table(headers, rows) {
  const wrapper = el("div", undefined, "scroll-table");
  const result = el("table", undefined, "list-table");
  const head = result.createTHead().insertRow();
  headers.forEach((label) => {
    const cell = el("th", label);
    cell.scope = "col";
    head.append(cell);
  });
  const body = result.createTBody();
  rows.forEach((row) => {
    const line = body.insertRow();
    row.forEach((value) => {
      const cell = line.insertCell();
      if (value instanceof Node) cell.append(value);
      else cell.textContent = value ?? "—";
    });
  });
  wrapper.append(result);
  return wrapper;
}
async function request(path, body) {
  const options = { cache: "no-store", signal: AbortSignal.timeout(9000) };
  if (body !== undefined)
    Object.assign(options, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const response = await fetch(new URL(path, apiRoot), options);
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("The arcade service returned an unreadable response.");
  }
  if (!response.ok) {
    const error = new Error(
      data?.message ||
        (typeof data?.error === "string" && data.error.includes(" ")
          ? data.error
          : "The arcade service could not complete the request."),
    );
    error.status = response.status;
    error.code = data?.error;
    throw error;
  }
  return data;
}

function marketTimestamp(market) {
  return timeValue(market?.time);
}
const balanceFormat = new Intl.NumberFormat("en-CA", {
  maximumFractionDigits: 6,
});
const testAmount = (value) =>
  value != null && Number.isFinite(Number(value)) && Number(value) >= 0
    ? balanceFormat.format(Number(value)) + " test USDC"
    : "Unavailable";
const positionStatus = {
  entering: "Waiting for entry",
  open: "Open",
  won: "Take profit hit",
  liquidated: "Liquidated",
};
const directionText = (direction) => (direction === "up" ? "Long" : "Short");

async function refreshGame() {
  if (state.polling || state.pending || state.spinRetry) return;
  state.polling = true;
  const revision = state.revision;
  try {
    const game = await request("cabinet/state");
    if (revision !== state.revision) return;
    state.game = game;
    state.online = true;
    if (game.approval) {
      state.approvalRetry = null;
    }
  } catch {
    if (revision === state.revision) state.online = false;
  } finally {
    state.polling = false;
    state.initialLoad = false;
    renderGame();
  }
}
function renderHistory() {
  const target = $("history");
  const positions = state.game?.positions || [];
  const fingerprint = JSON.stringify([
    state.online,
    Boolean(state.game),
    positions,
  ]);
  if (target.dataset.key === fingerprint) return;
  target.dataset.key = fingerprint;
  if (!positions.length) {
    target.replaceChildren(
      paragraph(
        state.game
          ? "Your test-USDC positions will appear here."
          : state.initialLoad
            ? "Loading positions…"
            : "Positions are currently unavailable.",
      ),
    );
    return;
  }
  target.replaceChildren(
    table(
      ["Position", "Stake", "Status", "Price levels", "Payout", "Papertrade"],
      positions.map((position) => {
        const levels = el("div", undefined, "position-levels");
        levels.append(
          el(
            "span",
            "Entry " +
              priceText(
                position.entryPrice == null ? NaN : Number(position.entryPrice),
              ),
          ),
          el(
            "span",
            "Target " +
              priceText(
                position.targetPrice == null
                  ? NaN
                  : Number(position.targetPrice),
              ),
          ),
          el(
            "span",
            "Liquidation " +
              priceText(
                position.liquidationPrice == null
                  ? NaN
                  : Number(position.liquidationPrice),
              ),
          ),
        );
        const details = el("div", undefined, "position-levels");
        details.append(
          el(
            "strong",
            "BTC " +
              directionText(position.direction) +
              " · " +
              position.leverage +
              "×",
          ),
          el("span", "+" + position.takeProfitPct + "% take profit"),
        );
        return [
          details,
          testAmount(position.stakeUsdc),
          positionStatus[position.status] || titleCase(position.status),
          levels,
          ["entering", "open"].includes(position.status)
            ? "Pending"
            : testAmount(position.payoutUsdc),
          link("Trade on Papertrade ↗", btcExchangeUrl),
        ];
      }),
    ),
  );
}
function renderStakeControls() {
  const game = state.game;
  const approval = game?.approval;
  const locked = Boolean(state.pending || state.spinRetry);
  const ready = state.online && game?.mode === "test";
  const slider = $("stake-input");
  const selection = slider.valueAsNumber;
  const balance = Number(game?.balanceUsdc);
  const funded = balance >= selection;
  const displayedStake = approval?.stakeUsdc ?? selection;
  const amount = "$" + balanceFormat.format(displayedStake);
  const feedback = $("stake-feedback");
  if ($("stake-amount").value !== amount) $("stake-amount").value = amount;
  $("stake-selection").hidden = Boolean(approval);
  if (approval)
    $("stake-amount").setAttribute("aria-label", testAmount(displayedStake));
  else $("stake-amount").removeAttribute("aria-label");
  slider.setAttribute("aria-valuetext", testAmount(selection));
  slider.style.setProperty(
    "--stake-progress",
    ((selection - Number(slider.min)) /
      (Number(slider.max) - Number(slider.min))) *
      100 +
      "%",
  );
  slider.disabled =
    !ready || Boolean(approval) || locked || Boolean(state.approvalRetry);
  const stakeFeedback =
    ready && !approval && !funded && !state.approvalRetry
      ? balance < Number(slider.min)
        ? "Available: " + testAmount(balance) + ". The minimum stake is $10."
        : "Available: " + testAmount(balance) + ". Choose a lower stake."
      : "";
  if (feedback.textContent !== stakeFeedback)
    feedback.textContent = stakeFeedback;
  feedback.hidden = !stakeFeedback;
  $("approve-trade").disabled =
    !ready ||
    Boolean(approval) ||
    locked ||
    ((!funded || !Number.isInteger(game?.rules?.maxLeverage)) && !state.approvalRetry);
  $("approve-trade").textContent =
    state.pending === "approve"
      ? "Approving…"
      : state.approvalRetry
        ? "Retry approval"
        : approval
          ? "Trade approved"
          : "Approve trade";
}
function renderGame() {
  const game = state.game;
  const approval = game?.approval;
  const locked = Boolean(state.pending || state.spinRetry);
  const ready = state.online && game?.mode === "test";
  const marketReady = Number(game?.market?.price) > 0;
  const limitsReady = Number.isInteger(game?.rules?.maxLeverage);
  renderStakeControls();
  $("spin").disabled =
    Boolean(state.pending) ||
    (!state.spinRetry && (!ready || !approval || !marketReady));
  $("lever").disabled = $("spin").disabled;
  $("spin-text").textContent =
    state.pending === "spin"
      ? "Spinning…"
      : state.spinRetry
        ? "Retry spin"
        : "Spin";
  $("balance").textContent =
    game?.mode === "test"
      ? testAmount(game.balanceUsdc)
      : state.initialLoad
        ? "Loading…"
        : "Unavailable";
  $("stake").textContent = approval
    ? testAmount(approval.stakeUsdc) + " approved"
    : "Test USDC";
  $("cancel-approval").hidden = !approval;
  $("cancel-approval").disabled = !ready || locked;
  $("refill").hidden =
    (game?.canRefill ??
      Number(game?.balanceUsdc) < (game?.rules?.refillBelowUsdc ?? Number($("stake-input").min))) !== true;
  $("refill").disabled =
    !ready || locked || Boolean(state.approvalRetry) || Boolean(approval);
  $("refill").textContent =
    state.pending === "refill" ? "Refilling…" : "Refill test wallet";
  let result = ready
    ? "Choose a stake and approve the trade to unlock Spin."
    : game && state.online
      ? "The test cabinet is unavailable."
      : state.initialLoad
        ? "Loading your test wallet…"
        : "Connection interrupted. Retrying…";
  if (ready && !limitsReady && !approval)
    result = "Waiting for the BTC trading limits.";
  if (ready && approval)
    result = marketReady
      ? "Trade approved. Pull the lever or press Spin."
      : "Trade approved. Waiting for the Bitcoin price feed.";
  if (!approval && state.latestPosition && ready) {
    const position =
      game?.positions?.find(({ id }) => id === state.latestPosition.id) ||
      state.latestPosition;
    result =
      "BTC " +
      directionText(position.direction) +
      " · " +
      position.leverage +
      "× · +" +
      position.takeProfitPct +
      "% take profit. " +
      (positionStatus[position.status] || titleCase(position.status)) +
      ".";
  }
  if (state.notice) result = state.notice;
  if (state.pending === "spin") result = "Opening your test-USDC position…";
  if ($("result-strip").textContent !== result)
    $("result-strip").textContent = result;
  renderHistory();
  renderMarket();
}

function renderMarket() {
  const list = state.chartPoints;
  const market = state.game?.market;
  const live = state.online && Number(market?.price) > 0;
  $("feed-dot").classList.toggle("live", live);
  $("feed-status").textContent = live
    ? "Bitcoin feed live"
    : "Bitcoin feed unavailable";
  $("market-price").textContent = priceText(Number(market?.price));
  $("market-feed").textContent = Number.isFinite(marketTimestamp(market))
    ? `Papertrade BTC · ${timeText(market.time)}`
    : "Waiting for a price…";
  $("chart-label").hidden = list.length > 1;
  $("chart-label").textContent =
    list.length === 1
      ? "Collecting price history…"
      : "Waiting for market data…";
  $("chart-start").textContent = list.length > 1 ? timeText(list[0].t) : "—";
  $("chart-end").textContent = list.length ? timeText(list.at(-1).t) : "—";
  const canvas = $("chart").querySelector("canvas");
  const rect = canvas.getBoundingClientRect();
  const scale = devicePixelRatio || 1;
  canvas.width = Math.round(rect.width * scale);
  canvas.height = Math.round(rect.height * scale);
  if (list.length < 2 || !canvas.width || !canvas.height) return;
  const context = canvas.getContext("2d");
  context.scale(scale, scale);
  const first = list[0];
  const last = list.at(-1);
  const values = list.map((point) => point.value);
  const low = Math.min(...values);
  const high = Math.max(...values);
  const padding = 12;
  const span = high - low;
  const coordinates = list.map((point) => [
    padding +
      ((point.t - first.t) / (last.t - first.t)) * (rect.width - 2 * padding),
    span
      ? rect.height -
        padding -
        ((point.value - low) / span) * (rect.height - 2 * padding)
      : rect.height / 2,
  ]);
  context.beginPath();
  coordinates.forEach(([x, y], index) =>
    index ? context.lineTo(x, y) : context.moveTo(x, y),
  );
  context.strokeStyle = "#c2fa86";
  context.lineWidth = 2;
  context.stroke();
  context.lineTo(coordinates.at(-1)[0], rect.height);
  context.lineTo(coordinates[0][0], rect.height);
  context.closePath();
  const gradient = context.createLinearGradient(0, 0, 0, rect.height);
  gradient.addColorStop(0, "#c2fa8644");
  gradient.addColorStop(1, "#c2fa8605");
  context.fillStyle = gradient;
  context.fill();
  context.beginPath();
  context.arc(...coordinates.at(-1), 4, 0, Math.PI * 2);
  context.fillStyle = "#c2fa86";
  context.fill();
}
function randomRequestKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (value) =>
    value.toString(16).padStart(2, "0"),
  ).join("");
}
async function approveTrade(event) {
  event.preventDefault();
  if ($("approve-trade").disabled || state.pending) return;
  const stakeUsdc = $("stake-input").value;
  state.approvalRetry ||= { requestId: randomRequestKey(), stakeUsdc };
  await cabinetAction(
    "approve",
    state.approvalRetry,
    (response) => {
      if (!response.approval?.id)
        throw new Error("Approval response was incomplete.");
      state.approvalRetry = null;
    },
    (error) => {
      if (error.status && error.status < 500) {
        state.approvalRetry = null;
        return error.message;
      }
      return "Approval confirmation interrupted. Retry the same approval.";
    },
  );
}
async function spin() {
  if ($("spin").disabled || state.pending) return;
  const approval = state.game?.approval;
  const approvalId = state.spinRetry || approval?.id;
  if (!approvalId) return;
  state.spinRetry = approvalId;
  const rules = state.game?.rules;
  reels.start({
    minLeverage: approval?.minLeverage ?? rules?.minLeverage,
    maxLeverage: approval?.maxLeverage ?? rules?.maxLeverage,
    minTakeProfitPct: rules?.minTakeProfitPct ?? 50,
    maxTakeProfitPct: rules?.maxTakeProfitPct ?? 1000,
    directions: ["up", "down"],
  });
  await cabinetAction(
    "spin",
    { approvalId },
    async (response) => {
      if (!response.position?.id)
        throw new Error("Spin response was incomplete.");
      await reels.land(response.position);
      const previous = state.game.positions || [];
      response.positions = [
        response.position,
        ...previous.filter(({ id }) => id !== response.position.id),
      ];
      state.latestPosition = response.position;
      state.spinRetry = null;
    },
    (error) => {
      reels.cancel();
      if (error.status && error.status < 500) {
        state.spinRetry = null;
        return error.message;
      }
      return "Spin confirmation interrupted. Retry to recover the same trade.";
    },
  );
}
async function cabinetAction(action, body, onSuccess, onError) {
  state.revision++;
  state.pending = action;
  state.notice = "";
  renderGame();
  try {
    const response = await request("cabinet/" + action, body);
    if (response.mode !== "test")
      throw new Error("The test cabinet is unavailable.");
    await onSuccess?.(response);
    state.game = { ...state.game, ...response };
  } catch (error) {
    state.notice = onError?.(error) || error.message;
  } finally {
    state.pending = null;
    renderGame();
    if (!state.spinRetry) await refreshGame();
  }
}
function refill() {
  if ($("refill").disabled || state.pending) return;
  return cabinetAction("refill", {}, () => {
    state.notice = "Test wallet refilled.";
  });
}
function cancelApproval() {
  if ($("cancel-approval").disabled || state.pending || !state.game?.approval)
    return;
  return cabinetAction("cancel", { approvalId: state.game.approval.id }, () => {
    state.notice = "Approval cancelled. Your stake was returned.";
  });
}

function openDialog(title, ...body) {
  $("dialog-title").textContent = title;
  $("dialog-body").replaceChildren(...body);
  if (!$("dialog").open) $("dialog").showModal();
}
function fields(pairs) {
  const node = el("dl", undefined, "dialog-list");
  pairs.forEach(([key, value]) => {
    const item = el("dd");
    if (value instanceof Node) item.append(value);
    else item.textContent = value ?? "—";
    node.append(el("dt", key), item);
  });
  return node;
}
$("rules-button").addEventListener("click", () => {
  openDialog(
    "Trading rules",
    paragraph(
      "Choose a whole-dollar stake from $10 to $1,000 in test USDC and approve it before you spin. Approval reserves that stake. The spin reveals the direction, leverage and take-profit target.",
    ),
    paragraph(
      "Take profit is drawn as an integer from 50% to 1,000% of your stake. Liquidation loses the full stake. The cabinet uses archived Papertrade BTC prices to settle each test position at its target or liquidation level.",
    ),
    paragraph(
      "You can open another independent position while an earlier one is open. Test USDC has no cash value. An approved spin earns one weekly draw entry per linked wallet, regardless of the result.",
    ),
  );
});

async function loadTreasury() {
  await sessionReady;
  const target = $("treasury");
  const draws = $("draw");
  const payouts = $("payouts");
  const staking = $("staking");
  request("treasury")
    .then((data) => {
      target.replaceChildren(
        el("p", usdc(data.prizeUsdc), "lead"),
        el(
          "p",
          data.available === false
            ? "Treasury status unavailable"
            : data.funded
              ? "Funded prize pool"
              : "Unfunded · No live jackpot",
        ),
        fields([
          [
            "Vault",
            data.vaultAddress ? compact(data.vaultAddress) : "Unavailable",
          ],
          ["Reserve", usdc(data.reserveUsdc)],
          ["Studio", usdc(data.studioUsdc)],
          ["Builder receipts", usdc(data.builderUsdc)],
          ["Paid out", usdc(data.paidUsdc)],
        ]),
        el(
          "p",
          `${data.split.draw}% draw · ${data.split.reserve}% reserve · ${data.split.studio}% studio`,
          "empty",
        ),
      );
      const stake = data.staking;
      staking.replaceChildren(
        !stake?.configured
          ? paragraph("Project staking is not configured.")
          : fields([
              ["Account", stake.address ? compact(stake.address) : "—"],
              [
                "PAPER held",
                typeof stake.liquidPaper === "string"
                  ? `${stake.liquidPaper} PAPER`
                  : "—",
              ],
              [
                "PAPER staked",
                typeof stake.stakedPaper === "string"
                  ? `${stake.stakedPaper} PAPER`
                  : "—",
              ],
              ["Claimable rewards", usdc(stake.claimableUsdc)],
              ["Wallet USDC", usdc(stake.walletUsdc)],
            ]),
        ...(stake?.configured && !stake.available
          ? [paragraph("Project staking data is temporarily unavailable.")]
          : []),
      );
      const history = data.history || [];
      payouts.replaceChildren(
        history.length
          ? table(
              ["Week (UTC)", "Prize", "Winner", "Status", "Transaction"],
              history.map((row) => [
                dateText(row.weekStart),
                usdc(row.prizeUsdc),
                compact(row.winner),
                row.paid
                  ? "Paid"
                  : row.status
                    ? titleCase(row.status)
                    : "Unpaid",
                transactionLink(row.txHash) || "—",
              ]),
            )
          : paragraph("No payouts recorded."),
      );
    })
    .catch((error) => {
      target.replaceChildren(
        paragraph(error.message),
        button("Retry", loadTreasury),
      );
      payouts.replaceChildren(
        paragraph("Payout records are temporarily unavailable."),
      );
      staking.replaceChildren(
        paragraph("Project staking data is temporarily unavailable."),
      );
    });
  request("draw")
    .then((data) => {
      $("cabinet-pot").textContent =
        typeof data.prizeUsdc === "string"
          ? usdc(data.prizeUsdc)
          : "Unavailable";
      if (data.weekEnd) $("week-reset").textContent = dateText(data.weekEnd);
      const pastDraws = (data.history || []).map((row) => [
        dateText(row.weekStart),
        numberText(row.entries),
        row.paid ? "Paid" : row.status ? titleCase(row.status) : "Unpaid",
        row.proofUrl
          ? button("View", () => showDrawProof(row.weekStart))
          : link("Randomness", row.randomnessUrl) || "—",
      ]);
      draws.replaceChildren(
        el("p", `${numberText(data.entries)} entries`, "lead"),
        el(
          "p",
          data.entered
            ? "You are entered."
            : data.qualified
              ? "Qualified. Link your wallet before the weekly cutoff."
              : "You have no confirmed entry.",
        ),
        paragraph(
          "An approved spin earns one entry per linked wallet each week, regardless of the result.",
        ),
        fields([
          ["Cutoff", dateText(data.weekEnd)],
          ["Prize", usdc(data.prizeUsdc)],
        ]),
        ...(typeof data.rules === "string"
          ? [el("p", data.rules)]
          : Array.isArray(data.rules)
            ? [el("p", data.rules.join(" "))]
            : []),
        ...(data.requiresWallet && !data.entered
          ? [button("Link Papertrade wallet", openWallet)]
          : []),
        ...(pastDraws.length
          ? [
              table(
                ["Week (UTC)", "Entries", "Status", "Draw proof"],
                pastDraws,
              ),
            ]
          : []),
      );
    })
    .catch((error) =>
      draws.replaceChildren(
        paragraph(error.message),
        button("Retry", loadTreasury),
      ),
    );
}
function transactionLink(hash) {
  return /^0x[0-9a-f]{64}$/i.test(hash || "")
    ? link(compact(hash), `https://hyperevmscan.io/tx/${hash}`)
    : null;
}
const pendingClaimReceipts = new Map();
function pendingClaim(week) {
  if (pendingClaimReceipts.has(week)) return pendingClaimReceipts.get(week);
  try {
    const hash = localStorage.getItem(`mca:claim:${week}`);
    return /^0x[0-9a-f]{64}$/i.test(hash || "") ? hash : null;
  } catch {
    return null;
  }
}
function rememberClaim(week, hash) {
  pendingClaimReceipts.set(week, hash);
  try {
    if (hash) localStorage.setItem(`mca:claim:${week}`, hash);
    else localStorage.removeItem(`mca:claim:${week}`);
  } catch {
    // This tab can still retry when persistent browser storage is unavailable.
  }
}
function claimReceiptControl(week, hash, feedback, checkImmediately = false) {
  const txLink = transactionLink(hash);
  const check = button("Check receipt", async () => {
    check.disabled = true;
    feedback.replaceChildren("Verifying the payout receipt… ", txLink);
    try {
      const result = await request("draw/receipt", {
        weekStart: week,
        transactionHash: hash,
      });
      if (result.paid && result.status === "verified") {
        rememberClaim(week, null);
        feedback.replaceChildren(
          "Claim confirmed. Payout receipt recorded. ",
          transactionLink(result.transactionHash) || txLink,
        );
        check.remove();
        void loadTreasury();
      } else {
        feedback.replaceChildren(
          "Claim awaiting on-chain confirmation. ",
          txLink,
        );
      }
    } catch (error) {
      feedback.replaceChildren(
        `${error.message} Retry the same receipt when available. `,
        txLink,
      );
    } finally {
      check.disabled = false;
    }
  });
  feedback.replaceChildren("Claim submitted. ", txLink);
  if (checkImmediately) void Promise.resolve().then(() => check.click());
  return check;
}
function recoverClaimControl(week, hash) {
  const section = el("section", undefined, "vault-action");
  const feedback = el("p", undefined, "feedback");
  feedback.setAttribute("role", "status");
  const check = claimReceiptControl(week, hash, feedback);
  section.append(check, feedback);
  return section;
}
async function showDrawProof(week) {
  const target = paragraph("Loading draw proof…");
  openDialog("Weekly draw proof", target);
  try {
    const proof = await request(`draw/proof?week=${encodeURIComponent(week)}`);
    const receipt = transactionLink(proof.txHash);
    const randomness = link("View public randomness", proof.randomnessUrl);
    const vault = link("View prize vault", proof.explorerUrl);
    const attributes = fields([
      ["Week", dateText(proof.weekStart)],
      ["Status", proof.paid ? "Paid" : titleCase(proof.status)],
      ["Entries", numberText(proof.entries)],
      ["Winner", proof.winner],
      ["Winning index", numberText(proof.index)],
      ["Entry root", proof.root],
      ["Randomness round", numberText(proof.round)],
      ["Randomness", proof.randomness],
      ["Signature", proof.signature],
      ["Inclusion path", proof.siblings?.join(" · ")],
    ]);
    const actions = el("div", undefined, "dialog-actions");
    if (receipt) actions.append(receipt);
    if (randomness) actions.append(randomness);
    if (vault) actions.append(vault);
    const controls = [];
    if (
      proof.sealTx &&
      state.walletAddress?.toLowerCase() === proof.sealTx.from?.toLowerCase()
    ) {
      controls.push(
        vaultAction(proof.sealTx, {
          buttonText: "Seal weekly roster",
          actionText: "Roster seal",
          description:
            "Seal the final entry roster in the official prize vault before the public randomness is released.",
        }),
      );
    }
    const recoverHash = pendingClaim(proof.weekStart);
    if (proof.txHash && recoverHash) rememberClaim(proof.weekStart, null);
    if (recoverHash && !proof.txHash) {
      controls.push(recoverClaimControl(proof.weekStart, recoverHash));
    } else if (proof.claimTx && !proof.paid) {
      controls.push(
        vaultAction(proof.claimTx, {
          buttonText: "Claim on HyperEVM",
          actionText: "Claim",
          description: `This claim pays ${compact(proof.winner)}. The wallet submitting it pays the network gas fee.`,
          claimWeek: proof.weekStart,
        }),
      );
    }
    target.replaceWith(
      attributes,
      actions,
      ...(proof.roster?.length ? [drawRoster(proof)] : []),
      ...controls,
    );
  } catch (error) {
    target.textContent = error.message;
  }
}
function drawRoster(proof) {
  const details = el("details");
  const body = el("div");
  details.append(el("summary", "Entry roster"), body);
  function show(page) {
    const rows = page.roster.map((address, index) => [
      String(page.offset + index),
      address,
    ]);
    const next = page.offset + page.roster.length;
    const actions = el("div", undefined, "dialog-actions");
    async function load(offset, control) {
      control.disabled = true;
      try {
        show(
          await request(
            `draw/proof?week=${encodeURIComponent(proof.weekStart)}&offset=${offset}`,
          ),
        );
      } catch (error) {
        actions.append(paragraph(error.message));
      } finally {
        control.disabled = false;
      }
    }
    if (page.offset > 0)
      actions.append(
        button("Previous entries", () =>
          load(Math.max(0, page.offset - 100), actions.firstChild),
        ),
      );
    if (next < page.total) {
      const forward = button("Next entries", () => load(next, forward));
      actions.append(forward);
    }
    body.replaceChildren(table(["Index", "Wallet"], rows), actions);
  }
  show(proof);
  return details;
}
function vaultAction(
  transaction,
  { buttonText, actionText, description, claimWeek },
) {
  const section = el("section", undefined, "vault-action");
  const feedback = el("p", undefined, "feedback");
  feedback.setAttribute("role", "status");
  const actions = el("div", undefined, "dialog-actions");
  const submit = button(buttonText, async () => {
    const provider = activeWalletProvider();
    if (!provider?.request) {
      feedback.textContent =
        "Open this page with an Ethereum wallet extension to submit the transaction.";
      return;
    }
    submit.disabled = true;
    try {
      if (
        Number(transaction.chainId) !== 999 ||
        !/^0x[0-9a-f]{40}$/i.test(transaction.to) ||
        !/^0x(?:[0-9a-f]{2})+$/i.test(transaction.data)
      ) {
        throw new Error("The arcade returned an invalid vault transaction.");
      }
      const chainId = "0x3e7";
      const accounts = await provider.request({
        method: "eth_requestAccounts",
      });
      if (!accounts?.[0]) throw new Error("No wallet account was selected.");
      if (
        transaction.from &&
        accounts[0].toLowerCase() !== transaction.from.toLowerCase()
      ) {
        throw new Error("Select the linked vault operator in your wallet.");
      }
      if (
        Number(await provider.request({ method: "eth_chainId" })) !==
        Number(chainId)
      ) {
        feedback.textContent =
          "Approve the network switch to HyperEVM in your wallet.";
        await provider.request({
          method: "wallet_switchEthereumChain",
          params: [{ chainId }],
        });
      }
      feedback.textContent =
        "Review and confirm the vault transaction in your wallet.";
      const hash = await provider.request({
        method: "eth_sendTransaction",
        params: [
          { from: accounts[0], to: transaction.to, data: transaction.data },
        ],
      });
      const receiptLink = transactionLink(hash);
      if (!receiptLink)
        throw new Error("Your wallet did not return a valid transaction hash.");
      if (Number.isSafeInteger(claimWeek)) {
        rememberClaim(claimWeek, hash);
        submit.replaceWith(
          claimReceiptControl(claimWeek, hash, feedback, true),
        );
        return;
      }
      feedback.replaceChildren(`${actionText} submitted. `, receiptLink);
      const check = button("Check receipt", async () => {
        check.disabled = true;
        try {
          const result = await provider.request({
            method: "eth_getTransactionReceipt",
            params: [hash],
          });
          const confirmed = result?.status === "0x1";
          const message = confirmed
            ? "confirmed"
            : result
              ? "reverted"
              : "awaiting confirmation";
          feedback.replaceChildren(`${actionText} ${message}. `, receiptLink);
          if (confirmed) void loadTreasury();
        } catch (error) {
          feedback.replaceChildren(`${error.message} `, receiptLink);
        } finally {
          check.disabled = false;
        }
      });
      submit.replaceWith(check);
    } catch (error) {
      feedback.textContent =
        error.code === 4001
          ? `${actionText} cancelled in your wallet.`
          : error.message;
      submit.disabled = false;
    }
  });
  actions.append(submit);
  section.append(el("p", description), actions, feedback);
  return section;
}

function setWallet(address) {
  state.walletAddress = address || null;
  $("wallet-button").textContent = address ? "Wallet linked" : "Link wallet";
}
async function connectWallet(feedback, action, customProvider = null, meta = {}) {
  const provider = customProvider || window.ethereum;
  if (!provider?.request) {
    feedback.textContent =
      "Use the temporary session wallet above, or open this page in a browser with an Ethereum wallet extension.";
    return;
  }
  action.disabled = true;
  feedback.textContent = customProvider?.isEphemeral ? "Creating a temporary session wallet…" : "Waiting for your wallet…";
  try {
    const accounts = await provider.request({ method: "eth_requestAccounts" });
    const address = accounts?.[0];
    if (!address) throw new Error("No wallet account was selected.");
    const challenge = await request("wallet/challenge", { address });
    const message = challenge.message;
    if (typeof message !== "string")
      throw new Error("The arcade did not return a wallet challenge.");
    const payload =
      "0x" +
      Array.from(new TextEncoder().encode(message), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("");
    const signature = await provider.request({
      method: "personal_sign",
      params: [payload, address],
    });
    const wallet = await request("wallet/verify", {
      address,
      signature,
      providerType: provider.isEphemeral ? "session-ephemeral" : meta.providerType || (provider.isPrivy ? "privy-embedded" : "injected"),
      privyUserId: meta.privyUserId || provider.privyUserId || null,
      email: meta.email || provider.email || null,
    });
    if (provider.isPrivy || provider.isEphemeral) activePrivyProvider = provider;
    setWallet(wallet.address);
    await openWallet();
    if (!$("view-treasury").hidden) loadTreasury();
  } catch (error) {
    feedback.textContent =
      error.code === 4001 ? "Wallet request cancelled." : error.message;
  } finally {
    action.disabled = false;
  }
}
async function openWallet() {
  const target = paragraph("Loading wallet details…");
  openDialog("Wallet & Papertrade", target);
  try {
    await sessionReady;
    const [wallet, config, status] = await Promise.all([
      request("wallet"),
      request("wallet/config").catch(() => ({})),
      request("protocol/status").catch(() => ({})),
    ]);
    setWallet(wallet.address);
    const actions = el("div", undefined, "dialog-actions");
    const feedback = el("p", undefined, "feedback");
    feedback.setAttribute("role", "status");
    let privyForm = null;
    if (wallet.address) {
      const unlinkBtn = button("Unlink wallet", () => {
        unlinkBtn.disabled = true;
        request("wallet/unlink", {})
          .then(({ address }) => {
            activePrivyProvider = null;
            setWallet(address);
            void openWallet();
            if (!$("view-treasury").hidden) loadTreasury();
          })
          .catch((error) => {
            feedback.textContent = error.message;
            unlinkBtn.disabled = false;
          });
      });
      actions.append(unlinkBtn);
    } else {
      const savedPrivy = getPrivyEmbeddedSession();
      const emailInput = el("input");
      emailInput.type = "email";
      emailInput.placeholder = "Label for this session wallet (optional, not verified)";
      emailInput.value = savedPrivy?.email || "";
      emailInput.style.cssText = "width:100%;padding:0.55rem 0.75rem;margin-bottom:0.5rem;border-radius:6px;border:1px solid rgba(255,255,255,0.22);background:rgba(0,0,0,0.35);color:inherit;font:inherit;";
      privyForm = el("div");
      privyForm.append(emailInput);

      const privyBtn = button("Use a temporary session wallet (test play only)", () => {
        const provider = createPrivyEmbeddedProvider({
          email: emailInput.value.trim(),
          appId: config?.privyAppId || null,
          chainId: config?.chainId || 999,
          rpcUrl: config?.rpcUrl || "https://rpc.hyperliquid.xyz/evm",
        });
        return connectWallet(feedback, privyBtn, provider, {
          providerType: provider.isEphemeral ? "session-ephemeral" : "privy-embedded",
          privyUserId: provider.privyUserId,
          email: provider.email,
        });
      });
      const extBtn = button("Link Browser Extension Wallet", () =>
        connectWallet(feedback, extBtn, window.ethereum, {
          providerType: window.ethereum?.isPrivy ? "privy-external" : "injected",
        }),
      );
      actions.append(privyBtn, extBtn);
    }
    const ticketIds =
      status.recentTicketRoundIds ||
      (status.latestTicketRoundId ? [status.latestTicketRoundId] : []);
    const providerLabel = wallet.address
      ? wallet.providerType === "session-ephemeral"
        ? "Temporary session wallet (no funds, no prizes)"
        : wallet.providerType === "privy-embedded"
        ? "Privy Embedded Wallet"
        : wallet.providerType === "privy-external"
          ? "Privy External Wallet"
          : "Browser Extension Wallet"
      : "Browser wallet (EIP-1193) or temporary session wallet";
    target.replaceWith(
      paragraph(
        "Link a browser wallet to enter the weekly USDC draw and connect with Papertrade. A temporary session wallet is for test play only: its key lives in this tab, is discarded on reload, cannot enter the draw and must never be sent funds.",
      ),
      fields([
        ["Wallet", wallet.address ? compact(wallet.address) : "Unlinked"],
        ["Provider", providerLabel],
        ...(wallet.email ? [["Label (unverified)", wallet.email]] : []),
        ...(wallet.privyUserId ? [["Privy ID", wallet.privyUserId]] : []),
        [
          "Network",
          Number.isFinite(status.chainId || config?.chainId)
            ? "HyperEVM · " + (status.chainId || config?.chainId)
            : "HyperEVM · 999",
        ],
      ]),
      ...(privyForm ? [privyForm] : []),
      actions,
      feedback,
      ...(wallet.address
        ? [
            walletAccount(),
            ...(ticketIds.length ? [previousPapertradeTickets(ticketIds)] : []),
          ]
        : []),
    );
  } catch (error) {
    target.textContent = error.message;
  }
}
function walletAccount() {
  const container = el("div");
  const status = el("p", undefined, "feedback");
  status.setAttribute("role", "status");
  const action = button("Load Papertrade activity", async () => {
    action.disabled = true;
    status.textContent = "Loading wallet activity…";
    try {
      const data = await request("protocol/account");
      const trades = Array.isArray(data.trades) ? data.trades : [];
      const positions = Array.isArray(data.positions) ? data.positions : [];
      status.replaceChildren(
        el(
          "p",
          `${positions.length} positions · ${trades.length} trades returned`,
        ),
        ...(positions.length
          ? [
              table(
                ["Open position", "Side", "Leverage", "Manage"],
                positions
                  .slice(0, 8)
                  .map((position) => [
                    position.symbol || `Position ${position.positionId}`,
                    typeof position.isLong === "boolean"
                      ? position.isLong
                        ? "Long"
                        : "Short"
                      : "—",
                    position.leverage == null ? "—" : `${position.leverage}×`,
                    link(
                      "Manage in Papertrade",
                      position.recoveryUrl || btcExchangeUrl,
                    ),
                  ]),
              ),
            ]
          : []),
        ...(trades.length
          ? [
              table(
                ["Asset", "Side", "Lev.", "Transaction"],
                trades
                  .slice(0, 8)
                  .map((trade) => [
                    trade.symbol,
                    typeof trade.isLong === "boolean"
                      ? trade.isLong
                        ? "Long"
                        : "Short"
                      : "—",
                    trade.leverage == null ? "—" : `${trade.leverage}×`,
                    compact(trade.txHash),
                  ]),
              ),
            ]
          : []),
      );
    } catch (error) {
      status.textContent = error.message;
    } finally {
      action.disabled = false;
    }
  });
  container.append(action, status);
  return container;
}
const btcExchangeUrl = "https://exchange.papertrade.xyz/trade/btc";
function previousPapertradeTickets(ids) {
  const details = el("details", undefined, "native-trade");
  const summary = el("summary", "Earlier Papertrade tickets");
  const panel = el("div");
  const refresh = (id) => panel.replaceChildren(roundTicket({ id }));
  details.append(summary);
  if (ids.length > 1) {
    const select = el("select");
    select.id = "ticket-history";
    ids.forEach((id, index) => {
      const option = el(
        "option",
        index === 0 ? "Latest ticket" : "Earlier ticket " + index,
      );
      option.value = id;
      select.append(option);
    });
    const label = el("label", "Ticket");
    label.htmlFor = select.id;
    select.addEventListener("change", () => refresh(select.value));
    const row = el("div", undefined, "ticket-selection");
    row.append(label, select);
    details.append(row);
  }
  details.append(panel);
  details.addEventListener("toggle", () => {
    if (details.open && !panel.hasChildNodes()) refresh(ids[0]);
  });
  return details;
}
function paperAmount(raw) {
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
  const padded = raw.padStart(19, "0");
  const whole = padded.slice(0, -18);
  const fraction = padded.slice(-18).replace(/0+$/, "");
  return `${whole}${fraction ? "." + fraction : ""} PAPER`;
}
function roundTicket(round) {
  const profile = state.profileVersion;
  const container = el("section", undefined, "ticket");
  const ticketOutput = el("div");
  const fallback = link("Manage exposure in Papertrade ↗", btcExchangeUrl);
  if (fallback) ticketOutput.append(fallback);
  const status = el("div", undefined, "feedback");
  status.setAttribute("role", "status");
  const form = el("form", undefined, "verify-form");
  const hash = el("input");
  hash.id = "tx-hash";
  hash.placeholder = "0x…";
  hash.required = true;
  hash.pattern = "0x[a-fA-F0-9]{64}";
  hash.autocomplete = "off";
  hash.spellcheck = false;
  const label = el("label", "Close transaction hash", "form-label");
  label.htmlFor = hash.id;
  const position = el("input");
  position.id = "position-id";
  position.inputMode = "numeric";
  position.pattern = "[0-9]+";
  const idLabel = el("label", "Position ID (optional)", "form-label");
  idLabel.htmlFor = position.id;
  const verify = el("button", "Verify receipt", "subtle");
  verify.type = "submit";
  form.hidden = true;
  form.append(label, hash, idLabel, position, verify);
  function renderReceipt(receipt) {
    if (profile !== state.profileVersion || round.id !== state.tradeRoundId)
      return;
    const tx = transactionLink(receipt.transactionHash);
    status.replaceChildren(
      el("p", "Papertrade close verified."),
      fields([
        ["Position ID", receipt.positionId],
        ["Close", secondsText(receipt.closedAt)],
        ["PAPER minted", paperAmount(receipt.paperMintedRaw)],
        ["Transaction", tx],
      ]),
    );
    form.hidden = true;
    renderGame();
  }
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    verify.disabled = true;
    status.textContent = "Verifying the on-chain trade…";
    try {
      const data = await request("protocol/verify", {
        roundId: round.id,
        transactionHash: hash.value.trim(),
        ...(position.value.trim() ? { positionId: position.value.trim() } : {}),
      });
      if (!data.receipt)
        throw new Error("The arcade did not return a verified receipt.");
      renderReceipt(data.receipt);
    } catch (error) {
      status.textContent = error.message;
    } finally {
      verify.disabled = false;
    }
  });
  function renderTicket(data) {
    const { ticket, receipt } = data;
    if (
      !ticket ||
      profile !== state.profileVersion ||
      round.id !== state.tradeRoundId
    )
      return false;
    const trade = `${ticket.asset.toUpperCase()} ${ticket.direction === "up" ? "Long" : "Short"} ${ticket.leverage}×`;
    const exchange = link(
      "Manage in Papertrade",
      ticket.recoveryUrl || btcExchangeUrl,
    );
    ticketOutput.replaceChildren(
      fields([
        ["Trade", trade],
        [
          "Open window",
          `${secondsText(ticket.openedAfter)} to ${secondsText(ticket.openBy)}`,
        ],
        [
          "Close window",
          `${secondsText(ticket.closeAfter)} to ${secondsText(ticket.closeBy)}`,
        ],
      ]),
      ...(exchange ? [exchange] : []),
    );
    status.textContent = "";
    if (exchange) exchange.className = "papertrade-handoff";
    action.hidden = true;
    if (receipt) renderReceipt(receipt);
    else form.hidden = false;
    return true;
  }
  async function loadTicket() {
    action.disabled = true;
    status.textContent = "Checking ticket…";
    try {
      const data = await request(
        `protocol/ticket?roundId=${encodeURIComponent(round.id)}`,
      );
      if (!renderTicket(data))
        status.textContent = "No ticket was issued for this round.";
    } catch (error) {
      status.textContent = error.message;
    } finally {
      action.disabled = false;
    }
  }
  const action = button("Reload trade ticket", loadTicket);
  container.append(
    action,
    ticketOutput,
    el(
      "p",
      "Automatic liquidation can qualify during the ticket. Voluntary closes qualify during the close window.",
    ),
    form,
    status,
  );
  void loadTicket();
  return container;
}
document.querySelectorAll("[data-view]").forEach((tab) =>
  tab.addEventListener("click", () => {
    document.querySelectorAll("[data-view]").forEach((button) => {
      const selected = button === tab;
      if (selected) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
      $(`view-${button.dataset.view}`).hidden = !selected;
    });
    if (tab.dataset.view === "treasury") loadTreasury();
    if (tab.dataset.view === "play") renderMarket();
  }),
);
$("wallet-button").addEventListener("click", openWallet);
$("spin").addEventListener("click", spin);
$("stake-input").addEventListener("input", () => {
  if (state.notice) {
    state.notice = "";
    renderGame();
  } else {
    renderStakeControls();
  }
});
$("stake-form").addEventListener("submit", approveTrade);
$("cancel-approval").addEventListener("click", cancelApproval);
$("refill").addEventListener("click", refill);
const lever = $("lever");
let gripY = null;
lever.addEventListener("pointerdown", (event) => {
  if (lever.disabled || !event.isPrimary || event.button !== 0) return;
  gripY = event.clientY;
  lever.setPointerCapture(event.pointerId);
});
lever.addEventListener("pointermove", (event) => {
  if (gripY === null || !lever.hasPointerCapture(event.pointerId)) return;
  const distance = Math.max(
    0,
    Math.min(event.clientY - gripY, lever.clientHeight * 0.43),
  );
  lever.style.setProperty("--grip-travel", distance + "px");
});
lever.addEventListener("lostpointercapture", () => {
  gripY = null;
  lever.style.removeProperty("--grip-travel");
});
lever.addEventListener("click", spin);
new ResizeObserver(renderMarket).observe($("chart"));

async function refreshCabinetPot() {
  try {
    const data = await request("draw");
    $("cabinet-pot").textContent =
      typeof data.prizeUsdc === "string" ? usdc(data.prizeUsdc) : "Unavailable";
    if (data.weekEnd) $("week-reset").textContent = dateText(data.weekEnd);
  } catch {
    $("cabinet-pot").textContent = "Unavailable";
  }
}

async function loadMarketHistory() {
  try {
    const history = await request("game/market");
    const minutes = (history.btc || [])
      .map((point) => ({ t: timeValue(point.time), value: point.price }))
      .filter(
        (point) => Number.isFinite(point.t) && Number.isFinite(point.value),
      );
    state.chartPoints = [
      ...new Map(
        [...minutes, ...state.chartPoints].map((point) => [point.t, point]),
      ).values(),
    ]
      .sort((first, second) => first.t - second.t)
      .slice(-180);
    renderMarket();
  } catch {
    // Keep the last published series visible when history is unavailable.
  }
}
const sessionReady = request("wallet")
  .then((wallet) => setWallet(wallet.address))
  .catch(() => {});
await sessionReady;
refreshGame();
loadMarketHistory();
refreshCabinetPot();
setInterval(refreshGame, 3500);
setInterval(loadMarketHistory, 60000);
setInterval(refreshCabinetPot, 60000);
