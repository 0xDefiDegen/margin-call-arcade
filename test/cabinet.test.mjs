import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { localDB } from '../scripts/local-db.mjs';
import { cabinetApi, tickCabinet } from '../src/cabinet.mjs';

const MINUTE = 60_000;
const BUCKET = 125;
const START = Date.UTC(2026, 10, 21);

function setup(t, DB = localDB()) {
  const env = { DB };
  t.after(() => env.DB.close());
  const feed = { now: START + 30_000, prices: new Map(), gap: null, registryMax: 1000, available: true };
  t.mock.method(Date, 'now', () => feed.now);
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://exchange.papertrade.xyz');
    if (url.pathname === '/state/trading') return Response.json({
      schemaVersion: 1, exchange: 'next', tradingPaused: false, indexedThroughBlock: 1,
      minimumLeverage: 0, maximumLeverage: feed.registryMax,
      instruments: [[0, 'BTC', 0, '10', true, false, false, false, false, null, null, null, '1', '1', feed.registryMax]],
    });
    if (!feed.available) return Response.json({}, { status: 503 });
    assert.equal(url.pathname, '/query/markets/0/price-history');
    const fromMs = Number(url.searchParams.get('fromMs'));
    const toMs = Number(url.searchParams.get('toMs'));
    const intervalMs = Number(url.searchParams.get('intervalMs'));
    assert.equal(fromMs % MINUTE, 0);
    assert.equal(toMs - fromMs, MINUTE);
    assert.equal(intervalMs, BUCKET);
    const availableToMs = Math.min(toMs, Math.floor(feed.now / BUCKET) * BUCKET);
    const timeOffsetsMs = [];
    const price = [];
    const gapIndices = [];
    for (let time = fromMs; time < availableToMs; time += BUCKET) {
      if (time === feed.gap) gapIndices.push(timeOffsetsMs.length);
      timeOffsetsMs.push(time - fromMs);
      price.push(feed.prices.get(time) ?? 100);
    }
    return Response.json({ series: 'market:0', aggregation: 'last', intervalMs, fromMs, toMs, baseTimeMs: fromMs,
      coverage: { availableFromMs: fromMs, availableToMs }, source: { asOfMs: availableToMs - 1, revision: 'rev', generation: 'gen' },
      timeOffsetsMs, columns: { price }, gapIndices });
  });
  let draws = 0;
  const samples = [];
  t.mock.method(globalThis.crypto, 'getRandomValues', buffer => {
    draws++;
    assert.ok(samples.length, 'an approval replay or invalid request must not consume a draw');
    buffer[0] = samples.shift();
    return buffer;
  });
  const api = async (action, body, playerId = 'player') => {
    const response = await cabinetApi(new Request('https://slots.example/api/cabinet/' + action, {
      method: action === 'state' ? 'GET' : 'POST',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env, { playerId });
    return { status: response.status, ...await response.json() };
  };
  return { api, feed, samples, tick: () => tickCabinet(env, feed.now), draws: () => draws };
}

test('approvals reserve exact amounts and retries, expiry and cancellation account for each stake once', async t => {
  const { api, feed, tick, draws } = setup(t);
  const initial = await api('state');
  assert.equal(initial.balanceUsdc, 1000);
  assert.equal(initial.rules.minStakeUsdc, 10);
  assert.equal(initial.rules.maxStakeUsdc, 1000);
  assert.equal(initial.rules.stakeStepUsdc, 1);
  assert.equal(initial.rules.refillBelowUsdc, 10);
  assert.equal(initial.rules.refillBalanceUsdc, 1000);
  for (const stakeUsdc of [9, 10.01, 1001]) {
    assert.equal((await api('approve', { requestId: 'approve-a', stakeUsdc })).status, 400);
  }
  assert.equal((await api('approve', { requestId: 'approve-a', stakeUsdc: '0.0100001' })).status, 400);
  assert.equal((await api('approve', { requestId: 'approve-a', stakeUsdc: 10, maxLeverage: 7 })).status, 400);
  feed.registryMax = 10;
  assert.equal((await api('approve', { requestId: 'approve-a', stakeUsdc: 10 })).status, 503);
  feed.registryMax = 1000;
  const body = { requestId: 'approve-a', stakeUsdc: '991' };
  const [a, b] = await Promise.all([api('approve', body), api('approve', body)]);
  assert.deepEqual(a, b);
  assert.equal(a.balanceUsdc, 9);
  assert.equal(a.approval.minLeverage, 1);
  assert.equal(a.approval.maxLeverage, 1000);
  assert.equal((await api('approve', { ...body, stakeUsdc: 990 })).status, 409);
  assert.equal((await api('approve', { ...body, requestId: 'approve-b', stakeUsdc: 10 })).status, 409);
  assert.equal((await api('refill')).balanceUsdc, 9);
  assert.equal((await api('cancel', { approvalId: a.approval.id }, 'other')).status, 404);
  assert.equal((await api('cancel', { approvalId: a.approval.id })).balanceUsdc, 1000);
  assert.equal((await api('cancel', { approvalId: a.approval.id })).balanceUsdc, 1000);
  const c = await api('approve', { requestId: 'approve-c', stakeUsdc: 20 });
  feed.now = c.approval.expiresAt;
  await tick();
  assert.equal((await api('spin', { approvalId: c.approval.id })).status, 409);
  assert.equal((await api('state')).balanceUsdc, 1000);
  assert.equal(draws(), 0);
});

test('first usable observation wins in publication order after halt, settling and paying exactly once', async t => {
  const { api, feed, samples, tick, draws } = setup(t);
  feed.now = START + MINUTE - 400;
  const a = await api('approve', { requestId: 'approve-a', stakeUsdc: '10' });
  // Up, 50% profit and 100x. The first random value for leverage is rejected.
  samples.push(0, 0, 4294967295, 99);
  const body = { approvalId: a.approval.id };
  const spun = await api('spin', body);
  assert.equal(spun.position.status, 'entering');
  assert.equal(spun.position.takeProfitPct, 50);
  assert.deepEqual(await api('spin', body), spun);
  assert.equal(draws(), 4);
  assert.equal((await api('cancel', body)).status, 409);
  const entry = spun.position.cursorAt;
  feed.gap = entry + BUCKET;
  feed.prices.set(entry + 2 * BUCKET, 100.5);
  feed.prices.set(entry + 3 * BUCKET, 99);
  feed.now = START + MINUTE + 5_000;
  feed.available = false;
  await tick();
  assert.equal((await api('spin', body)).position.status, 'entering');
  feed.available = true;
  await tick();
  const open = await api('spin', body);
  assert.equal(open.position.status, 'open');
  assert.equal(open.position.entryPrice, 100);
  assert.equal(open.position.targetPrice, 100.5);
  assert.equal(open.position.liquidationPrice, 99);
  assert.equal(open.position.cursorAt, feed.gap);
  feed.gap = null;
  await Promise.all([tick(), tick()]);
  const won = (await api('spin', body)).position;
  assert.equal(won.status, 'won');
  assert.equal(won.exitObservation.bucketStart, entry + 2 * BUCKET);
  assert.equal(won.payoutUsdc, 15);
  assert.equal((await api('state')).balanceUsdc, 1005);
});

test('short targets remain attainable, liquidation pays zero, and refill works with positions still open', async t => {
  const { api, feed, samples, tick } = setup(t);
  const a = await api('approve', { requestId: 'approve-a', stakeUsdc: 1000 });
  samples.push(1, 950, 0);
  const first = (await api('spin', { approvalId: a.approval.id })).position;
  assert.equal(first.direction, 'down');
  assert.equal(first.takeProfitPct, 1000);
  assert.equal(first.leverage, 11);
  const [b, c] = await Promise.all([api('refill'), api('refill')]);
  assert.equal(b.balanceUsdc, 1000);
  assert.equal(c.balanceUsdc, 1000);
  feed.now += 250;
  const second = await api('approve', { requestId: 'approve-b', stakeUsdc: 10 });
  samples.push(0, 0, 0);
  const following = (await api('spin', { approvalId: second.approval.id })).position;
  assert.equal(following.leverage, 1);
  feed.prices.set(first.cursorAt + BUCKET, 110);
  feed.now += 10_000;
  await tick();
  const state = await api('state');
  const lost = state.positions.find(position => position.id === first.id);
  assert.equal(lost.status, 'liquidated');
  assert.equal(lost.targetPrice, 9.09090909);
  assert.equal(lost.liquidationPrice, 109.0909091);
  assert.equal(lost.payoutUsdc, 0);
  assert.equal(state.balanceUsdc, 990);
  assert.equal(state.positions[0].id, second.approval.id);
  assert.equal(state.positions[0].status, 'open');
});

test('an unavailable feed preserves the approval and concurrent commits produce one durable position', async t => {
  const { api, feed, samples, draws } = setup(t);
  const approved = await api('approve', { requestId: 'approve-a', stakeUsdc: 50 });
  const body = { approvalId: approved.approval.id };
  feed.available = false;
  const failure = await api('spin', body);
  assert.equal(failure.status, 503);
  const reserved = await api('state');
  assert.equal(reserved.approval.id, approved.approval.id);
  assert.equal(reserved.balanceUsdc, 950);
  assert.equal(draws(), 0);
  feed.available = true;
  samples.push(0, 0, 0, 1, 950, 0);
  const [a, b] = await Promise.all([api('spin', body), api('spin', body)]);
  assert.deepEqual(a.position, b.position);
  const state = await api('state');
  assert.equal(state.positions.length, 1);
  assert.equal(state.approval, null);
  assert.equal(state.balanceUsdc, 950);
});

test('the venue sets the full random leverage range and approval accepts only stake and request ID', async t => {
  const { api, feed, samples } = setup(t);
  feed.registryMax = 1250;
  const body = { requestId: 'approve-a', stakeUsdc: 50 };
  assert.equal((await api('approve', { ...body, takeProfitPct: 100 })).status, 400);
  assert.equal((await api('approve', { ...body, direction: 'up' })).status, 400);
  const approved = await api('approve', body);
  assert.equal(approved.approval.maxLeverage, 1250);
  samples.push(0, 0, 1249);
  const result = await api('spin', { approvalId: approved.approval.id });
  assert.equal(result.position.leverage, 1250);
});

test('deployed stake migration upgrades live ledgers once and preserves legacy financial effects', async t => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  const migration = filename => {
    const text = readFileSync(new URL('../migrations/' + filename, import.meta.url), 'utf8');
    db.exec('BEGIN');
    for (const statement of text.split('--> statement-breakpoint').filter(chunk => chunk.trim())) {
      db.prepare(statement).run();
    }
    db.exec('COMMIT');
  };
  migration('0010_binary_slots.sql');
  migration('0011_cabinet_wallet_merge.sql');
  db.exec(`INSERT INTO cabinet_test_accounts (player_id) VALUES ('player'),('guest'),('retired'),('untouched');
    INSERT INTO cabinet_test_wallet_merges (guest_id,owner_id,merged_at) VALUES ('retired','player',0)`);
  const now = START + 30_000;
  const oldApproval = (id, player, micros) => db.prepare(`INSERT INTO cabinet_test_approvals
    (id,player_id,request_id,stake_micros,min_leverage,max_leverage,created_at,expires_at)
    VALUES (?,?,?,?,1,1000,?,?)`).run(id, player, id, micros, now, now + 60_000);
  oldApproval('closed-receipt', 'player', 2_000_001);
  db.prepare(`INSERT INTO cabinet_test_positions (id,player_id,stake_micros,direction,leverage,take_profit_pct,
    status,created_at,entry_bucket,cursor_at,entry_price_units,origin_player_id)
    VALUES ('closed-receipt','player',2000001,'up',100,50,'open',?,?,?,10000000000,'retired')`).run(now, now, now);
  db.prepare(`UPDATE cabinet_test_positions SET status='won',payout_micros=3000001,
    exit_price_units=10050000000,exit_observation='{"price":100.5}',closed_at=?
    WHERE id='closed-receipt'`).run(now + BUCKET);
  oldApproval('legacy-fraction', 'player', 1_000_001);
  oldApproval('legacy-refund', 'guest', 19_001);
  const closedBefore = db.prepare("SELECT * FROM cabinet_test_positions WHERE id='closed-receipt'").get();

  function prepare(sql, values = []) {
    return {
      bind: (...params) => prepare(sql, params),
      first: async () => db.prepare(sql).get(...values) ?? null,
      all: async () => ({ results: db.prepare(sql).all(...values) }),
      run: async () => db.prepare(sql).run(...values),
    };
  }
  const { api, feed, samples, tick } = setup(t, { prepare, close: () => db.close() });
  migration('0012_cabinet_stakes.sql');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.deepEqual(db.prepare("SELECT * FROM cabinet_test_positions WHERE id='closed-receipt'").get(), closedBefore);
  assert.equal((await api('state')).balanceUsdc, 999.999999);
  assert.equal((await api('state', undefined, 'retired')).balanceUsdc, 0);
  assert.equal((await api('state', undefined, 'untouched')).balanceUsdc, 1000);
  assert.equal((await api('state', undefined, 'fresh')).balanceUsdc, 1000);

  const replay = await api('approve', { requestId: 'legacy-fraction', stakeUsdc: '1.000001' });
  assert.equal(replay.approval.stakeUsdc, 1.000001);
  assert.equal(replay.balanceUsdc, 999.999999);
  assert.equal((await api('approve', { requestId: 'legacy-fraction', stakeUsdc: 10 })).status, 409);
  assert.equal((await api('approve', { requestId: 'new-fraction', stakeUsdc: '1.000001' })).status, 400);

  const cancellation = { approvalId: 'legacy-refund' };
  assert.equal((await api('cancel', cancellation, 'guest')).balanceUsdc, 1000);
  assert.equal((await api('cancel', cancellation, 'guest')).balanceUsdc, 1000);
  samples.push(0, 0, 99);
  const receipt = await api('spin', { approvalId: 'legacy-fraction' });
  assert.equal(receipt.position.stakeUsdc, 1.000001);
  feed.prices.set(receipt.position.cursorAt + BUCKET, 100.5);
  feed.now += 3000;
  await Promise.all([tick(), tick()]);
  const settled = await api('spin', { approvalId: 'legacy-fraction' });
  assert.equal(settled.position.payoutUsdc, 1.500001);
  assert.equal(settled.balanceUsdc, 1001.5);

  db.prepare('INSERT INTO cabinet_test_wallet_merges (guest_id,owner_id,merged_at) VALUES (?,?,?)')
    .run('untouched', 'player', feed.now);
  db.prepare('INSERT INTO cabinet_test_wallet_merges (guest_id,owner_id,merged_at) VALUES (?,?,?)')
    .run('fresh', 'player', feed.now);
  assert.equal((await api('state')).balanceUsdc, 1001.5);
  assert.equal((await api('refill', undefined, 'untouched')).balanceUsdc, 0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});
