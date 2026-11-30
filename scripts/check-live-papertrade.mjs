import assert from 'node:assert/strict';
import { Wallet } from 'ethers';
import { handleRequest } from '../src/app.mjs';
import { localDB } from './local-db.mjs';

// Exercise the cabinet against the real exchange, using an in-memory ledger and
// an unfunded wallet that signs only the cabinet's sign-in challenge.
const db = localDB();
let cookie;
async function cabinet(path, data) {
  const url = new URL('/api/' + path, 'https://cabinet.invalid');
  const headers = new Headers();
  if (cookie) headers.set('Cookie', cookie);
  if (data) headers.set('Content-Type', 'application/json');
  const request = new Request(url, {
    method: data ? 'POST' : 'GET', headers, body: data ? JSON.stringify(data) : undefined,
  });
  const response = await handleRequest(request, { DB: db }, null, () => new Response(null, { status: 404 }));
  const nextCookie = response.headers.get('Set-Cookie')?.split(';')[0];
  if (nextCookie) cookie = nextCookie;
  return { status: response.status, data: await response.json() };
}

try {
  const [publication, protocol] = await Promise.all([
    fetch('https://exchange.papertrade.xyz/state/trading', {
      redirect: 'manual', signal: AbortSignal.timeout(10000),
    }),
    cabinet('protocol/status'),
  ]);
  assert.equal(publication.status, 200, 'Unable to read the official market registry');
  assert.equal(protocol.status, 200);
  const venue = await publication.json();
  const btc = venue.instruments.find(instrument => instrument[1] === 'BTC');
  assert.ok(btc, 'BTC is missing from the official registry');
  const { market } = protocol.data;
  assert.equal(market.instrumentId, btc[0], 'Cabinet and exchange disagree on the BTC instrument');
  assert.equal(market.minimumOpenNotionalRaw, venue.minimumOpenNotionalRaw);
  assert.equal(market.minimumTradeSizeRaw, venue.minimumTradeSizeRaw);
  assert.equal(protocol.data.chainId, 999);
  assert.equal(protocol.data.mode, 'archive');
  assert.equal(protocol.data.canOpen, false);
  assert.equal(protocol.data.canCloseExisting, true);
  assert.equal(protocol.data.guestRoll, null);
  assert.equal((await cabinet('protocol/roll', { requestId: 'anonymous-archive-check' })).status, 410);

  const chart = await cabinet('game/market');
  assert.equal(chart.status, 200);
  assert.equal(chart.data.source, 'Papertrade BTC price history');
  assert.ok(!Object.hasOwn(chart.data, 'eth'));
  assert.ok(chart.data.btc?.length > 1, 'The exchange chart has no completed minutes');
  const minute = 60000;
  const tileSize = 360 * minute;
  const tiles = new Map();
  for (const point of chart.data.btc) {
    const start = Math.floor((point.time - minute) / tileSize) * tileSize;
    if (!tiles.has(start)) {
      const url = new URL('/query/markets/0/price-history', 'https://exchange.papertrade.xyz');
      url.search = new URLSearchParams({ fromMs: start, intervalMs: minute, toMs: start + tileSize });
      const source = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
      assert.equal(source.status, 200);
      tiles.set(start, await source.json());
    }
    const tile = tiles.get(start);
    const index = tile.timeOffsetsMs.indexOf(point.time - minute - tile.baseTimeMs);
    assert.ok(index >= 0 && !tile.gapIndices.includes(index));
    assert.equal(point.price, tile.columns.price[index], 'Cabinet chart differs from the published BTC price');
  }

  const signer = Wallet.createRandom();
  await cabinet('wallet');
  const challenge = await cabinet('wallet/challenge', { address: signer.address });
  assert.equal(challenge.status, 200);
  const connected = await cabinet('wallet/verify', {
    address: signer.address, signature: await signer.signMessage(challenge.data.message),
  });
  assert.equal(connected.status, 200);
  const account = await cabinet('protocol/account');
  assert.equal(account.status, 200, 'Live venue account unavailable');
  assert.ok(account.data.wallet?.toLowerCase() === signer.address.toLowerCase());
  assert.ok(Array.isArray(account.data.positions));
  const linkedStatus = await cabinet('protocol/status');
  assert.ok(linkedStatus.data.wallet?.toLowerCase() === signer.address.toLowerCase());
  assert.equal(linkedStatus.data.latestTicketRoundId, null);
  assert.deepEqual(linkedStatus.data.recentTicketRoundIds, []);
  assert.deepEqual((await cabinet('protocol/ticket')).data, { ticket: null, receipt: null, native: null, guestRoll: null });
  for (const [path, data] of [
    ['roll', { requestId: 'linked-archive-check' }],
    ['roll/convert', { rollId: 'retired' }],
    ['preview?marginUsd=10'],
    ['native/prepare', { action: 'openPosition' }],
    ['native/submit', { action: 'registerSessionKey' }]
  ]) {
    assert.equal((await cabinet('protocol/' + path, data)).status, 410);
  }
  for (const table of ['protocol_tickets', 'protocol_guest_rolls', 'protocol_native_orders', 'protocol_receipts']) {
    assert.equal(await db.prepare('SELECT COUNT(*) AS total FROM ' + table).first('total'), 0);
  }
  console.log('Verified the live Papertrade BTC market, published chart, wallet account and archive guards. No orders submitted.');
} finally {
  db.close();
}
