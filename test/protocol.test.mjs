import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { handleRequest } from '../src/app.mjs';
import { Wallet, TypedDataEncoder, concat, id, keccak256, toBeHex, zeroPadValue } from 'ethers';
import { localDB } from '../scripts/local-db.mjs';
import { protocolApi, readBuilderStatus, unsignedBuilderClaim } from '../src/protocol.mjs';

const EXCHANGE = '0x6cd5661646289fb6e65ea5c032310fded797d0a2';
const REGISTRY = '0xfdc6550436dd75ce8a0b145f935b7d3a64f53248';
const WALLET = '0x' + '11'.repeat(20);
const BUILDER = '0x' + '22'.repeat(20);
const HASH = '0x' + 'aa'.repeat(32);
const BLOCK = '0x' + 'bb'.repeat(32);
const CLOSE_TOPIC = '0x87902ed2451849f465fc4d36a01d7f5c67b53af12f63ee85d2814a2d582f89bf';
const player = 'test-player';

async function call(db, path, body, env = {}, subject = player) {
  const url = new URL('https://arcade.invalid/api/protocol/' + path);
  const request = new Request(url, body ? { method: 'POST', body: JSON.stringify(body) } : {});
  const response = await protocolApi(request, { DB: db, ...env }, subject, url);
  return { status: response.status, data: await response.json() };
}

async function seed(db, id, now, wallet = WALLET, asset = 'BTC') {
  await db.prepare('INSERT INTO slot_wallets VALUES (?, ?, ?) ON CONFLICT DO NOTHING').bind(player, wallet, now - 10000).run();
  await db.prepare(`INSERT INTO protocol_tickets(round_id, instrument_id, created_at, player_id, wallet, wallet_verified_at,
    asset, direction, leverage, opened_after, open_by, close_after, close_by)
    SELECT ?, ?, ?, player_id, address, verified_at, ?, 'up', 50, ?, ?, ?, ? FROM slot_wallets WHERE address = ?`)
    .bind(id, asset === 'BTC' ? 0 : 1, now, asset, now + 1000, now + 105000, now + 105000, now + 225000, wallet).run();
}

function marketRow(id = 0, symbol = 'BTC') {
  return [id, symbol, id, '10', true, false, false, false, false, null, null, null, '1', '1', 1000,
    '999000000000000000000000', '0', '0', '1', '0', '0', '100000000000000000000', '100000000000000000000'];
}

function logs(wallet, positionId) {
  const payload = [593102, 0n, 2n ** 256n - 500n, 0n, 12n].map(v => toBeHex(v, 32).slice(2)).join('');
  return [{ address: EXCHANGE, topics: [CLOSE_TOPIC, toBeHex(positionId, 32), zeroPadValue(wallet, 32)],
    data: '0x' + payload, logIndex: '0x2', removed: false }];
}

function upstream(t, trade, wallet = WALLET, { approved = true, onRelay = () => {}, fallback = false } = {}) {
  let snapshot = { address: wallet, indexedThroughBlock: 144, balance: '100000000000000000000',
    funds: { availableBalance: '100000000000000000000' }, openPositions: [], sessionKeys: [], paper: { balance: '101' } };
  const patch = value => { snapshot = { ...snapshot, ...value }; };
  let trading = { schemaVersion: 1, tradingPaused: false,
    instruments: [marketRow(), marketRow(1, 'ETH')], intakeControls: [1, '0', []],
    minimumTradeSizeRaw: '10000000000000000000', minimumOpenNotionalRaw: '500000000000000000000' };
  const patchMarket = value => { trading = { ...trading, ...value }; };
  const request = t.mock.method(globalThis, 'fetch', async (address, options) => {
    assert.equal(options.redirect, 'manual', 'the hosted Worker supports manual redirect rejection');
    const url = new URL(address);
    if (['rpc.hyperliquid.xyz', 'hyperliquid.drpc.org', 'rpc.hypurrscan.io', 'rpc.hyperlend.finance'].includes(url.hostname)) {
      const { method, params } = JSON.parse(options.body);
      let value;
      if (fallback && url.hostname === 'rpc.hyperliquid.xyz') return new Response(null, { status: 429 });
      if (fallback && url.hostname === 'hyperliquid.drpc.org') {
        assert.equal(method, 'eth_chainId');
        return Response.json({ jsonrpc: '2.0', id: 1, result: '0x1' });
      }
      if (method === 'eth_chainId') value = '0x3e7';
      if (method === 'eth_call') {
        if (fallback && url.hostname === 'rpc.hypurrscan.io') return Response.json({ id: 1, result: '0x0' });
        assert.ok([REGISTRY, EXCHANGE].includes(params[0].to));
        if (params[0].to === EXCHANGE) {
          assert.equal(params[0].data.slice(0, 10), id('builderFees(address)').slice(0, 10));
          value = toBeHex(1700000000000000000n, 32);
        } else {
          value = params[0].data === '0x978bbdb9' ? toBeHex(5000000000000000n, 32) : toBeHex(approved ? 1 : 0, 32);
        }
      }
      if (method === 'eth_getTransactionReceipt') {
        value = { status: '0x1', transactionHash: HASH, blockNumber: '0x90', blockHash: BLOCK, logs: logs(wallet, trade.positionId) };
      }
      if (method === 'eth_getBlockByNumber') {
        value = params[0] === 'finalized' ? { number: '0x95' }
          : { number: '0x90', hash: fallback && url.hostname === 'rpc.hypurrscan.io' ? HASH : BLOCK,
            timestamp: toBeHex(trade.timestampMs / 1000) };
      }
      return Response.json({ jsonrpc: '2.0', id: 1, result: value });
    }
    assert.equal(url.hostname, 'exchange.papertrade.xyz');
    if (url.pathname.includes('/trades')) return Response.json({ items: trade ? [trade] : [], nextCursor: null });
    if (url.pathname === '/state/user/live') {
      return new Response('event: liveness\ndata: {}\n\nevent: wallet\ndata: ' + JSON.stringify(snapshot) + '\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    }
    if (url.pathname === '/state/trading') return Response.json(trading);
    assert.equal(url.pathname, '/intents');
    return onRelay(JSON.parse(options.body));
  });
  return { request, patch, patchMarket };
}

test('binds a matching canonical trade once and blocks conflicting tickets and wallet changes', async t => {
  const db = localDB();
  t.after(() => db.close());
  const now = Math.floor(Date.now() / 1000) * 1000;
  let clock = now;
  t.mock.method(Date, 'now', () => clock);
  await seed(db, 'round1', now, WALLET, 'ETH');
  const closedAt = now + 117000;
  const trade = { txHash: HASH, kind: 'PositionClosed', instrumentId: 1, symbol: 'ETH', isLong: true, leverage: 50, positionId: '901',
    openedAtMs: now + 16000, timestampMs: closedAt, adjustedPnlRaw: '-500', paperMintedRaw: '101',
    userPaidFeeRaw: '12', exitPriceRaw: '593102' };
  const { request, patchMarket } = upstream(t, trade, WALLET, { fallback: true });
  patchMarket({ tradingPaused: true, instruments: [marketRow()] });
  const account = await call(db, 'account');
  assert.equal(account.data.account.balanceRaw, '100000000000000000000');
  const status = await call(db, 'status');
  assert.equal(status.data.mode, 'archive');
  assert.equal(status.data.builder.rateBps, 50);
  assert.equal(status.data.builder.approved, null);
  assert.deepEqual(request.mock.calls.filter(({ arguments: [url] }) => new URL(url).hostname !== 'exchange.papertrade.xyz')
    .map(({ arguments: [url] }) => new URL(url).hostname), [
    'rpc.hyperliquid.xyz', 'hyperliquid.drpc.org', 'rpc.hypurrscan.io', 'rpc.hypurrscan.io',
    'rpc.hyperlend.finance', 'rpc.hyperlend.finance'
  ]);
  const first = await call(db, 'ticket?roundId=round1');
  assert.equal(first.data.ticket.leverage, 50);
  assert.equal(first.data.ticket.closeBy, now + 225000);
  await seed(db, 'round2', now + 1000, WALLET, 'ETH');
  assert.equal((await call(db, 'ticket?roundId=round2')).status, 200);
  clock = closedAt + 15000;
  assert.equal((await call(db, 'verify', { roundId: 'round1', transactionHash: HASH, positionId: '902' })).status, 422);
  const beforeVerify = request.mock.callCount();
  const verified = await call(db, 'verify', { roundId: 'round1', transactionHash: HASH });
  assert.equal(verified.status, 200);
  const canonicalReads = request.mock.calls.slice(beforeVerify).flatMap(({ arguments: [url, options] }) => {
    const host = new URL(url).hostname;
    if (host === 'exchange.papertrade.xyz') return [];
    const { method, params } = JSON.parse(options.body);
    return method === 'eth_getBlockByNumber' && params[0] === '0x90' ? [host] : [];
  });
  assert.deepEqual(canonicalReads, ['rpc.hypurrscan.io', 'rpc.hyperlend.finance']);
  assert.equal(verified.data.receipt.paperMintedRaw, '101');
  assert.deepEqual((await call(db, 'verify', { roundId: 'round1', transactionHash: HASH })).data, verified.data);
  assert.deepEqual((await call(db, 'ticket?roundId=round1')).data.receipt, verified.data.receipt);
  assert.equal((await call(db, 'verify', { roundId: 'round2', transactionHash: HASH })).status, 409);
  const entries = await db.prepare('SELECT * FROM protocol_draw_entries').all();
  assert.equal(entries.results.length, 1);
  assert.equal(entries.results[0].completed_at, clock);
  await db.prepare('UPDATE slot_wallets SET verified_at = verified_at + 1').run();
  assert.equal((await call(db, 'verify', { roundId: 'round1', transactionHash: HASH })).status, 404);
});

test('an approved builder cannot open, and a historical ETH position retains its signed close', async t => {
  const db = localDB();
  t.after(() => db.close());
  const wallet = Wallet.createRandom();
  const key = Wallet.createRandom();
  const address = wallet.address.toLowerCase();
  const now = Date.now();
  await seed(db, 'round', now, address, 'ETH');
  for (const action of ['registerSessionKey', 'openPosition']) {
    await db.prepare(`INSERT INTO protocol_native_orders
      (round_id, action, builder, session_key, message, deadline, intent_id, submitted_at)
      VALUES ('round', ?, ?, ?, '{}', ?, ?, ?)`)
      .bind(action, BUILDER, key.address.toLowerCase(), Math.floor(now / 1000) + 3600, action === 'openPosition' ? HASH : BLOCK, now).run();
  }
  const forwarded = [];
  let expected;
  const { patch, patchMarket } = upstream(t, null, address, {
    onRelay({ action, signed }) {
      const { v, r, s, ...message } = signed;
      assert.deepEqual(message, expected);
      assert.equal(v.length, 2);
      assert.equal(r.length + s.length, 132);
      forwarded.push(action);
      const intentId = keccak256(concat([id('papertrade:intent-id:v2'),
        TypedDataEncoder.hash(typed.domain, typed.types, message), key.address]));
      return Response.json({ action, intentId, state: 'queued' });
    }
  });
  const env = { PAPERTRADE_BUILDER_ADDRESS: BUILDER, PAPERTRADE_NATIVE_ENABLED: 'true' };
  const status = (await call(db, 'status', null, env)).data;
  assert.equal(status.builder.approved, true);
  assert.equal(status.mode, 'archive');
  assert.equal(status.canOpen, false);
  assert.equal(status.canCloseExisting, true);
  const request = (stage, action, extra) =>
    call(db, 'native/' + stage, { roundId: 'round', action, ...extra }, env);
  for (const stage of ['prepare', 'submit']) {
    for (const action of ['registerSessionKey', 'openPosition']) {
      assert.equal((await request(stage, action)).status, 410);
    }
  }

  const position = ['77', 1, true, false, '588990', '10000000000000000000', 50, '588000', now, HASH];
  patchMarket({ tradingPaused: true, instruments: [] });
  patch({ sessionKeys: [[key.address.toLowerCase(), Math.floor(now / 1000) + 3600]], openPositions: [position] });
  assert.equal((await call(db, 'account')).data.positions[0].recoveryUrl, 'https://exchange.papertrade.xyz/trade/eth');
  assert.equal((await call(db, 'ticket?roundId=round', null, env)).data.native.positionId, '77');
  assert.equal((await request('prepare', 'closePositions', { positionId: '78' })).status, 409);
  const prepared = await request('prepare', 'closePositions', { positionId: '77' });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.data));
  const typed = prepared.data.order;
  expected = typed.message;
  // The venue's exchange domain name really is the literal 'String' (its published client uses it), and this
  // Close type hash is the constant embedded in the exchange implementation on HyperEVM.
  assert.deepEqual(typed.domain, { name: 'String', version: '1', chainId: 999, verifyingContract: EXCHANGE });
  assert.equal(id(TypedDataEncoder.from(typed.types).encodeType('Close')),
    '0x9cc23a52214afa42e1ae53cdb2e79dc2d0cd33c33faca383ed3b149300adcb13');
  const signature = await key.signTypedData(typed.domain, typed.types, expected);
  const wrong = await wallet.signTypedData(typed.domain, typed.types, expected);
  assert.equal((await request('submit', 'closePositions', { signature: wrong })).status, 403);
  patch({ openPositions: [] });
  assert.equal((await request('submit', 'closePositions', { signature })).status, 409);
  assert.deepEqual(forwarded, []);
  patch({ openPositions: [position] });
  assert.equal((await request('submit', 'closePositions', { signature })).status, 200);
  assert.equal((await request('submit', 'closePositions', { signature })).status, 200);
  assert.deepEqual(forwarded, ['closePositions']);
});

test('builds an unsigned claim for the configured builder with accrued fees, including after removal', async t => {
  upstream(t, null, WALLET, { approved: false });
  const env = { PAPERTRADE_BUILDER_ADDRESS: BUILDER };
  const builder = await readBuilderStatus(env);
  assert.equal(builder.approved, false);
  assert.equal(builder.claimableUsdc, '1.7');
  assert.equal(builder.applicationUrl, 'https://exchange.papertrade.xyz/builders');
  const transaction = await unsignedBuilderClaim(env);
  assert.deepEqual(transaction, {
    chainId: 999, from: BUILDER, to: EXCHANGE, data: id('claimBuilderFees()').slice(0, 10), value: '0x0'
  });
  await assert.rejects(unsignedBuilderClaim({}), /public Papertrade project builder address/);
});


function device(db) {
    let cookie;
    async function request(path, body) {
      const req = new Request('https://arcade.invalid/api/' + path, {
        method: body ? 'POST' : 'GET',
        headers: { ...(cookie ? { Cookie: cookie } : {}), 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined
      });
      const res = await handleRequest(req, { DB: db }, null, () => new Response('ok'));
      cookie = res.headers.get('Set-Cookie')?.split(';')[0] ?? cookie;
      return { status: res.status, data: await res.json() };
    }
    async function link(wallet) {
      const address = wallet.address;
      const challenge = await request('wallet/challenge', { address });
      assert.equal(challenge.status, 200);
      const signature = await wallet.signMessage(challenge.data.message);
      assert.equal((await request('wallet/verify', { address, signature })).status, 200);
    }
    return { request, link };
}

test('retired APIs reveal no guest outcome or new orders and linked devices recover historical receipts', async t => {
  const db = localDB();
  t.after(() => db.close());
  const wallet = Wallet.createRandom();
  const address = wallet.address.toLowerCase();
  upstream(t, null, address);
  const original = device(db);
  const another = device(db);
  await original.request('wallet');
  const now = Date.now();
  await db.prepare(`INSERT INTO protocol_guest_rolls
    (roll_id, session_hash, request_id, instrument_id, direction, leverage, min_leverage, max_leverage,
      directions, minimum_margin_raw, created_at, expires_at)
    SELECT 'old-guest', token_hash, 'old-request', 0, 'up', 50, 1, 100, '["up"]', '500', ?, ?
    FROM slot_sessions LIMIT 1`).bind(now, now + 3600000).run();

  async function assertRetired(dev) {
    for (const [path, body] of [
      ['roll', { requestId: 'new' }], ['roll/convert', { rollId: 'old-guest' }],
      ['preview?marginUsd=10'], ['native/prepare', { action: 'openPosition' }],
      ['native/submit', { action: 'registerSessionKey' }]
    ]) {
      assert.equal((await dev.request('protocol/' + path, body)).status, 410);
    }
    assert.equal((await dev.request('protocol/status')).data.guestRoll, null);
    const ticket = await dev.request('protocol/ticket');
    assert.equal(ticket.data.guestRoll ?? null, null);
    assert.ok([200, 401].includes(ticket.status));
  }

  await assertRetired(original);
  await original.link(wallet);
  await assertRetired(original);
  await another.link(wallet);
  const linked = await db.prepare('SELECT player_id FROM slot_wallets WHERE address = ?').bind(address).first();
  await db.prepare(`INSERT INTO protocol_tickets
    (round_id, instrument_id, created_at, player_id, wallet, wallet_verified_at, asset, direction, leverage,
      opened_after, open_by, close_after, close_by)
    SELECT 'legacy', 1, ?, player_id, address, verified_at, 'ETH', 'up', 50, ?, ?, ?, ?
    FROM slot_wallets WHERE player_id = ?`).bind(now, now + 1, now + 2, now + 2, now + 3, linked.player_id).run();
  await db.prepare(`INSERT INTO protocol_receipts
    SELECT round_id, player_id, wallet, ?, '2', '17', close_after, close_by, '101', '-50', '12'
    FROM protocol_tickets WHERE round_id = 'legacy'`).bind(HASH).run();
  const historical = await another.request('protocol/ticket');
  assert.equal(historical.data.ticket.roundId, 'legacy');
  assert.equal(historical.data.receipt.transactionHash, HASH);
  assert.deepEqual((await another.request('protocol/status')).data.recentTicketRoundIds, ['legacy']);
  assert.equal(await db.prepare('SELECT COUNT(*) AS total FROM protocol_tickets').first('total'), 1);
  assert.equal(await db.prepare('SELECT COUNT(*) AS total FROM protocol_guest_rolls').first('total'), 1);
  assert.equal(await db.prepare('SELECT COUNT(*) AS total FROM protocol_native_orders').first('total'), 0);
});

test('protocol roll migration preserves seeded ETH tickets, receipts, draw entry and native order foreign keys', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON');
    const migrate = name => db.exec(readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8'));
    migrate('0000_identity.sql');
    migrate('0001_game.sql');
    migrate('0003_protocol.sql');
    db.prepare('INSERT INTO slot_wallets VALUES (?, ?, 100)').run(player, WALLET);
    db.prepare(`INSERT INTO game_rounds(id,player_id,request_id,commitment,seed,digest,client_nonce,max_leverage,
      asset,direction,leverage,created_at,entry_at,close_at,week_start)
      VALUES ('legacy',?,'req','commit','seed','digest','nonce',100,'ETH','up',50,100,101,200,0)`).run(player);
    db.prepare(`INSERT INTO protocol_tickets VALUES ('legacy',?,?,100,'ETH','up',50,101,200,200,300)`).run(player, WALLET);
    db.prepare(`INSERT INTO protocol_receipts VALUES ('legacy',?,?,?,'2','17',210,220,'101','-500','12')`).run(player, WALLET, HASH);
    db.prepare(`INSERT INTO protocol_native_orders VALUES ('legacy','openPosition',?,?,'17','{}',200,?,150)`).run(BUILDER, WALLET, HASH);
    db.exec('BEGIN IMMEDIATE');
    migrate('0008_protocol_roll.sql');
    db.exec('COMMIT');
    assert.equal(db.prepare("SELECT instrument_id FROM protocol_tickets WHERE round_id='legacy'").get().instrument_id, 1);
    assert.equal(db.prepare('SELECT transaction_hash FROM protocol_receipts').get().transaction_hash, HASH);
    assert.equal(db.prepare('SELECT position_id FROM protocol_native_orders').get().position_id, '17');
    assert.equal(db.prepare('SELECT completed_at FROM protocol_draw_entries').get().completed_at, 220);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db.close();
  }
});
