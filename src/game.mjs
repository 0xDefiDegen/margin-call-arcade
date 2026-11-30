import {
  fetchCandle, MARKET_SOURCE, MINUTE, PAPER_MARKET_SOURCE, PAPER_SETTLEMENT_SOURCE, paperBoundaryQuote,
  paperChartHistory, paperLiveQuote, paperMarketRegistry,
} from './market.mjs';
import {
  ALGORITHM, PAPER_ALGORITHM, drawRound, MARKET_TIMEOUT, MAX_LEVERAGE, POINT_SCALE, randomSeed,
  seedHash, settlePaperRound, settleRound, STAKE_POINTS, START_POINTS, WAIT_FOR_CANDLE, WEEK,
  WEEK_LIMIT, weekStart,
} from './game-rules.mjs';

const START_UNITS = START_POINTS * POINT_SCALE;
const STAKE_UNITS = STAKE_POINTS * POINT_SCALE;
const KEY = /^[a-zA-Z0-9_-]{8,128}$/;
const HASH = /^[a-f0-9]{64}$/;
const RULES = {
  startPoints: START_POINTS,
  startingPoints: START_POINTS,
  stakePoints: STAKE_POINTS,
  maxLeverage: MAX_LEVERAGE,
  weeklyRoundLimit: WEEK_LIMIT,
  roundDurationMs: MINUTE,
  candleWaitMs: WAIT_FOR_CANDLE,
  marketTimeoutMs: MARKET_TIMEOUT,
  asset: 'BTC',
  ruleVersion: 2,
  settlement: PAPER_ALGORITHM.settlement,
  timeout: 'If an exact published boundary bucket remains unavailable five minutes after close, the round can be voided. Voids release the reserved points and do not count towards the weekly limit.',
};
const ROUND_WITH_CANDLE = `SELECT r.*, c.candle, e.quote AS entry_quote, q.quote AS close_quote FROM game_rounds r
  LEFT JOIN game_candles c ON r.rule_version = 1 AND r.asset = c.asset AND r.entry_at = c.entry_at
  LEFT JOIN game_oracle_quotes e ON r.rule_version = 2 AND r.entry_at = e.boundary_at
  LEFT JOIN game_oracle_quotes q ON r.rule_version = 2 AND r.close_at = q.boundary_at`;

function pricing(row) {
  const finished = row.status !== 'pending' && row.status !== 'void';
  return {
    candle: row.rule_version === 1 && finished ? JSON.parse(row.candle) : null,
    oracle: row.rule_version === 2 ? {
      entry: JSON.parse(row.entry_quote),
      close: finished ? JSON.parse(row.close_quote) : null,
    } : null,
  };
}

function response(body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

function error(error, message, status) {
  return response({ error, message }, status);
}

function roundView(row) {
  if (!row) return null;
  const { candle, oracle } = pricing(row);
  return {
    id: row.id,
    requestId: row.request_id,
    commitment: row.commitment,
    clientNonce: row.client_nonce,
    mode: 'ranked',
    ruleVersion: row.rule_version,
    asset: row.asset,
    direction: row.direction,
    leverage: row.leverage,
    maxLeverage: row.max_leverage,
    status: row.status,
    createdAt: row.created_at,
    entryAt: row.entry_at,
    closeAt: row.close_at,
    settledAt: row.settled_at,
    entryPrice: candle ? Number(candle.o) : oracle?.entry ? Number(oracle.entry.price) : null,
    closePrice: candle ? Number(candle.c) : oracle?.close ? Number(oracle.close.price) : null,
    liquidationPrice: row.liquidation_price,
    pnlPoints: row.pnl_units === null ? null : row.pnl_units / POINT_SCALE,
    stakePoints: STAKE_POINTS,
    reason: row.reason,
  };
}

function activeRound(db, playerId) {
  return db.prepare(`${ROUND_WITH_CANDLE} WHERE r.player_id = ? AND r.status = 'pending'`).bind(playerId).first();
}

function requestedRound(db, playerId, requestId) {
  return db.prepare(`${ROUND_WITH_CANDLE} WHERE r.player_id = ? AND r.request_id = ?`).bind(playerId, requestId).first();
}

async function getCommitment(db, playerId) {
  const existing = await db.prepare(`SELECT * FROM game_paper_commitments c WHERE player_id = ?
    AND NOT EXISTS (SELECT 1 FROM game_rounds WHERE commitment = c.commitment)`).bind(playerId).first();
  if (existing) return existing;
  const seed = randomSeed();
  const commitment = await seedHash(seed);
  await db.prepare(`INSERT INTO game_paper_commitments (player_id, seed, commitment)
    VALUES (?, ?, ?)
    ON CONFLICT (player_id) DO UPDATE SET seed = excluded.seed, commitment = excluded.commitment
    WHERE EXISTS (SELECT 1 FROM game_rounds WHERE commitment = game_paper_commitments.commitment)`)
    .bind(playerId, seed, commitment).run();
  return db.prepare('SELECT * FROM game_paper_commitments WHERE player_id = ?').bind(playerId).first();
}

async function currentCandle(db, asset, entryAt, encoded) {
  if (encoded) return JSON.parse(encoded);
  const fresh = await fetchCandle(asset, entryAt);
  if (!fresh) return null;
  await db.prepare('INSERT OR IGNORE INTO game_candles VALUES (?, ?, ?)')
    .bind(asset, entryAt, JSON.stringify(fresh)).run();
  const stored = await db.prepare('SELECT candle FROM game_candles WHERE asset = ? AND entry_at = ?')
    .bind(asset, entryAt).first();
  return JSON.parse(stored.candle);
}

const pendingQuotes = new WeakMap();
async function currentQuote(db, boundaryAt, encoded) {
  if (encoded) return JSON.parse(encoded);
  let loads = pendingQuotes.get(db);
  if (!loads) {
    loads = new Map();
    pendingQuotes.set(db, loads);
  }
  if (!loads.has(boundaryAt)) loads.set(boundaryAt, (async () => {
    const read = db.prepare('SELECT quote FROM game_oracle_quotes WHERE boundary_at = ?').bind(boundaryAt);
    const existing = await read.first();
    if (existing) return JSON.parse(existing.quote);
    const fresh = await paperBoundaryQuote(boundaryAt);
    if (!fresh) return null;
    await db.prepare('INSERT OR IGNORE INTO game_oracle_quotes VALUES (?, ?)')
      .bind(boundaryAt, JSON.stringify(fresh)).run();
    return JSON.parse((await read.first()).quote);
  })());
  try {
    return await loads.get(boundaryAt);
  } finally {
    loads.delete(boundaryAt);
  }
}

async function settleGroup(db, rounds, now) {
  const first = rounds[0];
  const legacy = first.rule_version === 1;
  const candle = legacy ? await currentCandle(db, first.asset, first.entry_at, first.candle) : null;
  const entry = legacy ? null : await currentQuote(db, first.entry_at, first.entry_quote);
  const close = entry ? await currentQuote(db, first.close_at, first.close_quote) : null;
  const available = legacy ? !!candle : !!(entry && close);
  if (!available && now < first.close_at + MARKET_TIMEOUT) return;
  const settledAt = Math.max(now, Date.now());
  const ready = legacy
    ? 'EXISTS (SELECT 1 FROM game_candles WHERE asset = game_rounds.asset AND entry_at = game_rounds.entry_at)'
    : '(SELECT COUNT(*) FROM game_oracle_quotes WHERE boundary_at IN (game_rounds.entry_at, game_rounds.close_at)) = 2';
  const updates = rounds.map(round => {
    if (!available) {
      return db.prepare(`UPDATE game_rounds SET status = 'void', pnl_units = 0, settled_at = ?, reason = 'market_unavailable'
        WHERE id = ? AND status = 'pending' AND NOT (${ready})`).bind(settledAt, round.id);
    }
    const result = legacy ? settleRound(candle, round.direction, round.leverage)
      : settlePaperRound(entry, close, round.direction, round.leverage);
    return db.prepare(`UPDATE game_rounds SET status = ?, pnl_units = ?, settled_at = ?, liquidation_price = ?
      WHERE id = ? AND status = 'pending'`)
      .bind(result.status, result.pnlUnits, settledAt, result.liquidationPrice, round.id);
  });
  await db.batch(updates);
}

async function refreshRound(db, playerId, now) {
  const active = await activeRound(db, playerId);
  if (!active) return null;
  if (now >= active.close_at + WAIT_FOR_CANDLE) {
    await settleGroup(db, [active], now);
    return activeRound(db, playerId);
  }
  if (active.rule_version === 2 && !active.entry_quote && now >= active.entry_at + WAIT_FOR_CANDLE) {
    const quote = await currentQuote(db, active.entry_at, null);
    if (quote) return { ...active, entry_quote: JSON.stringify(quote) };
  }
  return active;
}

export async function tickGame(env, now = Date.now()) {
  const db = env.DB;
  const { results } = await db.prepare(`${ROUND_WITH_CANDLE}
    WHERE r.status = 'pending' AND r.close_at <= ? ORDER BY r.close_at LIMIT 80`)
    .bind(now - WAIT_FOR_CANDLE).all();
  const groups = new Map();
  for (const row of results) {
    const key = `${row.rule_version}:${row.asset}:${row.entry_at}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  // Keep upstream reads bounded per invocation and prioritize the oldest rounds.
  for (const group of [...groups.values()].slice(0, 8)) await settleGroup(db, group, now);
  return results.length;
}

async function liveMarket() {
  const quote = await paperLiveQuote();
  return { source: PAPER_MARKET_SOURCE, btc: quote ? Number(quote.price) : null, asOf: quote?.observedAt ?? null };
}

async function points(db, playerId, start) {
  const totals = await db.prepare(`SELECT
    COALESCE(SUM(pnl_units), 0) AS pnl,
    COUNT(CASE WHEN status = 'pending' THEN 1 END) AS reserved,
    COUNT(CASE WHEN status NOT IN ('pending', 'void') THEN 1 END) AS played
    FROM game_rounds WHERE player_id = ? AND week_start = ?`).bind(playerId, start).first();
  return { balancePoints: (START_UNITS + totals.pnl - totals.reserved * STAKE_UNITS) / POINT_SCALE, roundsPlayed: totals.played };
}

async function state(db, playerId) {
  const active = await refreshRound(db, playerId, Date.now());
  const week = weekStart(Date.now());
  const [commitment, score, recent, market] = await Promise.all([
    getCommitment(db, playerId),
    points(db, playerId, week),
    db.prepare(`${ROUND_WITH_CANDLE} WHERE r.player_id = ? AND r.status <> 'pending'
      ORDER BY r.created_at DESC LIMIT 15`).bind(playerId).all(),
    liveMarket(),
  ]);
  return response({
    serverTime: Date.now(), commitment: commitment.commitment, ...score,
    activeRound: roundView(active), recentRounds: recent.results.map(roundView), market, rules: RULES,
    weekStart: week, weekEnd: week + WEEK,
  });
}

async function spinResult(db, playerId, round) {
  const [next, score] = await Promise.all([
    getCommitment(db, playerId),
    points(db, playerId, round.week_start),
  ]);
  return response({ round: roundView(round), commitment: next.commitment, ...score, serverTime: Date.now() });
}

async function spin(request, db, playerId) {
  if (Number(request.headers.get('Content-Length')) > 4096) {
    return error('invalid_spin', 'The spin request is too large.', 413);
  }
  const raw = await request.text();
  if (raw.length > 4096) return error('invalid_spin', 'The spin request is too large.', 413);
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return error('invalid_spin', 'Send a JSON spin request.', 400);
  }
  const { requestId, commitment, clientNonce, maxLeverage } = payload ?? {};
  if (typeof commitment !== 'string' || !HASH.test(commitment) ||
      typeof requestId !== 'string' || !KEY.test(requestId) ||
      typeof clientNonce !== 'string' || !KEY.test(clientNonce) ||
      !Number.isInteger(maxLeverage) || maxLeverage < 1 || maxLeverage > MAX_LEVERAGE) {
    return error('invalid_spin', 'Send the commitment, unique request ID, client nonce and a valid maximum leverage.', 400);
  }
  function replay(round) {
    if (round.commitment !== commitment || round.client_nonce !== clientNonce || round.max_leverage !== maxLeverage) {
      return error('request_conflict', 'That request ID was already used with different settings.', 409);
    }
    return spinResult(db, playerId, round);
  }
  const duplicate = await requestedRound(db, playerId, requestId);
  if (duplicate) return replay(duplicate);
  const pending = await refreshRound(db, playerId, Date.now());
  if (pending) {
    if (pending.request_id === requestId) return replay(pending);
    return error('round_active', 'Wait for the current round to settle.', 409);
  }
  const committed = await db.prepare('SELECT seed FROM game_paper_commitments WHERE player_id = ? AND commitment = ?')
    .bind(playerId, commitment).first();
  if (!committed) {
    const concurrent = await requestedRound(db, playerId, requestId);
    if (concurrent) return replay(concurrent);
    return error('commitment_expired', 'Refresh the game to get the current commitment.', 409);
  }
  const [registry, quote] = await Promise.all([paperMarketRegistry(maxLeverage), paperLiveQuote()]);
  if (!registry || !quote || Math.abs(quote.blockNumber - registry.indexedThroughBlock) > 120) {
    const concurrent = await requestedRound(db, playerId, requestId);
    if (concurrent) return replay(concurrent);
    return error('market_unavailable', 'Papertrade BTC execution pricing or market permissions are unavailable.', 503);
  }
  const now = Date.now();
  const entryAt = (Math.floor(now / MINUTE) + 1) * MINUTE;
  const closeAt = entryAt + MINUTE;
  const start = weekStart(closeAt);
  if (start !== weekStart(now)) return error('week_closing', 'The next UTC week must start before a new ranked round can fit.', 409);
  const result = await drawRound(committed.seed, requestId, clientNonce, maxLeverage, entryAt, PAPER_ALGORITHM);
  // Admission, point reservation and commitment consumption occur in one write.
  await db.prepare(`INSERT OR IGNORE INTO game_rounds (
    id, player_id, request_id, commitment, seed, digest, client_nonce, max_leverage, asset, direction, leverage,
    created_at, entry_at, close_at, week_start, rule_version
  )
    SELECT ?, c.player_id, ?, c.commitment, c.seed, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2
    FROM game_paper_commitments c WHERE c.player_id = ? AND c.commitment = ?
      AND CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) < ?
      AND (SELECT COUNT(*) FROM game_rounds WHERE player_id = c.player_id AND week_start = ? AND status <> 'void') < ?
      AND (? + COALESCE((SELECT SUM(pnl_units) FROM game_rounds WHERE player_id = c.player_id AND week_start = ?), 0)) >= ?`)
    .bind(crypto.randomUUID(), requestId, result.digest, clientNonce, maxLeverage, result.asset, result.direction, result.leverage,
      now, entryAt, closeAt, start, playerId, commitment, entryAt - 5, start, WEEK_LIMIT, START_UNITS, start, STAKE_UNITS).run();
  const recorded = await requestedRound(db, playerId, requestId);
  if (recorded) return replay(recorded);
  if (await activeRound(db, playerId)) return error('round_active', 'Wait for the current round to settle.', 409);
  const score = await points(db, playerId, start);
  if (score.roundsPlayed >= WEEK_LIMIT) return error('weekly_limit', 'You have used this week’s ranked predictions.', 409);
  if (score.balancePoints < STAKE_POINTS) return error('insufficient_points', 'You need 100 ranking points for a spin.', 409);
  return error('spin_retry', 'The spin could not be admitted. Refresh and try again.', 409);
}

async function leaderboard(db, playerId) {
  const week = weekStart(Date.now());
  const ranked = `WITH ranked AS (
    SELECT player_id, ? + SUM(pnl_units) AS score, COUNT(*) AS played,
      COUNT(CASE WHEN status = 'won' THEN 1 END) AS wins,
      RANK() OVER (ORDER BY SUM(pnl_units) DESC) AS rank
    FROM game_rounds WHERE week_start = ? AND status NOT IN ('pending', 'void')
    GROUP BY player_id
  ) SELECT * FROM ranked`;
  const [top, own] = await Promise.all([
    db.prepare(`${ranked} ORDER BY rank, player_id LIMIT 25`).bind(START_UNITS, week).all(),
    db.prepare(`${ranked} WHERE player_id = ?`).bind(START_UNITS, week, playerId ?? '').first(),
  ]);
  const view = row => ({ rank: row.rank, playerId: row.player_id, balancePoints: row.score / POINT_SCALE, roundsPlayed: row.played, wins: row.wins });
  return response({ weekStart: week, weekEnd: week + WEEK, entries: top.results.map(view), you: own ? view(own) : null });
}

async function proof(db, id) {
  if (!id || !KEY.test(id)) return error('invalid_round', 'Provide a round ID.', 400);
  let row = await db.prepare(`${ROUND_WITH_CANDLE} WHERE r.id = ?`).bind(id).first();
  if (!row) return error('round_missing', 'Round not found.', 404);
  const now = Date.now();
  if (row.status === 'pending' && now >= row.close_at + WAIT_FOR_CANDLE) {
    await settleGroup(db, [row], now);
    row = await db.prepare(`${ROUND_WITH_CANDLE} WHERE r.id = ?`).bind(id).first();
  }
  const { candle, oracle } = pricing(row);
  return response({
    round: roundView(row),
    serverSeed: row.seed,
    digest: row.digest,
    algorithm: row.rule_version === 1 ? ALGORITHM : PAPER_ALGORITHM,
    candle,
    oracle,
    source: row.rule_version === 1 ? MARKET_SOURCE : PAPER_SETTLEMENT_SOURCE,
  });
}

export async function gameApi(request, env, playerId, url = new URL(request.url)) {
  const action = url.pathname.slice('/api/game/'.length);
  const method = action === 'spin' ? 'POST' : 'GET';
  if (!['state', 'spin', 'leaderboard', 'proof', 'market'].includes(action)) return error('not_found', 'Game endpoint not found.', 404);
  if (request.method !== method) return error('method_not_allowed', `Use ${method} for this endpoint.`, 405);
  if ((action === 'state' || action === 'spin') && !playerId) return error('sign_in_required', 'Start a player session first.', 401);
  try {
    switch (action) {
      case 'state': return await state(env.DB, playerId);
      case 'spin': return await spin(request, env.DB, playerId);
      case 'leaderboard': return await leaderboard(env.DB, playerId);
      case 'market': return response(await paperChartHistory());
      case 'proof': return await proof(env.DB, url.searchParams.get('id'));
    }
  } catch {
    return error('game_unavailable', 'The game is temporarily unavailable. Try again.', 503);
  }
}
