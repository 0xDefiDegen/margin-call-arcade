import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { gameApi, tickGame } from '../src/game.mjs';
import { PAPER_ALGORITHM, drawRound, settlePaperRound, settleRound, weekStart } from '../src/game-rules.mjs';
import { exactCandle, MINUTE, paperBoundaryQuote, paperMarketRegistry } from '../src/market.mjs';

function database() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/0001_game.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0007_game_oracle.sql', import.meta.url), 'utf8'));
  const wrap = (sql, values = []) => ({
    bind: (...args) => wrap(sql, args),
    first: async () => sqlite.prepare(sql).get(...values) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...values) }),
    run: async () => sqlite.prepare(sql).run(...values),
  });
  const DB = {
    prepare: wrap,
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const outcomes = [];
        for (const statement of statements) outcomes.push(await statement.run());
        sqlite.exec('COMMIT');
        return outcomes;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return { sqlite, DB };
}

const candleAt = (asset, t, prices = {}) => ({
  s: asset, i: '1m', t, T: t + MINUTE - 1, o: '100', h: '101', l: '99',
  c: '100.5', n: 20, v: '1.5', ...prices,
});

test('strict candle matching rejects unfinished-looking, wrong and inconsistent data', () => {
  const candle = candleAt('ETH', MINUTE);
  assert.deepEqual(exactCandle([candleAt('BTC', 0), candle], 'ETH', MINUTE), candle);
  assert.equal(exactCandle([candle], 'BTC', MINUTE), null);
  assert.equal(exactCandle([candle, candle], 'ETH', MINUTE), null);
  assert.equal(exactCandle([{ ...candle, T: 0 }], 'ETH', MINUTE), null);
  assert.equal(exactCandle([{ ...candle, n: 0 }], 'ETH', MINUTE), null);
  assert.equal(exactCandle([{ ...candle, c: '103' }], 'ETH', MINUTE), null);
});

test('exact threshold busts before a favourable close and returns round symmetrically', () => {
  assert.deepEqual(settleRound(candleAt('BTC', 0), 'up', 100), {
    status: 'busted', pnlUnits: -10000, liquidationPrice: 99,
  });
  assert.deepEqual(settleRound(candleAt('BTC', 0), 'down', 100), {
    status: 'busted', pnlUnits: -10000, liquidationPrice: 101,
  });
  assert.equal(settleRound(candleAt('BTC', 0, { c: '100.005' }), 'up', 1).pnlUnits, 1);
  assert.equal(settleRound(candleAt('BTC', 0, { c: '100.005' }), 'down', 1).pnlUnits, -1);
  assert.equal(settleRound(candleAt('BTC', 0, { c: '100' }), 'up', 1).status, 'push');
  assert.equal(settleRound(candleAt('BTC', 0, { c: '1000', h: '1000' }), 'up', 50).pnlUnits, 10000);
  assert.equal(new Date(weekStart(Date.parse('2026-11-22T23:59:59Z'))).toISOString(), '2026-11-16T00:00:00.000Z');
});

test('the same seed/inputs yield a reproducible HMAC including entry time and cap', async () => {
  const seed = '1f'.repeat(32);
  const args = ['sample_request', 'sample_nonce', 7, MINUTE];
  const result = await drawRound(seed, ...args);
  const digest = createHmac('sha256', Buffer.from(seed, 'hex'))
    .update(JSON.stringify(['margin-call-arcade-v1', ...args, 0])).digest();
  assert.equal(result.digest, digest.toString('hex'));
  assert.equal(result.leverage, 1 + digest.readUInt16BE(2) % 7);
  assert.equal(result.asset, digest[0] % 2 === 0 ? 'BTC' : 'ETH');
  assert.equal(result.direction, digest[1] % 2 === 0 ? 'up' : 'down');
});

function makeFeed(t, start = Math.floor(Date.now() / MINUTE) * MINUTE) {
  const feed = { start, registryUp: true, chainUp: true, candleRequests: 0, gap: false, stale: false };
  const blockNumber = time => Math.floor(time / 1000);
  const blockHash = height => '0x' + height.toString(16).padStart(64, '0');
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const latest = blockNumber(Date.now());
    if (url === 'https://exchange.papertrade.xyz/state/trading') {
      return Response.json({
        tradingPaused: !feed.registryUp, schemaVersion: 1, exchange: 'next', indexedThroughBlock: latest,
        intakeControls: [0, '1', []], maximumLeverage: 1000,
        instruments: [[0, 'BTC', 0, '10', true, false, false, false, false, null, null, null, '1', '1', 1000]],
      });
    }
    if (url.startsWith('https://exchange.papertrade.xyz/query/markets/0/price-history?')) {
      if (!feed.chainUp) return Response.json({ failed: true }, { status: 503 });
      const params = new URL(url).searchParams;
      const fromMs = Number(params.get('fromMs'));
      const toMs = Number(params.get('toMs'));
      const intervalMs = Number(params.get('intervalMs'));
      const availableToMs = Math.min(toMs, start);
      const samples = [start - 2 * MINUTE, start - MINUTE].filter(at => at >= fromMs && at < availableToMs);
      return Response.json({
        fromMs, toMs, intervalMs, baseTimeMs: fromMs, timeOffsetsMs: samples.map(at => at - fromMs),
        columns: { price: samples.map(at => at === start - 2 * MINUTE ? 100 : at === start - MINUTE ? 100.5 : 60000.5) },
        series: 'market:0', aggregation: 'last', gapIndices: feed.gap ? samples.map((_, i) => i) : [],
        coverage: { availableFromMs: fromMs, availableToMs },
        source: { asOfMs: feed.stale ? fromMs - 1 : availableToMs - 1, revision: 'revision', generation: 'generation' },
      });
    }
    const body = JSON.parse(init.body);
    if (body.type === 'candleSnapshot') {
      feed.candleRequests++;
      return Response.json([candleAt(body.req.coin, body.req.startTime)]);
    }
    if (!feed.chainUp) return Response.json({ failed: true }, { status: 503 });
    let result;
    if (body.method === 'eth_chainId') result = '0x3e7';
    if (body.method === 'eth_getBlockByNumber') {
      const tag = body.params[0];
      const height = tag === 'latest' ? latest : Number(BigInt(tag));
      result = { number: '0x' + height.toString(16), timestamp: '0x' + height.toString(16),
        hash: blockHash(height), parentHash: blockHash(height - 1) };
    }
    if (body.method === 'eth_call') {
      const [{ to, data }, block] = body.params;
      assert.equal(block, 'latest');
      const ticks = 600005;
      const packed = n => n.toString(16).padStart(64, '0');
      const oracle = '0xa9b4c7b7ca5835652d81e25739c870d49f39cc2e';
      if (to === '0x6cd5661646289fb6e65ea5c032310fded797d0a2') {
        assert.equal(data, '0x7dc0d1d0');
        result = '0x' + '0'.repeat(24) + oracle.slice(2);
      } else {
        assert.equal(to, oracle);
        assert.equal(data.slice(10), '0'.repeat(64));
        if (data.startsWith('0xc0182669')) {
          result = '0x' + packed(ticks);
        } else {
          assert.equal(data.slice(0, 10), '0x766cd255');
          result = '0x' + [ticks + 9, ticks + 10, ticks - 1, ticks + 1, 10].map(packed).join('');
        }
      }
    }
    assert.notEqual(result, undefined);
    return Response.json({ jsonrpc: '2.0', id: 1, result });
  });
  return feed;
}

test('Papertrade settlement uses only the exact completed bucket and rejects gaps, stale coverage or paused market', async t => {
  const tileDuration = 15 * MINUTE;
  const tileStart = (Math.floor(Date.now() / tileDuration) - 1) * tileDuration;
  const feed = makeFeed(t, tileStart + MINUTE);
  const boundary = feed.start - MINUTE;
  const quote = await paperBoundaryQuote(boundary);
  assert.equal(quote.boundaryAt, boundary);
  assert.equal(quote.time, boundary + 1000);
  assert.equal(quote.bucketStart, boundary);
  assert.equal(quote.bucketEnd, boundary + 1000);
  assert.equal(quote.series, 'market:0');
  assert.equal(quote.intervalMs, 1000);
  assert.equal(quote.baseTimeMs + quote.bucketOffsetMs, boundary);
  assert.equal(new URL(quote.queryUrl).searchParams.get('intervalMs'), '1000');
  assert.equal(quote.tileFromMs, boundary);
  const prior = await paperBoundaryQuote(boundary - MINUTE);
  assert.equal(prior.tileToMs, boundary);
  assert.equal(prior.price, '100');
  assert.equal(await paperBoundaryQuote(boundary - 2 * MINUTE), null);
  assert.equal(quote.price, '100.5');
  assert.equal((await paperMarketRegistry(100)).maxLeverage, 1000);
  feed.registryUp = false;
  assert.equal(await paperMarketRegistry(100), null);
  feed.gap = true;
  assert.equal(await paperBoundaryQuote(boundary), null);
  feed.gap = false;
  feed.stale = true;
  assert.equal(await paperBoundaryQuote(boundary), null);
});

test('Papertrade settles endpoint-only busts and keeps v1 draw semantics', async () => {
  const seed = '01'.repeat(32);
  const args = ['sample_request', 'sample_nonce', 20, MINUTE];
  const v2 = await drawRound(seed, ...args, PAPER_ALGORITHM);
  assert.equal(v2.asset, 'BTC');
  assert.equal(v2.digest, createHmac('sha256', Buffer.from(seed, 'hex'))
    .update(JSON.stringify([PAPER_ALGORITHM.version, ...args, 0])).digest('hex'));
  assert.equal(settlePaperRound({ price: '100.0' }, { price: '99.0' }, 'up', 100).status, 'busted');
  assert.equal(settlePaperRound({ price: '100.0' }, { price: '99.1' }, 'up', 100).status, 'lost');
});

test('ranked API admits one concurrent spin, replays safely, settles once, and voids failed feeds', async t => {
  const { sqlite, DB } = database();
  t.after(() => sqlite.close());
  const feed = makeFeed(t);

  async function call(path, player, body) {
    const req = new Request(`https://localhost/api/game/${path}`, body ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    } : {});
    const response = await gameApi(req, { DB }, player);
    return { status: response.status, body: await response.json() };
  }
  function ageRound(id, elapsed) {
    const closeAt = feed.start - elapsed * MINUTE;
    sqlite.prepare('UPDATE game_rounds SET close_at = ?, entry_at = ? WHERE id = ?')
      .run(closeAt, closeAt - MINUTE, id);
  }

  const v1Commitment = 'de'.repeat(32);
  sqlite.prepare('INSERT INTO game_commitments VALUES (?, ?, ?)').run('player-one', 'old_seed', v1Commitment);
  const state = (await call('state', 'player-one')).body;
  assert.notEqual(state.commitment, v1Commitment);
  const oldSpin = await call('spin', 'player-one', {
    requestId: 'legacy_request', commitment: v1Commitment, clientNonce: 'legacy_nonce', maxLeverage: 7,
  });
  assert.equal(oldSpin.body.error, 'commitment_expired');
  assert.equal(sqlite.prepare('SELECT commitment FROM game_commitments').get().commitment, v1Commitment);
  assert.equal(state.balancePoints, 1000);
  assert.equal(state.market.btc, 60000.5);
  assert.equal(state.activeRound, null);
  const invalid = await call('spin', 'player-one', {
    requestId: '<script>', commitment: state.commitment, clientNonce: 'theseed123', maxLeverage: 7,
  });
  assert.equal(invalid.status, 400);
  const payload = { requestId: 'sample_request', commitment: state.commitment, clientNonce: 'sample_nonce', maxLeverage: 20 };
  const [first, duplicate] = await Promise.all([
    call('spin', 'player-one', payload),
    call('spin', 'player-one', payload),
  ]);
  const competing = await call('spin', 'player-one', { ...payload, requestId: 'different_request' });
  assert.equal(first.status, 200);
  assert.equal(duplicate.body.round.id, first.body.round.id);
  assert.equal(competing.status, 409);
  assert.equal(first.body.balancePoints, 900);
  const round = first.body.round;
  assert.ok(round.entryAt > round.createdAt);
  assert.equal(round.closeAt - round.entryAt, MINUTE);
  assert.equal(feed.candleRequests, 0);
  assert.equal(round.asset, 'BTC');
  assert.equal(round.ruleVersion, 2);
  assert.notEqual(first.body.commitment, state.commitment);
  const conflict = await call('spin', 'player-one', { ...payload, clientNonce: 'changed_nonce' });
  assert.equal(conflict.status, 409);

  const before = (await call(`proof?id=${round.id}`, null)).body;
  assert.equal(createHash('sha256').update(Buffer.from(before.serverSeed, 'hex')).digest('hex'), state.commitment);
  assert.equal((await drawRound(before.serverSeed, round.requestId, round.clientNonce, round.maxLeverage, round.entryAt, PAPER_ALGORITHM)).digest, before.digest);
  assert.equal(before.candle, null);

  ageRound(round.id, 1);
  await tickGame({ DB });
  await tickGame({ DB });
  assert.equal(feed.candleRequests, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM game_oracle_quotes').get().count, 2);
  const finished = (await call('state', 'player-one')).body;
  const scoring = finished.recentRounds[0];
  assert.equal(finished.activeRound, null);
  assert.equal(finished.balancePoints, 1000 + scoring.pnlPoints);
  assert.equal(finished.roundsPlayed, 1);
  assert.equal(scoring.entryPrice, 100);
  assert.equal(scoring.closePrice, 100.5);
  const eligible = sqlite.prepare("SELECT player_id, settled_at FROM game_rounds WHERE status NOT IN ('pending', 'void')").all();
  assert.equal(eligible.length, 1);
  assert.ok(eligible[0].settled_at <= Date.now());
  const leaderboard = (await call('leaderboard', 'player-one')).body;
  assert.deepEqual(leaderboard.entries[0], leaderboard.you);
  assert.equal(leaderboard.you.roundsPlayed, 1);

  const archivedId = 'archived-eth';
  sqlite.prepare(`INSERT INTO game_rounds(
    id, player_id, request_id, commitment, seed, digest, client_nonce, max_leverage, asset, direction, leverage,
    status, created_at, entry_at, close_at, week_start, settled_at, pnl_units
  ) VALUES (?, 'legacy-player', ?, 'legacy-commit', 'legacy-seed', 'legacy-digest', 'old_nonce', 20, 'ETH', 'up', 5,
    'won', 0, 60000, 120000, 0, 123000, 10)`).run(archivedId, archivedId);
  const legacy = candleAt('ETH', MINUTE);
  sqlite.prepare('INSERT INTO game_candles VALUES (?, ?, ?)').run('ETH', MINUTE, JSON.stringify(legacy));
  const archived = (await call(`proof?id=${archivedId}`, null)).body;
  assert.equal(archived.algorithm.version, 'margin-call-arcade-v1');
  assert.equal(archived.round.asset, 'ETH');
  assert.deepEqual(archived.candle, legacy);
  assert.equal(archived.oracle, null);

  const v2Proof = (await call(`proof?id=${round.id}`, null)).body;
  assert.equal(v2Proof.candle, null);
  assert.equal(v2Proof.oracle.entry.price, '100');
  assert.equal(v2Proof.oracle.close.price, '100.5');

  feed.registryUp = false;
  const blocked = await call('spin', 'player-one', {
    ...payload, requestId: 'blocked_request', commitment: finished.commitment,
  });
  assert.equal(blocked.body.error, 'market_unavailable');
  assert.equal((await call('state', 'player-one')).body.balancePoints, finished.balancePoints);
  feed.registryUp = true;
  const next = await call('spin', 'player-one', {
    ...payload, requestId: 'second_request', commitment: finished.commitment,
  });
  assert.equal(next.status, 200);
  feed.chainUp = false;
  ageRound(next.body.round.id, 2);
  const retrying = (await call('state', 'player-one')).body;
  assert.equal(retrying.activeRound.status, 'pending');
  ageRound(next.body.round.id, 6);
  await tickGame({ DB });
  const voided = (await call('state', 'player-one')).body;
  assert.equal(voided.recentRounds[0].status, 'void');
  assert.equal(voided.recentRounds[0].reason, 'market_unavailable');
  assert.equal(voided.balancePoints, finished.balancePoints);
  assert.equal(voided.roundsPlayed, 1);

  sqlite.exec(`WITH RECURSIVE fixture(n) AS (
    SELECT 1 UNION ALL SELECT n + 1 FROM fixture WHERE n < 19
  )
  INSERT INTO game_rounds (id, player_id, request_id, commitment, seed, digest, client_nonce,
    max_leverage, asset, direction, leverage, status, created_at, entry_at, close_at, week_start, settled_at, pnl_units)
  SELECT 'preset-' || n, player_id, 'preset-' || n, 'commit-' || n, seed, digest, client_nonce,
    max_leverage, asset, direction, leverage, 'push', created_at, entry_at, close_at, week_start, settled_at, 0
  FROM game_rounds, fixture WHERE player_id = 'player-one' AND status NOT IN ('pending', 'void')`);
  feed.chainUp = true;
  const capped = await call('spin', 'player-one', {
    ...payload, requestId: 'capped_request', commitment: voided.commitment,
  });
  assert.equal(capped.status, 409);
  assert.equal(capped.body.error, 'weekly_limit');
});
