import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { Wallet } from 'ethers';
import { localDB } from '../scripts/local-db.mjs';
import { handleRequest } from '../src/app.mjs';

const site = 'https://arcade.example';

function device(env) {
  let cookie = '';
  return async function call(path, body) {
    const post = body !== undefined;
    const res = await handleRequest(new Request(site + path, {
      method: post ? 'POST' : 'GET',
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(post ? { 'Content-Type': 'application/json', Origin: site } : {}) },
      body: post ? JSON.stringify(body) : undefined,
    }), env);
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    return { status: res.status, data: await res.json(), headers: res.headers };
  };
}

test('new sessions retire a bounded number of expired session rows and never a live one', async t => {
  const DB = localDB(), env = { DB };
  t.after(() => DB.close());
  const count = where => DB.prepare('SELECT COUNT(*) AS n FROM slot_sessions WHERE ' + where).first('n');
  const now = Date.now();
  for (let i = 0; i < 120; i++) {
    await DB.prepare('INSERT INTO slot_sessions(token_hash,player_id,expires_at) VALUES (?,?,?)')
      .bind('expired-' + i, 'old-' + i, now - 1000 - i).run();
  }
  await DB.prepare('INSERT INTO slot_sessions(token_hash,player_id,expires_at) VALUES (?,?,?)')
    .bind('live', 'current', now + 60_000).run();

  // Three visitors without a cookie each receive a session.
  for (let i = 0; i < 3; i++) assert.equal((await device(env)('/api/wallet')).status, 200);
  assert.equal(await count('expires_at<=' + Date.now()), 0, 'expired rows are removed');
  assert.equal(await count("token_hash='live'"), 1, 'an unexpired session is kept');
  assert.equal(await count('expires_at>' + Date.now()), 4);

  // One request removes at most a fixed batch, so the clean-up cost per request stays bounded.
  for (let i = 0; i < 120; i++) {
    await DB.prepare('INSERT INTO slot_sessions(token_hash,player_id,expires_at) VALUES (?,?,?)')
      .bind('again-' + i, 'old-' + i, now - 1000 - i).run();
  }
  await device(env)('/api/wallet');
  const left = await count('expires_at<=' + Date.now());
  assert.ok(left > 0 && left < 120, 'one request removes some, not all, of a large backlog');
});

test('a wallet link and its wallet-type label are stored together or not at all', async t => {
  const inner = localDB();
  t.after(() => inner.close());
  let broken = true;
  const failing = (stmt, bad) => ({
    bind: (...values) => failing(stmt.bind(...values), bad),
    first: stmt.first, all: stmt.all,
    run: async () => { if (bad && broken) throw new Error('storage fault'); return stmt.run(); },
    execute: () => { if (bad && broken) throw new Error('storage fault'); return stmt.execute(); },
  });
  const DB = { ...inner, prepare: sql => failing(inner.prepare(sql), /INSERT INTO slot_privy_profiles/.test(sql)) };
  const env = { DB }, call = device(env), wallet = Wallet.createRandom(), address = wallet.address.toLowerCase();
  const { message } = (await call('/api/wallet/challenge', { address: wallet.address })).data;
  const body = { address: wallet.address, signature: await wallet.signMessage(message), providerType: 'session-ephemeral' };

  // The label write fails. A temporary wallet must not be left linked without the label that keeps it out of the draw.
  assert.equal((await call('/api/wallet/verify', body)).status, 503);
  assert.equal(await inner.prepare(`SELECT COUNT(*) AS n FROM slot_wallets w WHERE w.address=?
    AND NOT EXISTS (SELECT 1 FROM slot_privy_profiles x WHERE x.address=w.address)`).bind(address).first('n'), 0);

  // Nothing was consumed, so the same signed message completes once storage recovers.
  broken = false;
  const linked = await call('/api/wallet/verify', body);
  assert.equal(linked.status, 200);
  assert.equal(linked.data.providerType, 'session-ephemeral');
  assert.equal(await inner.prepare('SELECT provider_type FROM slot_privy_profiles WHERE address=?').bind(address).first('provider_type'),
    'session-ephemeral');
  assert.equal((await call('/api/wallet/verify', body)).status, 409);
});

test('the arcade may only be framed by itself', async t => {
  const DB = localDB();
  t.after(() => DB.close());
  for (const path of ['/healthz', '/api/treasury', '/']) {
    const res = await handleRequest(new Request(site + path), { DB }, null, () => new Response('page'));
    const ancestors = /(?:^|;)\s*frame-ancestors ([^;]*)/.exec(res.headers.get('content-security-policy'))?.[1].trim();
    assert.equal(ancestors, "'self'", path);
  }
});

test('every treasury command in the operator runbook is one the CLI accepts', () => {
  const runbook = readFileSync(new URL('../docs/operator-runbook.md', import.meta.url), 'utf8');
  const run = args => execFileSync(process.execPath, ['scripts/treasury.mjs', ...args],
    { cwd: new URL('../', import.meta.url), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const usage = run(['help']);
  const commands = [...runbook.matchAll(/^npm run treasury -- (\S+)(.*)$/gm)];
  assert.ok(commands.length >= 3);
  const placeholder = { '<VAULT_ADDRESS>': '0x00000000000000000000000000000000000000A1', '<AMOUNT_USDC>': '12.5' };
  for (const [line, action, rest] of commands) {
    assert.match(usage, new RegExp('^  treasury ' + action + '\\b', 'm'), line);
    if (!action.startsWith('fund-')) continue;
    const args = rest.trim().split(/\s+/).map(word => placeholder[word] ?? word);
    const [approve, fund] = JSON.parse(run([action, ...args]));
    assert.equal(approve.chainId, 999, line);
    assert.equal(fund.to, placeholder['<VAULT_ADDRESS>'], line);
  }
});
