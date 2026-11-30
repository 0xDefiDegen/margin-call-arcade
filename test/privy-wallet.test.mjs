import assert from 'node:assert/strict';
import test from 'node:test';
import { localDB } from '../scripts/local-db.mjs';
import { handleRequest } from '../src/app.mjs';
import { createPrivyEmbeddedProvider } from '../src/protocol-signer.mjs';
import { tickDraw } from '../src/draw.mjs';
import { weekStart, WEEK, MARKET_TIMEOUT } from '../src/game-rules.mjs';

test('wallet config and the temporary session provider complete challenge-verify-readback, labelled as ephemeral', async () => {
  const DB = localDB();
  const env = {
    DB,
    PRIVY_APP_ID: 'clprivy_arcade_test_app',
    PRIVY_CLIENT_ID: 'client_arcade_test',
    HYPEREVM_RPC_URL: 'https://rpc.hyperliquid.xyz/evm'
  };
  const origin = 'https://arcade.example';
  let cookie = '';

  async function call(path, body) {
    const res = await handleRequest(
      new Request(origin + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          ...(cookie ? { Cookie: cookie } : {}),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json', Origin: origin })
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      }),
      env
    );
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    return { status: res.status, data: await res.json() };
  }

  const cfg = await call('/api/wallet/config');
  assert.equal(cfg.status, 200);
  assert.equal(cfg.data.privyAppId, 'clprivy_arcade_test_app');
  assert.equal(cfg.data.chainId, 999);
  assert.equal(cfg.data.embeddedWallets, true);

  const provider = createPrivyEmbeddedProvider({
    email: 'player@margincall.arcade',
    appId: cfg.data.privyAppId,
    chainId: cfg.data.chainId
  });
  // Without the Privy SDK the provider is a throwaway in-memory key and must say so.
  assert.equal(provider.isPrivy, false);
  assert.equal(provider.isEphemeral, true);
  assert.equal(provider.providerType, 'session-ephemeral');
  assert.equal(provider.privyUserId, null);
  await assert.rejects(
    provider.request({ method: 'eth_sendTransaction', params: [{ to: '0x' + '1'.repeat(40) }] }),
    error => /Do not send funds/.test(error.message) && !/^Fund /.test(error.message)
  );
  const accounts = await provider.request({ method: 'eth_requestAccounts' });
  assert.equal(accounts.length, 1);
  assert.equal(await provider.request({ method: 'eth_chainId' }), '0x3e7');

  const address = accounts[0];
  const challenge = await call('/api/wallet/challenge', { address });
  assert.equal(challenge.status, 200);
  assert.match(challenge.data.message, /Link this wallet to Margin Call Arcade/);

  const hexPayload = '0x' + Buffer.from(challenge.data.message, 'utf8').toString('hex');
  const signature = await provider.request({
    method: 'personal_sign',
    params: [hexPayload, address]
  });

  const verified = await call('/api/wallet/verify', {
    address,
    signature,
    providerType: provider.providerType,
    privyUserId: provider.privyUserId,
    email: provider.email
  });
  assert.equal(verified.status, 200);
  assert.equal(verified.data.address, address.toLowerCase());
  assert.equal(verified.data.providerType, 'session-ephemeral');
  assert.equal(verified.data.email, 'player@margincall.arcade');
  assert.equal(verified.data.privyUserId, provider.privyUserId);

  const readback = await call('/api/wallet');
  assert.equal(readback.status, 200);
  assert.equal(readback.data.address, address.toLowerCase());
  assert.equal(readback.data.providerType, 'session-ephemeral');
  assert.equal(readback.data.email, 'player@margincall.arcade');

  const unlinked = await call('/api/wallet/unlink', {});
  assert.equal(unlinked.status, 200);
  assert.equal(unlinked.data.address, null);
});

test('a temporary session wallet never enters a USDC draw roster', async () => {
  const DB = localDB();
  const env = { DB };
  try {
    const now = Date.now(), w = weekStart(now) - WEEK;
    const kept = '0x' + '0'.repeat(39) + '1', lost = '0x' + '0'.repeat(39) + '2';
    for (const [player, address] of [['keeper', kept], ['session', lost]]) {
      await DB.prepare('INSERT INTO slot_wallets VALUES(?,?,?)').bind(player, address, w + 10).run();
      const id = crypto.randomUUID();
      await DB.prepare(`INSERT INTO game_rounds(id,player_id,request_id,commitment,seed,digest,client_nonce,max_leverage,asset,direction,leverage,status,created_at,entry_at,close_at,week_start,settled_at,pnl_units)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id, player, id, id, id, id, id, 1, 'BTC', 'up', 1, 'won', w + 1000, w + 2000, w + 3000, w, w + 4000, 50).run();
    }
    await DB.prepare('INSERT INTO slot_privy_profiles VALUES(?,?,?,?,?)').bind(lost, 'session-ephemeral', null, null, now).run();
    await tickDraw(env, Math.max(now, w + WEEK + MARKET_TIMEOUT + 1));
    const roster = (await DB.prepare('SELECT address FROM slot_draw_entries WHERE week_start=?').bind(w).all()).results.map(r => r.address);
    assert.deepEqual(roster, [kept]);
    assert.equal((await DB.prepare('SELECT entries FROM slot_draw_weeks WHERE week_start=?').bind(w).first()).entries, 1);
  } finally { DB.close(); }
});
