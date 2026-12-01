import { concat, id, keccak256, Signature, TypedDataEncoder, verifyTypedData } from 'ethers';

const CLOSE_ACTION = 'closePositions';
const CLOSE_FIELDS = [
  { name: 'user', type: 'address' }, { name: 'positionIds', type: 'uint256[]' },
  { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint64' }
];
const SIG = /^0x[a-f0-9]{130}$/i;
const POSITION = /^(0|[1-9][0-9]{0,77})$/;
const INTENT_PREFIX = id('papertrade:intent-id:v2');

function typedClose(context, message) {
  return {
    // 'String' is the venue's actual exchange domain name (as in its published client), not a placeholder.
    domain: { name: 'String', version: '1', chainId: context.chainId, verifyingContract: context.exchange },
    primaryType: 'Close',
    types: { Close: CLOSE_FIELDS },
    message
  };
}

function nonce() {
  const bytes = crypto.getRandomValues(new Uint8Array(3));
  const seed = bytes[0] * 65536 + bytes[1] * 256 + bytes[2];
  return String(Math.max(1, seed) * 256);
}

function order(db, roundId, action) {
  return db.prepare('SELECT * FROM protocol_native_orders WHERE round_id = ? AND action = ?')
    .bind(roundId, action).first();
}

async function assertOpenPosition(context, db, ticket, wallet, registration, position) {
  const openedOrder = await order(db, ticket.round_id, 'openPosition');
  if (!openedOrder?.intent_id || openedOrder.session_key !== registration.session_key
    || openedOrder.builder !== registration.builder) {
    throw new context.Error(409, 'This ticket has no previously opened cabinet position. Manage open positions in Papertrade.');
  }
  const snapshot = await context.accountSnapshot(wallet);
  const now = Math.floor(Date.now() / 1000);
  if (!snapshot.sessionKeys?.some(([address, expiry]) =>
    address.toLowerCase() === registration.session_key && Number(expiry) > now)) {
    throw new context.Error(409, 'The cabinet’s existing Papertrade key is unavailable. Close the position directly in Papertrade.');
  }
  if (!snapshot.openPositions.some(item =>
    String(item[0]) === position && item[1] === ticket.instrument_id && item[9]?.toLowerCase() === openedOrder.intent_id)) {
    throw new context.Error(409, 'This is not the open Papertrade position tied to the ticket. Check existing positions in Papertrade.');
  }
}

async function prepareClose(context, db, ticket, wallet, registration, input) {
  const position = input.positionId;
  if (typeof position !== 'string' || !POSITION.test(position) || BigInt(position) >= 2n ** 256n) {
    throw new context.Error(400, 'Select the position to close.');
  }
  await assertOpenPosition(context, db, ticket, wallet, registration, position);
  const now = Math.floor(Date.now() / 1000);
  const deadline = now + 3599;
  const message = { user: wallet, positionIds: [position], nonce: nonce(), deadline: String(deadline) };
  await db.prepare(`INSERT INTO protocol_native_orders
    (round_id, action, builder, session_key, position_id, message, deadline)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(round_id, action) DO UPDATE SET builder = excluded.builder, session_key = excluded.session_key,
    position_id = excluded.position_id, message = excluded.message, deadline = excluded.deadline
    WHERE protocol_native_orders.intent_id IS NULL AND protocol_native_orders.deadline < ?`)
    .bind(ticket.round_id, CLOSE_ACTION, registration.builder, registration.session_key, position,
      JSON.stringify(message), deadline, now).run();
  const saved = await order(db, ticket.round_id, CLOSE_ACTION);
  if (saved.builder !== registration.builder || saved.session_key !== registration.session_key || saved.position_id !== position) {
    throw new context.Error(409, 'A different close is pending for this ticket. Check the account or continue in Papertrade.');
  }
  return { order: typedClose(context, JSON.parse(saved.message)), intentId: saved.intent_id };
}

async function forwardClose(context, signed, intentId) {
  const response = await fetch(context.exchangeUrl + '/intents', {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    signal: AbortSignal.timeout(12_000),
    body: JSON.stringify({ action: CLOSE_ACTION, signed })
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.ok === false || data?.error || data?.intentId?.toLowerCase() !== intentId || data.action !== CLOSE_ACTION) {
    throw new context.Error(409, 'Papertrade did not confirm intake. Check Papertrade activity before attempting another close.');
  }
  return { intentId, state: typeof data.state === 'string' ? data.state : 'accepted' };
}

async function submitClose(context, db, ticket, wallet, registration, input) {
  if (typeof input.signature !== 'string' || !SIG.test(input.signature)) {
    throw new context.Error(400, 'Sign the prepared Papertrade close with the existing session key.');
  }
  const saved = await order(db, ticket.round_id, CLOSE_ACTION);
  if (!saved || saved.builder !== registration.builder || saved.session_key !== registration.session_key) {
    throw new context.Error(409, 'The prepared Papertrade close is unavailable.');
  }
  const { domain, types, message } = typedClose(context, JSON.parse(saved.message));
  if (message.user !== wallet || message.positionIds?.length !== 1 || message.positionIds[0] !== saved.position_id
    || Number(message.deadline) !== saved.deadline) {
    throw new context.Error(409, 'The prepared close does not match this position.');
  }
  let signature, signer;
  try {
    signature = Signature.from(input.signature);
    signer = verifyTypedData(domain, types, message, signature).toLowerCase();
  } catch {
    throw new context.Error(400, 'The Papertrade signature is invalid.');
  }
  if (signer !== registration.session_key) throw new context.Error(403, 'The Papertrade signature does not match the existing key.');
  const intentId = keccak256(concat([INTENT_PREFIX, TypedDataEncoder.hash(domain, types, message), signer]));
  if (saved.submitted_at) return { intentId, state: 'accepted' };
  await assertOpenPosition(context, db, ticket, wallet, registration, saved.position_id);
  if (saved.deadline <= Math.floor(Date.now() / 1000)) throw new context.Error(409, 'The signed Papertrade close expired.');
  const result = await db.prepare(`UPDATE protocol_native_orders SET intent_id = ?
    WHERE round_id = ? AND action = ? AND message = ? AND (intent_id IS NULL OR intent_id = ?)
      AND EXISTS (SELECT 1 FROM slot_wallets WHERE player_id = ? AND address = ? AND verified_at = ?)`)
    .bind(intentId, ticket.round_id, CLOSE_ACTION, saved.message, intentId, ticket.player_id, wallet, ticket.wallet_verified_at).run();
  if (!result.meta.changes) throw new context.Error(409, 'The prepared Papertrade close or linked wallet changed.');
  const relayed = await forwardClose(context, { ...message, v: String(signature.v), r: signature.r, s: signature.s }, intentId);
  await db.prepare('UPDATE protocol_native_orders SET submitted_at = ? WHERE round_id = ? AND action = ? AND intent_id = ?')
    .bind(Date.now(), ticket.round_id, CLOSE_ACTION, intentId).run();
  return relayed;
}

export async function nativeOrder(context, db, ticket, wallet, stage, input) {
  if (input.action !== CLOSE_ACTION) throw new context.Error(410, 'The Papertrade archive only supports closing existing positions.');
  const registration = await order(db, ticket.round_id, 'registerSessionKey');
  if (!registration?.intent_id) throw new context.Error(409, 'Close this existing position directly in Papertrade.');
  return stage === 'prepare' ? prepareClose(context, db, ticket, wallet, registration, input)
    : submitClose(context, db, ticket, wallet, registration, input);
}

export async function nativeOrderView(db, roundId) {
  const { results } = await db.prepare('SELECT action, intent_id, position_id FROM protocol_native_orders WHERE round_id = ?')
    .bind(roundId).all();
  if (!results.length) return null;
  const by = Object.fromEntries(results.map(result => [result.action, result]));
  return {
    registerIntentId: by.registerSessionKey?.intent_id ?? null,
    openIntentId: by.openPosition?.intent_id ?? null,
    closeIntentId: by.closePositions?.intent_id ?? null,
    positionId: by.closePositions?.position_id ?? by.openPosition?.position_id ?? null
  };
}
