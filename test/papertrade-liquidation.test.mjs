import assert from 'node:assert/strict';
import test from 'node:test';
import { toBeHex, zeroPadValue } from 'ethers';
import { localDB } from '../scripts/local-db.mjs';
import { protocolApi } from '../src/protocol.mjs';

test('a finalized Papertrade liquidation qualifies before the normal close window and is credited once', async t => {
  const db = localDB();
  t.after(() => db.close());
  const wallet = '0x' + '17'.repeat(20);
  const transaction = '0x' + '23'.repeat(32);
  const block = '0x' + 'a1'.repeat(32);
  const exchange = '0x6cd5661646289fb6e65ea5c032310fded797d0a2';
  const clock = Math.floor(Date.now() / 1000) * 1000 - 300000;
  await db.prepare('INSERT INTO slot_wallets VALUES (?, ?, ?)').bind('player', wallet, clock).run();
  await db.prepare(`INSERT INTO protocol_tickets
    (round_id, instrument_id, created_at, player_id, wallet, wallet_verified_at, asset, direction,
     leverage, opened_after, open_by, close_after, close_by)
    VALUES ('btc_ticket', 0, ?, 'player', ?, ?, 'BTC', 'down', 10, ?, ?, ?, ?)`)
    .bind(clock, wallet, clock, clock + 1000, clock + 105000, clock + 105000, clock + 225000).run();
  const trade = {
    kind: 'Liquidated', symbol: 'BTC', instrumentId: 0, isLong: false, leverage: 10, positionId: '27',
    marginRaw: '20000000000000000000', exitPriceRaw: '616685', adjustedPnlRaw: '-20000000000000000000',
    paperMintedRaw: '203683144464336862516', userPaidFeeRaw: '0',
    openedAtMs: clock + 4000, timestampMs: clock + 9000, txHash: transaction,
  };
  const event = {
    address: exchange,
    topics: ['0x0c859bc5db091ba3b9dc10c00f8dfc78b1f0b7e2566d107253ae67c069ae5de8', toBeHex(27, 32), zeroPadValue(wallet, 32)],
    data: '0x' + [616685n, 616724n, 0n, 200000000000000000n, 200000000000000000n].map(word => toBeHex(word, 32).slice(2)).join(''),
    logIndex: '0x4', removed: false,
  };
  t.mock.method(globalThis, 'fetch', async (address, options) => {
    const url = new URL(address);
    if (url.hostname === 'exchange.papertrade.xyz') {
      assert.equal(url.pathname, '/query/accounts/' + wallet + '/trades');
      return Response.json({ items: [trade], nextCursor: null });
    }
    const { method, params } = JSON.parse(options.body);
    let result;
    if (method === 'eth_chainId') result = '0x3e7';
    else if (method === 'eth_getTransactionReceipt') result = {
      blockHash: block, blockNumber: '0x90', status: '0x1', transactionHash: transaction, logs: [event],
    };
    else {
      assert.equal(method, 'eth_getBlockByNumber');
      result = params[0] === 'finalized' ? { number: '0x91' }
        : { number: '0x90', hash: block, timestamp: toBeHex(trade.timestampMs / 1000) };
    }
    return Response.json({ jsonrpc: '2.0', id: 1, result });
  });
  const verify = () => {
    const url = new URL('https://cabinet.invalid/api/protocol/verify');
    const request = new Request(url, { method: 'POST', body: JSON.stringify({ roundId: 'btc_ticket', transactionHash: transaction }) });
    return protocolApi(request, { DB: db }, 'player', url);
  };
  trade.kind = 'PositionClosed';
  assert.equal((await verify()).status, 422, 'a voluntary early close qualified');
  trade.kind = 'Liquidated';
  event.topics[2] = toBeHex(0, 32);
  assert.equal((await verify()).status, 422, 'a different owner qualified');
  event.topics[2] = zeroPadValue(wallet, 32);
  const [first, repeat] = await Promise.all([verify(), verify()]);
  assert.equal(first.status, 200);
  assert.equal(repeat.status, 200);
  const { receipt } = await first.json();
  assert.equal(receipt.closedAt, clock + 9000);
  assert.equal(receipt.adjustedPnlRaw, trade.adjustedPnlRaw);
  assert.equal(receipt.paperMintedRaw, trade.paperMintedRaw);
  assert.equal(await db.prepare('SELECT COUNT(*) AS total FROM protocol_draw_entries').first('total'), 1);
});
