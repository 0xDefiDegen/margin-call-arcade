import assert from 'node:assert/strict';
import test from 'node:test';
import { Wallet } from 'ethers';
import { localDB } from '../scripts/local-db.mjs';
import { cabinetApi } from '../src/cabinet.mjs';
import { drawApi } from '../src/draw.mjs';
import { session, walletApi } from '../src/wallet.mjs';

const site = 'https://slots.example';

async function device(env) {
  const auth = await session(new Request(site), env, new URL(site));
  return {
    auth,
    async link(wallet) {
      async function call(action, payload) {
        const url = new URL('/api/wallet/' + action, site);
        return (await walletApi(new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
          env, auth, url)).json();
      }
      const address = wallet.address;
      const { message } = await call('challenge', { address });
      return call('verify', { address, signature: await wallet.signMessage(message) });
    },
    async receipt(id) {
      return (await cabinetApi(new Request(site + '/api/cabinet/spin', {
        method: 'POST', body: JSON.stringify({ approvalId: id }),
      }), env, auth)).json();
    },
  };
}

function balance(db, playerId) {
  return db.prepare('SELECT balance_micros FROM cabinet_test_accounts WHERE player_id=?')
    .bind(playerId).first('balance_micros');
}

async function account(db, playerId) {
  await db.prepare('INSERT INTO cabinet_test_accounts(player_id) VALUES (?)').bind(playerId).run();
}

async function reserve(db, playerId, id, stake, requestId = id, expiresAt = Date.now() + 60_000) {
  const now = Date.now();
  await db.prepare(`INSERT INTO cabinet_test_approvals(id,player_id,request_id,stake_micros,min_leverage,max_leverage,created_at,expires_at)
    VALUES(?,?,?,?,1,1000,?,?)`).bind(id, playerId, requestId, stake, now, expiresAt).run();
}

async function open(db, playerId, id, stake) {
  const now = Date.now();
  await reserve(db, playerId, id, stake);
  await db.prepare(`INSERT INTO cabinet_test_positions(id,player_id,stake_micros,direction,leverage,take_profit_pct,
    status,created_at,entry_bucket,cursor_at,entry_price_units)
    VALUES(?,?,?,'up',49,100,'open',?,?,?,1000000000000)`).bind(id, playerId, stake, now, now, now).run();
}

test('existing wallet restores both sets of cabinet receipts and refunds only the competing guest reservation', async t => {
  const DB = localDB(), env = { DB };
  t.after(() => DB.close());
  const wallet = Wallet.createRandom();
  const owner = await device(env), guest = await device(env);
  await owner.link(wallet);
  const ownerId = owner.auth.playerId, guestId = guest.auth.playerId;
  await account(DB, ownerId);
  await account(DB, guestId);
  await open(DB, ownerId, 'owner-open', 20_000_000);
  await open(DB, guestId, 'guest-open', 10_000_000);
  await reserve(DB, ownerId, 'owner-reserve', 50_000_000, 'same-per-device');
  await reserve(DB, guestId, 'guest-reserve', 70_000_000, 'same-per-device');
  const guestPositionBefore = (await guest.receipt('guest-open')).position;
  const result = await guest.link(wallet);
  assert.deepEqual(result.cabinet, { balanceUsdc: 1920, refundedStakeUsdc: 70 });
  assert.equal(guest.auth.playerId, ownerId);
  assert.deepEqual((await guest.receipt('guest-open')).position, guestPositionBefore);
  assert.deepEqual((await owner.receipt('guest-open')).position, guestPositionBefore);
  assert.equal((await guest.receipt('owner-open')).position.id, 'owner-open');
  const drawOrigin = await DB.prepare(`SELECT p.origin_player_id,g.verified_at FROM cabinet_test_positions p
    JOIN slot_guest_draw_links g ON g.player_id=p.origin_player_id WHERE p.id='guest-open'`).first();
  assert.equal(drawOrigin.origin_player_id, guestId);
  assert.ok(drawOrigin.verified_at >= guestPositionBefore.createdAt);
  const drawUrl = new URL('/api/draw', site);
  const draw = await (await drawApi(new Request(drawUrl), env, guest.auth, drawUrl)).json();
  assert.equal(draw.entries, 1);
  assert.equal(draw.entered, true);

  const reserved = await DB.prepare('SELECT id,status FROM cabinet_test_approvals WHERE player_id=? AND id LIKE ? ORDER BY id')
    .bind(ownerId, '%-reserve').all();
  assert.deepEqual(reserved.results.map(row => [row.id, row.status]), [
    ['guest-reserve', 'cancelled'], ['owner-reserve', 'pending'],
  ]);
  const win = () => DB.prepare("UPDATE cabinet_test_positions SET status='won',payout_micros=40000000 WHERE id='guest-open' AND status='open'").run();
  await Promise.all([win(), win()]);
  assert.equal(await balance(DB, ownerId), 1_960_000_000);
  assert.equal(await balance(DB, guestId), 0);
  const staleRefill = await cabinetApi(new Request(site + '/api/cabinet/refill', { method: 'POST' }), env, { playerId: guestId });
  assert.equal((await staleRefill.json()).balanceUsdc, 0);
  assert.equal((await guest.receipt('guest-open')).position.payoutUsdc, 40);
  await guest.link(wallet);
  const untouched = await device(env);
  await account(DB, untouched.auth.playerId);
  await untouched.link(wallet);
  assert.equal(await balance(DB, ownerId), 1_960_000_000);
});

test('a sole pending full-balance stake moves intact and remains refundable on the owner profile', async t => {
  const DB = localDB(), env = { DB };
  t.after(() => DB.close());
  const wallet = Wallet.createRandom();
  const owner = await device(env), guest = await device(env);
  await owner.link(wallet);
  await account(DB, owner.auth.playerId);
  await account(DB, guest.auth.playerId);
  await reserve(DB, guest.auth.playerId, 'guest-reserve', 1_000_000_000);
  const merged = await guest.link(wallet);
  assert.deepEqual(merged.cabinet, { balanceUsdc: 0, refundedStakeUsdc: 0 });
  const pending = await DB.prepare("SELECT player_id,status FROM cabinet_test_approvals WHERE id='guest-reserve'").first();
  assert.equal(pending.player_id, owner.auth.playerId);
  assert.equal(pending.status, 'pending');
  const response = await cabinetApi(new Request(site + '/api/cabinet/cancel', {
    method: 'POST', body: JSON.stringify({ approvalId: 'guest-reserve' }),
  }), env, owner.auth);
  assert.equal((await response.json()).balanceUsdc, 1000);
});
