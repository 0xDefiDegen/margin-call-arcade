import assert from 'node:assert/strict';
import test from 'node:test';
import { Signature, Wallet } from 'ethers';
import { localDB } from '../scripts/local-db.mjs';
import { handleRequest } from '../src/app.mjs';

const site = 'https://arcade.example';
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

function device(env, origin = site) {
  let cookie = '';
  async function call(path, body, headers = {}) {
    const post = body !== undefined;
    const res = await handleRequest(new Request(origin + path, {
      method: post ? 'POST' : 'GET',
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(post ? { 'Content-Type': 'application/json', Origin: origin } : {}), ...headers },
      body: post ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined
    }), env);
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    return { status: res.status, data: await res.json(), setCookie };
  }
  call.cookie = () => cookie;
  call.challenge = async wallet => (await call('/api/wallet/challenge', { address: wallet.address })).data.message;
  call.link = async (wallet, extra = {}) => call('/api/wallet/verify',
    { address: wallet.address, signature: await wallet.signMessage(await call.challenge(wallet)), ...extra });
  return call;
}

test('a claimed Privy embedded wallet is recorded as a temporary session wallet, because no Privy SDK can vouch for its key', async t => {
  const DB = localDB(), env = { DB };
  t.after(() => DB.close());
  const call = device(env), wallet = Wallet.createRandom();
  // A tab still running the older client reports its in-tab temporary key as 'privy-embedded'.
  const linked = await call.link(wallet, { providerType: 'privy-embedded' });
  assert.equal(linked.status, 200);
  assert.equal(linked.data.providerType, 'session-ephemeral');
  assert.equal((await call('/api/wallet')).data.providerType, 'session-ephemeral');
  assert.equal(await DB.prepare('SELECT provider_type FROM slot_privy_profiles WHERE address=?')
    .bind(wallet.address.toLowerCase()).first('provider_type'), 'session-ephemeral');
  // A browser wallet keeps its own label, and unknown labels are not trusted as given.
  const other = device(env), browser = Wallet.createRandom();
  assert.equal((await other.link(browser, { providerType: 'privy-external' })).data.providerType, 'privy-external');
  const third = device(env);
  assert.equal((await third.link(Wallet.createRandom(), { providerType: { $ne: 1 }, privyUserId: 7, email: ['x'] })).data.providerType, 'injected');
});

test('a sign-in message is single-use, expiring, and bound to its session, address, signer and site', async t => {
  const DB = localDB(), env = { DB };
  t.after(() => DB.close());
  const call = device(env), wallet = Wallet.createRandom(), stranger = Wallet.createRandom();
  const address = wallet.address;

  const first = await call('/api/wallet');
  assert.match(first.setCookie, /^__Host-mca=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
  const before = call.cookie();

  const message = await call.challenge(wallet);
  assert.match(message, /^arcade\.example wants you to sign in with your Ethereum account:\n0x[0-9a-fA-F]{40}\n/);
  assert.match(message, /\nURI: https:\/\/arcade\.example\nVersion: 1\nChain ID: 999\nNonce: [a-f0-9]{32}\nIssued At: \S+\nExpiration Time: \S+$/);
  assert.notEqual(await call.challenge(wallet), message, 'each challenge carries a fresh nonce');
  const current = await call.challenge(wallet);
  const signature = await wallet.signMessage(current);

  // Superseded message, wrong signer, wrong address, malformed and malleable signatures.
  assert.equal((await call('/api/wallet/verify', { address, signature: await wallet.signMessage(message) })).status, 403);
  assert.equal((await call('/api/wallet/verify', { address, signature: await stranger.signMessage(current) })).status, 403);
  assert.equal((await call('/api/wallet/verify', { address: stranger.address, signature })).status, 409);
  const parts = Signature.from(signature);
  const highS = parts.r + (N - BigInt(parts.s)).toString(16).padStart(64, '0') + (parts.v === 27 ? '1c' : '1b');
  for (const bad of [highS, 7, null, ['x'], {}, '0x', '0x' + '00'.repeat(65)]) {
    assert.equal((await call('/api/wallet/verify', { address, signature: bad })).status, 400);
  }
  for (const bad of [7, null, ['x'], {}, '0x', address.toLowerCase().replace('0x', '0X')]) {
    assert.equal((await call('/api/wallet/challenge', { address: bad })).status, 400);
  }
  for (const body of ['[1]', '5', 'null', '{"address":']) {
    assert.equal((await call('/api/wallet/challenge', body)).status, 400);
  }
  assert.equal((await call('/api/wallet/challenge', { address, pad: 'x'.repeat(20000) })).status, 413);

  // Another session, and the same wallet on another site, cannot use this signature.
  const second = device(env);
  assert.equal((await second('/api/wallet/verify', { address, signature })).status, 409);
  await second.challenge(wallet);
  assert.equal((await second('/api/wallet/verify', { address, signature })).status, 403);
  const elsewhere = device(env, 'https://other.example');
  await elsewhere.challenge(wallet);
  assert.equal((await elsewhere('/api/wallet/verify', { address, signature })).status, 403);

  // Cross-site posts are refused before any wallet code runs.
  for (const Origin of ['https://evil.example', 'null', 'https://arcade.example.evil.example']) {
    assert.equal((await call('/api/wallet/verify', { address, signature }, { Origin })).status, 403);
    assert.equal((await call('/api/wallet/unlink', {}, { Origin })).status, 403);
  }
  assert.equal((await call('/api/wallet/unlink', {}, { 'Sec-Fetch-Site': 'cross-site', Origin: '' })).status, 403);

  // An expired message is refused even with a valid signature.
  await DB.prepare('UPDATE slot_wallet_challenges SET expires_at=? WHERE address=?').bind(Date.now() - 1, address.toLowerCase()).run();
  assert.equal((await call('/api/wallet/verify', { address, signature })).status, 409);
  assert.equal(await DB.prepare('SELECT COUNT(*) AS n FROM slot_wallets').first('n'), 0);

  // Double submit: one request links, the replay does not, and the session token rotates.
  const fresh = await wallet.signMessage(await call.challenge(wallet));
  const compact = Signature.from(fresh).compactSerialized;
  const [one, two] = await Promise.all([
    call('/api/wallet/verify', { address, signature: fresh }),
    call('/api/wallet/verify', { address, signature: compact })
  ]);
  assert.deepEqual([one.status, two.status].sort(), [200, 409]);
  assert.equal((await call('/api/wallet/verify', { address, signature: fresh })).status, 409);
  assert.notEqual(call.cookie(), before);
  const stale = await handleRequest(new Request(site + '/api/wallet', { headers: { Cookie: before } }), env);
  assert.equal((await stale.json()).address, null, 'the pre-link session token no longer works');

  // The linked player cannot switch wallets in place, and nobody else can take the address without its key.
  assert.equal((await call('/api/wallet/challenge', { address: stranger.address })).status, 409);
  const thief = device(env);
  await thief.challenge(wallet);
  assert.equal((await thief('/api/wallet/verify', { address, signature: await stranger.signMessage(await thief.challenge(wallet)) })).status, 403);
  assert.equal((await thief('/api/wallet')).data.address, null);
  const owner = await DB.prepare('SELECT player_id FROM slot_wallets WHERE address=?').bind(address.toLowerCase()).first('player_id');

  // Unlinking signs this device out; the address stays with its owner and needs a fresh signature to return.
  const gone = call.cookie();
  assert.equal((await call('/api/wallet/unlink', {})).data.address, null);
  assert.equal((await call('/api/wallet')).data.address, null);
  const revoked = await handleRequest(new Request(site + '/api/wallet', { headers: { Cookie: gone } }), env);
  assert.equal((await revoked.json()).address, null);
  assert.equal((await call.link(wallet)).status, 200);
  assert.equal(await DB.prepare('SELECT player_id FROM slot_wallets WHERE address=?').bind(address.toLowerCase()).first('player_id'), owner);
  assert.equal(await DB.prepare('SELECT COUNT(*) AS n FROM slot_wallets').first('n'), 1);
});
