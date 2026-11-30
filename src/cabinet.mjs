const UNIT = 1_000_000;
const PRICE_UNIT = 100_000_000;
const START_BALANCE = 1000 * UNIT;
const MIN_STAKE = 10 * UNIT;
const REFILL_BELOW = MIN_STAKE;
const RANDOM_SPACE = 2 ** 32;
const MIN_PROFIT = 50;
const MAX_PROFIT = 1000;
const APPROVAL_LIFE = 10 * 60_000;
const BUCKET = 125;
const TILE = 60_000;
const PUBLICATION_LAG = 1000;
const FEED = 'https://exchange.papertrade.xyz/query/markets/0/price-history';
const SOURCE = 'Papertrade BTC price history';
const REGISTRY = 'https://exchange.papertrade.xyz/state/trading';
const DUE = "status IN ('entering','open')";
const ID = /^[a-zA-Z0-9_-]{8,100}$/;

const json = (value, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
const error = (message, status) => json({ error: message }, status);

function scaled(value, digits) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const match = new RegExp('^(0|[1-9]\\d*)(?:\\.(\\d{1,' + digits + '}))?$').exec(String(value));
  if (!match) return null;
  const result = Number(match[1] + (match[2] ?? '').padEnd(digits, '0'));
  return Number.isSafeInteger(result) && result > 0 ? result : null;
}

function uniform(size) {
  const sample = new Uint32Array(1);
  const limit = RANDOM_SPACE - (RANDOM_SPACE % size);
  do { crypto.getRandomValues(sample); } while (sample[0] >= limit);
  return sample[0] % size;
}

function tileStart(at) {
  return Math.floor(at / TILE) * TILE;
}

async function marketLeverages() {
  try {
    const response = await fetch(REGISTRY, {
      headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
      redirect: 'manual', signal: AbortSignal.timeout(2800),
    });
    if (!response.ok) return null;
    const state = await response.json();
    const markets = state.instruments?.filter(row => Array.isArray(row) && row[0] === 0);
    const btc = markets?.[0];
    const blocked = state.intakeControls === undefined ? [] : state.intakeControls?.[2];
    if (state.schemaVersion !== 1 || state.exchange !== 'next' || state.tradingPaused !== false ||
        !Number.isSafeInteger(state.indexedThroughBlock) || state.indexedThroughBlock <= 0 ||
        markets?.length !== 1 || btc[1] !== 'BTC' || btc[2] !== 0 || btc[3] !== '10' ||
        btc[4] !== true || !btc.slice(5, 9).every(flag => flag === false) ||
        !Array.isArray(blocked) || blocked.some(action => typeof action !== 'string' || action === 'openPosition') ||
        ![state.minimumLeverage, state.maximumLeverage, btc[14]].every(value =>
          Number.isInteger(value) && value >= 0 && value < RANDOM_SPACE)) return null;
    const minLeverage = Math.max(1, state.minimumLeverage);
    const maxLeverage = Math.min(state.maximumLeverage, btc[14]);
    if (maxLeverage < minLeverage || maxLeverage <= MAX_PROFIT / 100) return null;
    return { minLeverage, maxLeverage };
  } catch {
    return null;
  }
}

async function observations(start, now) {
  try {
    const end = start + TILE;
    const queryUrl = FEED + '?' + new URLSearchParams({
      fromMs: String(start), intervalMs: String(BUCKET), toMs: String(end),
    });
    const response = await fetch(queryUrl, { redirect: 'manual', signal: AbortSignal.timeout(2800) });
    if (!response.ok) return null;
    const { series, aggregation, fromMs, toMs, intervalMs, baseTimeMs, coverage, source,
      timeOffsetsMs: offsets, columns, gapIndices } = await response.json();
    if (series !== 'market:0' || aggregation !== 'last' || fromMs !== start || toMs !== end ||
        intervalMs !== BUCKET || !Number.isSafeInteger(baseTimeMs) || !Number.isSafeInteger(source?.asOfMs) ||
        source.asOfMs > Math.max(now, Date.now()) || typeof source.revision !== 'string' ||
        typeof source.generation !== 'string' || !/^[\w-]{1,128}$/.test(source.revision) ||
        !/^[\w-]{1,128}$/.test(source.generation) ||
        !Number.isSafeInteger(coverage?.availableFromMs) || !Number.isSafeInteger(coverage?.availableToMs) ||
        coverage.availableFromMs < start || coverage.availableToMs > end ||
        coverage.availableFromMs > coverage.availableToMs ||
        !Array.isArray(offsets) || offsets.length > TILE / BUCKET ||
        !Array.isArray(columns?.price) || columns.price.length !== offsets.length ||
        !Array.isArray(gapIndices) || !gapIndices.every(i => Number.isInteger(i) && i >= 0 && i <= offsets.length)) return null;
    const rows = new Map();
    const gaps = new Set(gapIndices);
    for (const [index, offset] of offsets.entries()) {
      const at = baseTimeMs + offset;
      if (!Number.isSafeInteger(offset) || offset < 0 || (index && offset <= offsets[index - 1]) ||
          !Number.isSafeInteger(at) || at < start || at >= end || at % BUCKET !== 0) return null;
      const value = columns.price[index];
      const priceUnits = typeof value === 'number' ? scaled(value, 8) : null;
      if (!priceUnits || gaps.has(index) || at < coverage.availableFromMs || at + BUCKET > coverage.availableToMs ||
          at + BUCKET > source.asOfMs + 1 || at + BUCKET > now - PUBLICATION_LAG) continue;
      rows.set(at, { priceUnits, queryUrl, bucketStart: at, bucketEnd: at + BUCKET,
        bucketIndex: index, price: priceUnits / PRICE_UNIT,
        source: { asOfMs: source.asOfMs, revision: source.revision, generation: source.generation } });
    }
    return rows;
  } catch {
    return null;
  }
}

function boundaries(row) {
  const entry = BigInt(row.entry_price_units);
  const leverage = BigInt(row.leverage);
  const scale = 100n * leverage;
  const profit = BigInt(row.take_profit_pct);
  const ceil = (number, divisor) => (number + divisor - 1n) / divisor;
  if (row.direction === 'up') {
    return { target: ceil(entry * (scale + profit), scale), liquidation: entry * (leverage - 1n) / leverage };
  }
  return { target: entry * (scale - profit) / scale, liquidation: ceil(entry * (leverage + 1n), leverage) };
}

function closeAt(direction, { target, liquidation }, priceUnits) {
  const price = BigInt(priceUnits);
  if (direction === 'up') return price <= liquidation ? 'liquidated' : price >= target ? 'won' : null;
  return price >= liquidation ? 'liquidated' : price <= target ? 'won' : null;
}

async function advance(db, row, now, getTile) {
  let cursor = row.cursor_at;
  if (cursor + BUCKET > now - PUBLICATION_LAG) return;
  const sample = (at) => getTile(tileStart(at)).then(tile => tile?.get(at));
  if (row.status === 'entering') {
    const entry = await sample(cursor);
    if (!entry) {
      await db.prepare("UPDATE cabinet_test_positions SET checked_at=? WHERE id=? AND status='entering' AND checked_at<=?")
        .bind(now, row.id, now).run();
      return;
    }
    row = await db.prepare(`UPDATE cabinet_test_positions SET status='open',entry_price_units=?,entry_observation=?,cursor_at=?,checked_at=?
      WHERE id=? AND status='entering' AND cursor_at=? RETURNING *`)
      .bind(entry.priceUnits, JSON.stringify(entry), cursor + BUCKET, now, row.id, cursor).first();
    if (!row) return;
    cursor = row.cursor_at;
  }
  // A cursor advances only over observed buckets. A missing bucket can still be published later.
  let status, exit;
  const originalCursor = cursor;
  const stop = Math.min(now - PUBLICATION_LAG, tileStart(cursor) + 8 * TILE);
  const thresholds = boundaries(row);
  while (!exit && cursor + BUCKET <= stop) {
    const start = tileStart(cursor);
    const tile = await getTile(start);
    const tileEnd = Math.min(start + TILE, stop);
    for (; cursor + BUCKET <= tileEnd; cursor += BUCKET) {
      const observation = tile?.get(cursor);
      if (!observation) break;
      status = closeAt(row.direction, thresholds, observation.priceUnits);
      if (status) { exit = observation; cursor += BUCKET; break; }
    }
    if (cursor < tileEnd) break;
  }
  if (exit) {
    const payout = status === 'won'
      ? Number(BigInt(row.stake_micros) * BigInt(100 + row.take_profit_pct) / 100n) : 0;
    await db.prepare(`UPDATE cabinet_test_positions SET status=?,payout_micros=?,exit_price_units=?,exit_observation=?,
      closed_at=?,cursor_at=?,checked_at=? WHERE id=? AND status='open' AND cursor_at=?`)
      .bind(status, payout, exit.priceUnits, JSON.stringify(exit), exit.bucketEnd, cursor, now, row.id, originalCursor).run();
  } else {
    await db.prepare(`UPDATE cabinet_test_positions SET cursor_at=?,checked_at=MAX(checked_at,?)
      WHERE id=? AND status='open' AND cursor_at=?`).bind(cursor, now, row.id, originalCursor).run();
  }
}

function feedCache(now) {
  const tiles = new Map();
  return start => {
    if (!tiles.has(start)) {
      if (tiles.size >= 8) return Promise.resolve(null);
      tiles.set(start, observations(start, now));
    }
    return tiles.get(start);
  };
}

async function expire(db, now, playerId) {
  const condition = playerId ? ' AND player_id=?' : '';
  await db.prepare("UPDATE cabinet_test_approvals SET status='expired' WHERE status='pending' AND expires_at<=?" + condition)
    .bind(now, ...(playerId ? [playerId] : [])).run();
}

export async function tickCabinet(env, now = Date.now()) {
  const db = env.DB;
  await expire(db, now);
  const { results } = await db.prepare(`SELECT * FROM cabinet_test_positions WHERE ${DUE} AND cursor_at<=?
    ORDER BY checked_at,cursor_at LIMIT 12`).bind(now - PUBLICATION_LAG - BUCKET).all();
  const getTile = feedCache(now);
  for (const row of results) await advance(db, row, now, getTile);
}

function approvalView(row) {
  if (!row) return null;
  return { id: row.id, stakeUsdc: row.stake_micros / UNIT, maxLeverage: row.max_leverage,
    minLeverage: row.min_leverage, status: row.status, createdAt: row.created_at, expiresAt: row.expires_at };
}

function positionView(row) {
  if (!row) return null;
  const thresholds = row.entry_price_units ? boundaries(row) : null;
  return { id: row.id, stakeUsdc: row.stake_micros / UNIT, asset: 'BTC', direction: row.direction,
    leverage: row.leverage, takeProfitPct: row.take_profit_pct, status: row.status, createdAt: row.created_at,
    entryPrice: thresholds ? row.entry_price_units / PRICE_UNIT : null,
    targetPrice: thresholds ? Number(thresholds.target) / PRICE_UNIT : null,
    liquidationPrice: thresholds ? Number(thresholds.liquidation) / PRICE_UNIT : null,
    payoutUsdc: row.payout_micros / UNIT, closedAt: row.closed_at, cursorAt: row.cursor_at,
    entryObservation: row.entry_observation ? JSON.parse(row.entry_observation) : null,
    exitObservation: row.exit_observation ? JSON.parse(row.exit_observation) : null };
}

const userApproval = (db, playerId, id) => db.prepare('SELECT * FROM cabinet_test_approvals WHERE player_id=? AND id=?')
  .bind(playerId, id).first();
const userPosition = (db, playerId, id) => db.prepare('SELECT * FROM cabinet_test_positions WHERE player_id=? AND id=?')
  .bind(playerId, id).first();
const balance = async (db, playerId) => (await db.prepare('SELECT balance_micros FROM cabinet_test_accounts WHERE player_id=?')
  .bind(playerId).first()).balance_micros / UNIT;

async function latestMarket(now, getTile = feedCache(now)) {
  const start = tileStart(now - PUBLICATION_LAG - BUCKET);
  const tile = await getTile(start);
  const previous = !tile?.size && now - start < 5000 ? await getTile(start - TILE) : null;
  const last = [...(tile?.size ? tile.values() : previous?.values() ?? [])].at(-1);
  return last && now - last.bucketEnd <= 5000 ? { source: SOURCE, price: last.price, time: last.bucketEnd } : null;
}

async function state(db, playerId, now) {
  const getTile = feedCache(now);
  const [market, registry] = await Promise.all([latestMarket(now, getTile), marketLeverages()]);
  const { results } = await db.prepare(`SELECT * FROM cabinet_test_positions WHERE player_id=? AND ${DUE}
    AND cursor_at<=? ORDER BY checked_at,cursor_at LIMIT 8`).bind(playerId, now - PUBLICATION_LAG - BUCKET).all();
  for (const row of results) await advance(db, row, now, getTile);
  const played = await db.prepare(`SELECT * FROM cabinet_test_positions WHERE player_id=?
    ORDER BY ${DUE} DESC,created_at DESC LIMIT 60`).bind(playerId).all();
  const pending = await db.prepare("SELECT * FROM cabinet_test_approvals WHERE player_id=? AND status='pending'").bind(playerId).first();
  return json({
    mode: 'test', balanceUsdc: await balance(db, playerId), approval: approvalView(pending),
    positions: played.results.map(positionView), market,
    rules: { minStakeUsdc: MIN_STAKE / UNIT, maxStakeUsdc: START_BALANCE / UNIT, stakeStepUsdc: 1, refillBelowUsdc: REFILL_BELOW / UNIT,
      refillBalanceUsdc: START_BALANCE / UNIT, minLeverage: registry?.minLeverage ?? null, maxLeverage: registry?.maxLeverage ?? null,
      minTakeProfitPct: MIN_PROFIT, maxTakeProfitPct: MAX_PROFIT, observationIntervalMs: BUCKET, source: SOURCE,
      weeklyDraw: { entriesPerLinkedWallet: 1, qualifyingAction: 'committed_spin' } },
  });
}

async function approve(db, playerId, input) {
  const stake = scaled(input.stakeUsdc, 6);
  const { requestId } = input;
  if (typeof requestId !== 'string' || !ID.test(requestId) || stake === null ||
      Object.keys(input).some(key => key !== 'requestId' && key !== 'stakeUsdc')) return error('Invalid stake or request ID.', 400);
  const find = () => db.prepare('SELECT * FROM cabinet_test_approvals WHERE player_id=? AND request_id=?').bind(playerId, requestId).first();
  const result = async (approval) => approval.stake_micros !== stake
    ? error('This request ID already belongs to a different stake.', 409)
    : json({ mode: 'test', approval: approvalView(approval), balanceUsdc: await balance(db, playerId) });
  const existing = await find();
  if (existing) return result(existing);
  if (stake < MIN_STAKE || stake > START_BALANCE || stake % UNIT !== 0) {
    return error('Choose a whole-dollar test stake from 10 to 1000 USDC.', 400);
  }
  const registry = await marketLeverages();
  if (!registry) return error('Papertrade BTC market is unavailable. No stake was reserved.', 503);
  const now = Date.now();
  await expire(db, now, playerId);
  await db.prepare(`INSERT OR IGNORE INTO cabinet_test_approvals(id,player_id,request_id,stake_micros,min_leverage,max_leverage,created_at,expires_at)
    SELECT ?,player_id,?,?,?,?,?,? FROM cabinet_test_accounts WHERE player_id=? AND balance_micros>=?`)
    .bind(crypto.randomUUID(), requestId, stake, registry.minLeverage, registry.maxLeverage, now, now + APPROVAL_LIFE, playerId, stake).run();
  const approval = await find();
  return approval ? result(approval) : error('A stake is already approved or the test balance is too low.', 409);
}

async function spin(db, playerId, id) {
  let position = await userPosition(db, playerId, id);
  if (!position) {
    const approval = await userApproval(db, playerId, id);
    if (!approval) return error('Approval not found.', 404);
    if (approval.status === 'spun') {
      position = await userPosition(db, playerId, id);
      if (position) return spinResult(db, playerId, position);
    }
    if (approval.status !== 'pending' || approval.expires_at <= Date.now()) return error('This approval cannot be spun.', 409);
    if (!await latestMarket(Date.now())) {
      position = await userPosition(db, playerId, id);
      return position ? spinResult(db, playerId, position) : error('Papertrade BTC observations are unavailable. Your approval is still reserved.', 503);
    }
    const now = Date.now();
    const start = Math.floor(now / BUCKET) * BUCKET + BUCKET;
    const direction = uniform(2) === 0 ? 'up' : 'down';
    const profit = MIN_PROFIT + uniform(MAX_PROFIT - MIN_PROFIT + 1);
    const lower = direction === 'down' ? Math.max(approval.min_leverage, Math.floor(profit / 100) + 1) : approval.min_leverage;
    const leverage = lower + uniform(approval.max_leverage - lower + 1);
    await db.prepare(`INSERT OR IGNORE INTO cabinet_test_positions(id,player_id,stake_micros,direction,leverage,take_profit_pct,
      created_at,entry_bucket,cursor_at)
      SELECT id,player_id,stake_micros,?,?,?,?,?,? FROM cabinet_test_approvals
      WHERE id=? AND player_id=? AND status='pending' AND expires_at>?`)
      .bind(direction, leverage, profit, now, start, start, id, playerId, now).run();
    position = await userPosition(db, playerId, id);
  }
  if (!position) return error('This approval cannot be spun.', 409);
  return spinResult(db, playerId, position);
}

async function spinResult(db, playerId, position) {
  return json({ mode: 'test', position: positionView(position), approval: null, balanceUsdc: await balance(db, playerId) });
}

export async function cabinetApi(request, env, auth, url = new URL(request.url)) {
  const action = url.pathname.slice('/api/cabinet/'.length);
  const expected = { state: 'GET', approve: 'POST', spin: 'POST', cancel: 'POST', refill: 'POST' };
  if (!url.pathname.startsWith('/api/cabinet/') || !Object.hasOwn(expected, action)) return error('Unknown cabinet action.', 404);
  if (request.method !== expected[action]) return error('Unsupported request method.', 405);
  const playerId = auth?.playerId;
  if (!playerId) return error('A cabinet session is required.', 401);
  const db = env.DB;
  const now = Date.now();
  await db.prepare('INSERT OR IGNORE INTO cabinet_test_accounts(player_id) VALUES (?)').bind(playerId).run();
  await expire(db, now, playerId);
  if (action === 'state') return state(db, playerId, now);
  if (action === 'refill') {
    await db.prepare(`UPDATE cabinet_test_accounts SET balance_micros=? WHERE player_id=? AND balance_micros<?
      AND NOT EXISTS (SELECT 1 FROM cabinet_test_approvals WHERE player_id=? AND status='pending')`)
      .bind(START_BALANCE, playerId, REFILL_BELOW, playerId).run();
    return json({ mode: 'test', balanceUsdc: await balance(db, playerId) });
  }
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return error('Invalid JSON request.', 400);
  if (action === 'approve') return approve(db, playerId, body);
  const id = body.approvalId;
  if (typeof id !== 'string' || !ID.test(id)) return error('Invalid approval ID.', 400);
  if (action === 'spin') return spin(db, playerId, id);
  await db.prepare("UPDATE cabinet_test_approvals SET status='cancelled' WHERE id=? AND player_id=? AND status='pending'")
    .bind(id, playerId).run();
  const approval = await userApproval(db, playerId, id);
  if (!approval) return error('Approval not found.', 404);
  if (approval.status === 'spun') return error('This approval has already been spun.', 409);
  return json({ mode: 'test', approval: null, balanceUsdc: await balance(db, playerId) });
}
