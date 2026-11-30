import assert from 'node:assert/strict';
import test from 'node:test';
import { localDB } from '../scripts/local-db.mjs';
import { handleRequest } from '../src/app.mjs';
import { createPrivyEmbeddedProvider } from '../src/protocol-signer.mjs';

test('Privy wallet config and embedded EIP-1193 provider complete challenge-verify-readback flow', async () => {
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
    providerType: 'privy-embedded',
    privyUserId: provider.privyUserId,
    email: provider.email
  });
  assert.equal(verified.status, 200);
  assert.equal(verified.data.address, address.toLowerCase());
  assert.equal(verified.data.providerType, 'privy-embedded');
  assert.equal(verified.data.email, 'player@margincall.arcade');
  assert.equal(verified.data.privyUserId, provider.privyUserId);

  const readback = await call('/api/wallet');
  assert.equal(readback.status, 200);
  assert.equal(readback.data.address, address.toLowerCase());
  assert.equal(readback.data.providerType, 'privy-embedded');
  assert.equal(readback.data.email, 'player@margincall.arcade');

  const unlinked = await call('/api/wallet/unlink', {});
  assert.equal(unlinked.status, 200);
  assert.equal(unlinked.data.address, null);
});
