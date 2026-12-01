import { getAddress, verifyMessage } from 'ethers';
import { ApiError, hexRandom, input, json, sha256Hex } from './http.mjs';

const LIFETIME = 90 * 86400;
const MAX_CHALLENGE_AGE = 5 * 60_000;
const EXPIRED_SWEEP = 50;
const VALID_PROVIDERS = new Set(['privy-embedded', 'privy-external', 'injected', 'session-ephemeral']);

function cookieKey(url) { return url.protocol === 'https:' ? '__Host-mca' : 'mca_lan'; }

async function ensurePrivyTable(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS slot_privy_profiles(
    address TEXT PRIMARY KEY,
    provider_type TEXT NOT NULL,
    privy_user_id TEXT,
    email TEXT,
    updated_at INTEGER NOT NULL
  )`).run();
}

async function issueSession(db, url, playerId = crypto.randomUUID(), guestRollSource = null) {
  const token = hexRandom(32);
  const hash = await sha256Hex(token);
  const now = Date.now();
  // Each new session retires a bounded number of expired ones, so the table cannot grow without limit.
  await db.prepare('DELETE FROM slot_sessions WHERE token_hash IN (SELECT token_hash FROM slot_sessions WHERE expires_at<=? LIMIT ?)')
    .bind(now, EXPIRED_SWEEP).run();
  await db.prepare('INSERT INTO slot_sessions(token_hash,player_id,expires_at,guest_roll_source) VALUES (?,?,?,?)')
    .bind(hash, playerId, now + LIFETIME * 1000, guestRollSource).run();
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return {playerId, hash, guestRollSource, cookie:cookieKey(url)+'='+token+'; Path=/; HttpOnly; SameSite=Lax; Max-Age='+LIFETIME+secure};
}

export async function existingSession(request, env, url, now = Date.now()) {
  const name = cookieKey(url);
  const raw = (request.headers.get('cookie') || '').split(';').map(x=>x.trim()).find(x=>x.startsWith(name+'='))?.slice(name.length+1);
  if (raw && /^[a-f0-9]{64}$/.test(raw)) {
    const hash = await sha256Hex(raw);
    const row = await env.DB.prepare('SELECT player_id, guest_roll_source FROM slot_sessions WHERE token_hash=? AND expires_at>?').bind(hash, now).first();
    if (row) return {playerId:row.player_id, hash, guestRollSource:row.guest_roll_source};
  }
  return null;
}

export async function session(request, env, url) {
  return await existingSession(request, env, url) ?? issueSession(env.DB,url);
}

function publicAddress(value) {
  try { return getAddress(value).toLowerCase(); } catch { throw new ApiError(400,'Choose a valid Ethereum wallet address.'); }
}

export async function walletApi(request, env, auth, url) {
  const db=env.DB, path=url.pathname, now=Date.now();
  if (path==='/api/wallet/config' && request.method==='GET') {
    return json({
      privyAppId: env.PRIVY_APP_ID || null,
      privyClientId: env.PRIVY_CLIENT_ID || null,
      chainId: 999,
      chainName: 'HyperEVM',
      rpcUrl: env.HYPEREVM_RPC_URL || 'https://rpc.hyperliquid.xyz/evm',
      papertradeExchangeUrl: env.PAPERTRADE_EXCHANGE_URL || 'https://exchange.papertrade.xyz',
      embeddedWallets: true,
      loginMethods: ['email', 'wallet', 'google', 'twitter', 'discord', 'passkey']
    });
  }
  const linked=await db.prepare('SELECT address FROM slot_wallets WHERE player_id=?').bind(auth.playerId).first();
  if (path==='/api/wallet' && request.method==='GET') {
    let profile = null;
    if (linked?.address) {
      await ensurePrivyTable(db);
      profile = await db.prepare('SELECT provider_type, privy_user_id, email FROM slot_privy_profiles WHERE address=?').bind(linked.address).first();
    }
    return json({
      address:linked?.address??null,
      chainId:999,
      ...(profile ? { providerType: profile.provider_type, privyUserId: profile.privy_user_id, email: profile.email } : {})
    });
  }
  if (request.method!=='POST') throw new ApiError(405,'Use a wallet sign-in action.');
  if (path==='/api/wallet/unlink') {
    const fresh=await issueSession(db,url);
    await db.prepare('DELETE FROM slot_sessions WHERE token_hash=?').bind(auth.hash).run();
    Object.assign(auth,fresh);
    return json({address:null,chainId:999});
  }
  const data=await input(request);
  const address=publicAddress(data.address);
  if (linked && linked.address!==address) throw new ApiError(409,'Disconnect the current wallet before switching.');
  if (path==='/api/wallet/challenge') {
    const expires=now+MAX_CHALLENGE_AGE;
    const message=[
      url.host+' wants you to sign in with your Ethereum account:',getAddress(address),'',
      'Link this wallet to Margin Call Arcade. A qualifying weekly draw entry publishes this wallet address in the draw roster. This signature authorises sign-in only.','',
      'URI: '+url.origin,'Version: 1','Chain ID: 999','Nonce: '+hexRandom(16),
      'Issued At: '+new Date(now).toISOString(),'Expiration Time: '+new Date(expires).toISOString()
    ].join('\n');
    await db.prepare('INSERT INTO slot_wallet_challenges(player_id,address,message,expires_at) VALUES(?,?,?,?) ON CONFLICT(player_id) DO UPDATE SET address=excluded.address,message=excluded.message,expires_at=excluded.expires_at')
      .bind(auth.playerId,address,message,expires).run();
    return json({message,expiresAt:expires});
  }
  if (path!=='/api/wallet/verify') throw new ApiError(404,'Unknown wallet action.');
  const challenge=await db.prepare('SELECT message FROM slot_wallet_challenges WHERE player_id=? AND address=? AND expires_at>?').bind(auth.playerId,address,now).first();
  if (!challenge) throw new ApiError(409,'Request a fresh sign-in message.');
  let signer;
  try { signer=verifyMessage(challenge.message,data.signature).toLowerCase(); } catch { throw new ApiError(400,'The wallet signature is invalid.'); }
  if (signer!==address) throw new ApiError(403,'The signature belongs to a different wallet.');
  // The unique message is consumed with wallet registration and its wallet-type label in one transaction.
  const binds=[auth.playerId,address,challenge.message,Date.now()];
  let profile = null;
  if (data.providerType || data.privyUserId || data.email) {
    const claimed = VALID_PROVIDERS.has(data.providerType) ? data.providerType : 'injected';
    // No Privy SDK is bundled, so a claimed embedded wallet is the in-tab temporary key: keep it out of USDC rosters.
    const providerType = claimed === 'privy-embedded' ? 'session-ephemeral' : claimed;
    const privyUserId = typeof data.privyUserId === 'string' ? data.privyUserId.slice(0, 120) : null;
    const email = typeof data.email === 'string' ? data.email.trim().toLowerCase().slice(0, 160) : null;
    await ensurePrivyTable(db);
    profile = { providerType, privyUserId, email };
  }
  const results=await db.batch([
    db.prepare(`INSERT OR IGNORE INTO slot_wallets(player_id,address,verified_at)
      SELECT player_id,address,? FROM slot_wallet_challenges WHERE player_id=? AND address=? AND message=? AND expires_at>?
      AND NOT EXISTS (SELECT 1 FROM cabinet_test_wallet_merges WHERE guest_id=slot_wallet_challenges.player_id)`).bind(binds[3],...binds),
    db.prepare(`INSERT OR IGNORE INTO slot_guest_draw_links(player_id,address,verified_at)
      SELECT c.player_id,c.address,? FROM slot_wallet_challenges c JOIN slot_wallets w ON w.address=c.address
      WHERE c.player_id=? AND c.address=? AND c.message=? AND c.expires_at>? AND w.player_id!=c.player_id
      AND NOT EXISTS(SELECT 1 FROM slot_wallets linked WHERE linked.player_id=c.player_id)`).bind(binds[3],...binds),
    db.prepare(`INSERT OR IGNORE INTO cabinet_test_wallet_merges(guest_id,owner_id,merged_at)
      SELECT c.player_id,w.player_id,? FROM slot_wallet_challenges c
      JOIN slot_guest_draw_links g ON g.player_id=c.player_id AND g.address=c.address
      JOIN slot_wallets w ON w.address=g.address
      WHERE c.player_id=? AND c.address=? AND c.message=? AND c.expires_at>? AND w.player_id!=c.player_id
      AND NOT EXISTS (SELECT 1 FROM slot_wallets linked WHERE linked.player_id=c.player_id)`).bind(binds[3],...binds),
    db.prepare(`UPDATE slot_sessions SET player_id=(
      SELECT owner_id FROM cabinet_test_wallet_merges WHERE guest_id=slot_sessions.player_id
      ),guest_roll_source=COALESCE(guest_roll_source,token_hash) WHERE token_hash=? AND player_id=? AND EXISTS (
        SELECT 1 FROM cabinet_test_wallet_merges m JOIN slot_wallets w ON w.player_id=m.owner_id
        JOIN slot_wallet_challenges c ON c.player_id=m.guest_id AND c.address=w.address
        WHERE c.player_id=? AND c.address=? AND c.message=? AND c.expires_at>?
      )`).bind(auth.hash,auth.playerId,...binds),
    ...(profile ? [db.prepare(`INSERT INTO slot_privy_profiles(address, provider_type, privy_user_id, email, updated_at)
      SELECT c.address, ?, ?, ?, ? FROM slot_wallet_challenges c
      WHERE c.player_id=? AND c.address=? AND c.message=? AND c.expires_at>?
      AND EXISTS (SELECT 1 FROM slot_wallets w WHERE w.address=c.address)
      ON CONFLICT(address) DO UPDATE SET
      provider_type=excluded.provider_type,
      privy_user_id=COALESCE(excluded.privy_user_id, slot_privy_profiles.privy_user_id),
      email=COALESCE(excluded.email, slot_privy_profiles.email),
      updated_at=excluded.updated_at`).bind(profile.providerType, profile.privyUserId, profile.email, binds[3], ...binds)] : []),
    db.prepare('DELETE FROM slot_wallet_challenges WHERE player_id=? AND address=? AND message=? AND expires_at>?').bind(...binds)
  ]);
  if (!results.at(-1).meta.changes) throw new ApiError(409,'This sign-in message has expired or was already used.');
  const owner=await db.prepare('SELECT player_id FROM slot_wallets WHERE address=?').bind(address).first();
  if (!owner) throw new ApiError(409,'The wallet link changed. Reconnect to continue.');
  const fresh=await issueSession(db,url,owner.player_id,auth.guestRollSource ?? (linked ? null : auth.hash));
  await db.prepare('DELETE FROM slot_sessions WHERE token_hash=?').bind(auth.hash).run();
  Object.assign(auth,fresh);
  const merge=results[2].meta.changes && await db.prepare(`SELECT m.refunded_micros,a.balance_micros
    FROM cabinet_test_wallet_merges m JOIN cabinet_test_accounts a ON a.player_id=m.owner_id
    WHERE m.guest_id=?`).bind(binds[0]).first();
  return json({
    address,
    chainId:999,
    ...(profile ?? {}),
    ...(merge ? {cabinet:{balanceUsdc:merge.balance_micros/1e6,
      refundedStakeUsdc:merge.refunded_micros/1e6}} : {})
  });
}
