import { formatUnits, Interface, zeroPadValue, toBeHex } from 'ethers';
import { nativeOrder, nativeOrderView } from './protocol-native.mjs';

const EXCHANGE_URL = 'https://exchange.papertrade.xyz';
const TRADE_URL = EXCHANGE_URL + '/trade';
const BUILDER_APPLICATION_URL = EXCHANGE_URL + '/builders';
const RPC_URLS = [
  'https://rpc.hyperliquid.xyz/evm',
  'https://hyperliquid.drpc.org',
  'https://rpc.hypurrscan.io',
  'https://rpc.hyperlend.finance'
];
const RPC_NODE_TIMEOUT_MS = 1800;
const EXCHANGE = '0x6cd5661646289fb6e65ea5c032310fded797d0a2';
const REGISTRY = '0xfdc6550436dd75ce8a0b145f935b7d3a64f53248';
const CHAIN_ID = 999;
const CLOSE_TOPIC = '0x87902ed2451849f465fc4d36a01d7f5c67b53af12f63ee85d2814a2d582f89bf';
const LIQUIDATED_TOPIC = '0x0c859bc5db091ba3b9dc10c00f8dfc78b1f0b7e2566d107253ae67c069ae5de8';
const ADDRESS = /^0x[a-f0-9]{40}$/i;
const HASH = /^0x[a-f0-9]{64}$/i;
const HEX_NUMBER = /^0x[a-f0-9]+$/i;
const UNSIGNED = /^(0|[1-9][0-9]{0,77})$/;
const SIGNED = /^-?(0|[1-9][0-9]{0,77})$/;
const ROUND_ID = /^[a-z0-9_-]{1,100}$/i;
const ARCHIVE_REASON = 'New real-money spins are unavailable. Papertrade does not enforce the cabinet’s blind profit target. Existing positions and receipts are available for recovery.';
const BUILDER_FEES_ABI = new Interface([
  'function builderFees(address) view returns (uint256)',
  'function claimBuilderFees()'
]);
const REGISTRY_ABI = new Interface([
  'function isApproved(address) view returns (bool)',
  'function feeRate() view returns (uint256)'
]);

class ProtocolError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(value, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
}

async function publicGet(path, signal = AbortSignal.timeout(8000)) {
  const response = await fetch(EXCHANGE_URL + path, {
    headers: { Accept: 'application/json' },
    redirect: 'manual',
    signal
  });
  if (!response.ok) throw new Error('Papertrade query failed.');
  return response.json();
}

async function hyperEvmRead(read) {
  let pending;
  for (const url of RPC_URLS) {
    const signal = AbortSignal.timeout(RPC_NODE_TIMEOUT_MS);
    async function rpc(method, params) {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 }),
        redirect: 'manual',
        signal
      });
      if (!response.ok) throw new Error('HyperEVM query failed.');
      const envelope = await response.json();
      if (envelope?.jsonrpc !== '2.0' || envelope.id !== 1 || Object.hasOwn(envelope, 'error')
        || !Object.hasOwn(envelope, 'result')) throw new Error('Invalid HyperEVM response.');
      return envelope.result;
    }
    try {
      if (hexNumber(await rpc('eth_chainId', [])) !== BigInt(CHAIN_ID)) continue;
      return await read(rpc);
    } catch (error) {
      if (error instanceof ProtocolError) {
        if (error.status !== 409) throw error;
        pending ??= error;
      }
    }
  }
  if (pending) throw pending;
  throw new Error('No HyperEVM RPC returned a usable result.');
}

async function contractRead(abi, address, method, args = []) {
  return hyperEvmRead(async rpc => {
    const result = await rpc('eth_call', [{ to: address, data: abi.encodeFunctionData(method, args) }, 'latest']);
    return abi.decodeFunctionResult(method, result)[0];
  });
}

function configuredBuilder(env) {
  const address = env.PAPERTRADE_BUILDER_ADDRESS;
  return typeof address === 'string' && ADDRESS.test(address) && !/^0x0+$/i.test(address)
    ? address.toLowerCase() : null;
}

export async function readBuilderStatus(env) {
  const address = configuredBuilder(env);
  const creditRead = address
    ? contractRead(BUILDER_FEES_ABI, EXCHANGE, 'builderFees', [address])
    : Promise.resolve(null);
  const [rateResult, approvalResult, creditResult] = await Promise.allSettled([
    contractRead(REGISTRY_ABI, REGISTRY, 'feeRate'),
    address ? contractRead(REGISTRY_ABI, REGISTRY, 'isApproved', [address]) : Promise.resolve(null),
    creditRead
  ]);
  const rate = rateResult.status === 'fulfilled' ? rateResult.value : null;
  const credit = creditResult.status === 'fulfilled' ? creditResult.value : null;
  return {
    address,
    approved: approvalResult.status === 'fulfilled' ? approvalResult.value : null,
    rateBps: rate === null ? null : Number(rate) / 1e14,
    claimableUsdc: credit === null ? null : formatUnits(credit, 18),
    applicationUrl: BUILDER_APPLICATION_URL
  };
}

export async function unsignedBuilderClaim(env) {
  const status = await readBuilderStatus(env);
  if (!status.address) throw new Error('Configure the public Papertrade project builder address.');
  if (status.claimableUsdc === null) throw new Error('Papertrade builder credit could not be verified on HyperEVM.');
  if (!/[1-9]/.test(status.claimableUsdc)) throw new Error('The builder has no claimable Papertrade fees.');
  // Accrued fees remain claimable if the registry later removes a builder.
  return { chainId: CHAIN_ID, to: EXCHANGE, from: status.address,
    data: BUILDER_FEES_ABI.encodeFunctionData('claimBuilderFees'), value: '0x0' };
}

async function walletFor(db, playerId) {
  if (!playerId) return null;
  return db.prepare('SELECT address, verified_at FROM slot_wallets WHERE player_id = ?').bind(playerId).first();
}

function requireWallet(wallet) {
  if (!wallet || !ADDRESS.test(wallet.address)) throw new ProtocolError(401, 'Link your HyperEVM wallet first.');
  return wallet.address.toLowerCase();
}

async function accountSnapshot(wallet) {
  const response = await fetch(EXCHANGE_URL + '/state/user/live?wallet=' + wallet, {
    headers: { Accept: 'text/event-stream' },
    redirect: 'manual',
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    throw new Error('Papertrade account stream unavailable.');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error('Papertrade account stream ended.');
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > 1_000_000) throw new Error('Papertrade snapshot too large.');
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        const lines = buffer.slice(0, boundary.index).split(/\r?\n/);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        if (!lines.includes('event: wallet')) continue;
        const data = JSON.parse(lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n'));
        if (data.address?.toLowerCase() !== wallet || !Array.isArray(data.openPositions)) {
          throw new Error('Papertrade returned a mismatched wallet snapshot.');
        }
        return data;
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

function positionsFrom(snapshot) {
  return snapshot.openPositions.map(([positionId, instrumentId, isLong, useDebt, entryPriceRaw, marginRaw,
    leverage, bustPriceRaw, openedAtMs, intentId]) => ({
    positionId, instrumentId, isLong, useDebt, entryPriceRaw, marginRaw, leverage, bustPriceRaw, openedAtMs, intentId,
    recoveryUrl: instrumentId === 0 ? TRADE_URL + '/btc' : instrumentId === 1 ? TRADE_URL + '/eth' : TRADE_URL
  }));
}

async function tradesFor(wallet, cursor) {
  const query = new URLSearchParams({ filter: 'all', limit: '75' });
  if (cursor) query.set('cursor', cursor);
  const page = await publicGet('/query/accounts/' + wallet + '/trades?' + query);
  if (!Array.isArray(page.items)) throw new Error('Papertrade trade history unavailable.');
  return page;
}

async function accountFor(db, playerId, wallet) {
  const [snapshot, trades] = await Promise.all([accountSnapshot(wallet), tradesFor(wallet)]);
  const positions = positionsFrom(snapshot);
  if (positions.length) {
    const { results } = await db.prepare(`SELECT o.intent_id FROM protocol_native_orders o
      JOIN protocol_tickets t ON t.round_id = o.round_id
      WHERE o.action = 'openPosition' AND o.intent_id IS NOT NULL AND o.position_id IS NULL
      AND t.player_id = ? AND t.wallet = ?`).bind(playerId, wallet).all();
    const pending = new Set(results.map(row => row.intent_id));
    const recovery = [];
    for (const position of positions) {
      const intentId = typeof position.intentId === 'string' ? position.intentId.toLowerCase() : null;
      if (!pending.has(intentId) || !UNSIGNED.test(String(position.positionId))) continue;
      recovery.push(db.prepare('UPDATE protocol_native_orders SET position_id = ? WHERE intent_id = ? AND position_id IS NULL')
        .bind(String(position.positionId), intentId));
    }
    if (recovery.length) await db.batch(recovery);
  }
  return {
    wallet,
    account: {
      indexedThroughBlock: snapshot.indexedThroughBlock,
      indexedThroughTimestamp: snapshot.indexedThroughTimestamp,
      balanceRaw: snapshot.balance,
      queuedRaw: snapshot.queued,
      lockedRaw: snapshot.locked,
      funds: snapshot.funds,
      paper: snapshot.paper
    },
    positions,
    trades: trades.items
  };
}

async function bodyOf(request) {
  const raw = await request.text();
  if (raw.length > 4096) throw new ProtocolError(413, 'Papertrade request is too large.');
  try {
    const body = JSON.parse(raw);
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw new ProtocolError(400, 'Send a JSON object.');
  }
}

function roundIdOf(value) {
  if (typeof value !== 'string' || !ROUND_ID.test(value)) throw new ProtocolError(400, 'Enter a valid round ID.');
  return value;
}

function ticketView(ticket) {
  return ticket ? {
    roundId: ticket.round_id,
    wallet: ticket.wallet,
    asset: ticket.asset,
    instrumentId: ticket.instrument_id,
    direction: ticket.direction,
    leverage: ticket.leverage,
    minimumMarginRaw: ticket.minimum_margin_raw,
    openedAfter: ticket.opened_after,
    openBy: ticket.open_by,
    closeAfter: ticket.close_after,
    closeBy: ticket.close_by,
    recoveryUrl: TRADE_URL + '/' + ticket.asset.toLowerCase()
  } : null;
}

async function readTicket(db, playerId, wallet, roundId) {
  return db.prepare(`SELECT t.* FROM protocol_tickets t JOIN slot_wallets w ON w.player_id = t.player_id
    AND w.address = t.wallet AND w.verified_at = t.wallet_verified_at
    WHERE t.round_id = ? AND t.player_id = ? AND t.wallet = ?`).bind(roundId, playerId, wallet).first();
}

async function recentTickets(db, playerId, wallet) {
  const rows = await db.prepare(`SELECT t.round_id, t.close_by FROM protocol_tickets t
    JOIN slot_wallets w ON w.player_id = t.player_id AND w.address = t.wallet AND w.verified_at = t.wallet_verified_at
    WHERE t.player_id = ? AND t.wallet = ? ORDER BY t.created_at DESC, t.round_id DESC LIMIT 20`).bind(playerId, wallet).all();
  return rows.results;
}

function unsignedRaw(value) {
  if (typeof value !== 'string' || !UNSIGNED.test(value)) throw new Error('Invalid Papertrade market amount.');
  return BigInt(value);
}

async function tradingState() {
  const state = await publicGet('/state/trading', AbortSignal.timeout(4500));
  if (state.schemaVersion !== 1 || typeof state.tradingPaused !== 'boolean' ||
    !Array.isArray(state.instruments)) throw new Error('Invalid Papertrade market state.');
  const blocked = state.intakeControls === undefined ? [] : state.intakeControls?.[2];
  if (!Array.isArray(blocked) || blocked.some(action => typeof action !== 'string')) {
    throw new Error('Invalid Papertrade intake controls.');
  }
  const minimum = state.minimumLeverage ?? 0;
  const maximum = state.maximumLeverage ?? 0;
  if (![minimum, maximum].every(value => Number.isInteger(value) && value >= 0 && value <= 1000)) {
    throw new Error('Invalid Papertrade leverage limits.');
  }
  return { state, blocked, minimum, maximum };
}

function marketFor(trading, asset) {
  const { state, blocked, minimum, maximum } = trading;
  const instruments = state.instruments.filter(row => Array.isArray(row) && row[1] === asset);
  if (!instruments.length) return { available: false, reason: 'Papertrade has no listed market for this ticket.', directions: [] };
  if (instruments.length !== 1) throw new Error('Ambiguous Papertrade instrument.');
  const [instrumentId, , , , active, paused, terminal, retired, closeOnly, , , , , , cap, maxPositionRaw,
    , , , longOi, shortOi, longCap, shortCap] = instruments[0];
  if (!Number.isInteger(instrumentId) || instrumentId < 0 || instrumentId > 0xffffffff ||
    !Number.isInteger(cap) || cap < 1 || cap > 1000 ||
    ![active, paused, terminal, retired, closeOnly].every(value => typeof value === 'boolean')) {
    throw new Error('Invalid Papertrade instrument.');
  }
  const minLeverage = Math.max(1, minimum);
  const minimumSize = unsignedRaw(state.minimumTradeSizeRaw);
  const minimumNotional = unsignedRaw(state.minimumOpenNotionalRaw);
  const maximumPosition = unsignedRaw(maxPositionRaw);
  const marginCap = minimumSize === 0n ? cap : Number(maximumPosition / minimumSize);
  const maxLeverage = Math.min(cap, maximum || cap, marginCap);
  const directions = [];
  // Directional open interest and caps share the venue's units.
  if (unsignedRaw(longOi) < unsignedRaw(longCap)) directions.push('up');
  if (unsignedRaw(shortOi) < unsignedRaw(shortCap)) directions.push('down');
  const available = !state.tradingPaused && active && !paused && !terminal && !retired && !closeOnly
    && !blocked.includes('openPosition') && directions.length > 0 && maxLeverage >= minLeverage
    && maximumPosition >= minimumNotional;
  return { available, instrumentId, minLeverage, maxLeverage, directions: available ? directions : [],
    minimumTradeSizeRaw: minimumSize.toString(), minimumOpenNotionalRaw: minimumNotional.toString(),
    maximumPositionNotionalRaw: maximumPosition.toString(),
    reason: available ? null : 'Papertrade is pausing new positions for this market.' };
}

async function currentMarket() {
  try {
    return marketFor(await tradingState(), 'BTC');
  } catch {
    return { available: false, reason: 'Papertrade market limits are temporarily unavailable.', directions: [] };
  }
}

function tradeMatches(ticket, trade) {
  const liquidated = trade.kind === 'Liquidated';
  return (liquidated || trade.kind === 'PositionClosed')
    && trade.instrumentId === ticket.instrument_id
    && trade.symbol === ticket.asset
    && trade.isLong === (ticket.direction === 'up')
    && trade.leverage === ticket.leverage
    && Number.isSafeInteger(trade.openedAtMs) && trade.openedAtMs >= ticket.opened_after && trade.openedAtMs < ticket.open_by
    && Number.isSafeInteger(trade.timestampMs) && trade.timestampMs >= trade.openedAtMs && trade.timestampMs <= ticket.close_by
    && (liquidated || trade.timestampMs >= ticket.close_after)
    && typeof trade.positionId === 'string' && UNSIGNED.test(trade.positionId)
    && BigInt(trade.positionId) < 2n ** 256n
    && typeof trade.exitPriceRaw === 'string' && UNSIGNED.test(trade.exitPriceRaw)
    && typeof trade.adjustedPnlRaw === 'string' && SIGNED.test(trade.adjustedPnlRaw)
    && typeof trade.paperMintedRaw === 'string' && UNSIGNED.test(trade.paperMintedRaw)
    && typeof trade.userPaidFeeRaw === 'string' && UNSIGNED.test(trade.userPaidFeeRaw);
}

async function findTrades(wallet, transaction, ticket, positionId) {
  let cursor;
  const matches = new Map();
  for (let page = 0; page < 8; page++) {
    const { items, nextCursor } = await tradesFor(wallet, cursor);
    for (const trade of items) {
      if (trade?.txHash?.toLowerCase() === transaction && (!positionId || trade.positionId === positionId)
        && tradeMatches(ticket, trade)) matches.set(trade.positionId, trade);
    }
    const last = items.at(-1);
    if (!nextCursor || nextCursor === cursor || last?.timestampMs < ticket.opened_after) break;
    cursor = nextCursor;
  }
  return [...matches.values()];
}

function hexNumber(value) {
  if (typeof value !== 'string' || !HEX_NUMBER.test(value)) throw new Error('Bad on-chain number.');
  return BigInt(value);
}

async function confirmedReceipt(transaction) {
  return hyperEvmRead(async rpc => {
    const [receipt, finalized] = await Promise.all([
      rpc('eth_getTransactionReceipt', [transaction]),
      rpc('eth_getBlockByNumber', ['finalized', false])
    ]);
    if (!receipt || !finalized || hexNumber(receipt.blockNumber) > hexNumber(finalized.number)) {
      throw new ProtocolError(409, 'Wait for HyperEVM finality and try again.');
    }
    if (receipt.transactionHash?.toLowerCase() !== transaction || !HASH.test(receipt.blockHash)
      || !Array.isArray(receipt.logs)) throw new Error('Invalid HyperEVM receipt.');
    // Read finality and canonicality from the same verified chain node.
    const block = await rpc('eth_getBlockByNumber', [receipt.blockNumber, false]);
    if (!block || block.hash?.toLowerCase() !== receipt.blockHash.toLowerCase()
      || hexNumber(block.number) !== hexNumber(receipt.blockNumber)) {
      throw new ProtocolError(409, 'The receipt is not in the confirmed HyperEVM chain.');
    }
    if (hexNumber(receipt.status) !== 1n) throw new ProtocolError(422, 'This transaction did not settle successfully.');
    return { receipt, closedAt: Number(hexNumber(block.timestamp)) * 1000 };
  });
}

export function matchingCloseLog(receipt, wallet, trade) {
  const liquidated = trade.kind === 'Liquidated';
  if (liquidated && (!UNSIGNED.test(trade.marginRaw) || BigInt(trade.marginRaw) <= 0n
    || BigInt(trade.adjustedPnlRaw) !== -BigInt(trade.marginRaw) || trade.userPaidFeeRaw !== '0')) return null;
  const position = toBeHex(trade.positionId, 32).toLowerCase();
  const owner = zeroPadValue(wallet, 32).toLowerCase();
  const found = receipt.logs.filter(log => {
    if (log.removed || log.address?.toLowerCase() !== EXCHANGE || log.topics?.length !== 3
      || log.topics[0]?.toLowerCase() !== (liquidated ? LIQUIDATED_TOPIC : CLOSE_TOPIC) || log.topics[1]?.toLowerCase() !== position
      || log.topics[2]?.toLowerCase() !== owner || !/^0x[a-f0-9]{320}$/i.test(log.data)) return false;
    const word = index => BigInt('0x' + log.data.slice(2 + index * 64, 2 + (index + 1) * 64));
    if (word(0) !== BigInt(trade.exitPriceRaw)) return false;
    if (liquidated) return true;
    return BigInt.asIntN(256, word(2)) === BigInt(trade.adjustedPnlRaw)
      && word(4) === BigInt(trade.userPaidFeeRaw);
  });
  return found.length === 1 && HEX_NUMBER.test(found[0].logIndex) ? hexNumber(found[0].logIndex).toString() : null;
}

function receiptView(row) {
  return {
    roundId: row.round_id,
    transactionHash: row.transaction_hash,
    positionId: row.position_id,
    closedAt: row.closed_at,
    verifiedAt: row.verified_at,
    paperMintedRaw: row.paper_minted_raw,
    adjustedPnlRaw: row.adjusted_pnl_raw,
    userPaidFeeRaw: row.user_paid_fee_raw
  };
}

async function verifyTrade(db, playerId, wallet, body) {
  const roundId = roundIdOf(body.roundId);
  if (typeof body.transactionHash !== 'string' || !HASH.test(body.transactionHash)) {
    throw new ProtocolError(400, 'Enter the 32-byte HyperEVM close transaction hash.');
  }
  const transaction = body.transactionHash.toLowerCase();
  const position = body.positionId;
  if (position !== undefined && (typeof position !== 'string' || !UNSIGNED.test(position) || BigInt(position) >= 2n ** 256n)) {
    throw new ProtocolError(400, 'Enter a valid Papertrade position ID.');
  }
  const ticket = await readTicket(db, playerId, wallet, roundId);
  if (!ticket) throw new ProtocolError(404, 'No matching ticket for this round and wallet.');
  const lookup = db.prepare('SELECT * FROM protocol_receipts WHERE round_id = ? AND player_id = ? AND wallet = ?')
    .bind(roundId, playerId, wallet);
  const existing = await lookup.first();
  if (existing) {
    if (existing.transaction_hash !== transaction || (position && existing.position_id !== position)) {
      throw new ProtocolError(409, 'This round already has a different confirmed settlement.');
    }
    return existing;
  }
  const { receipt, closedAt } = await confirmedReceipt(transaction);
  if (closedAt < ticket.opened_after || closedAt > ticket.close_by) {
    throw new ProtocolError(422, 'This transaction settled outside the ticket’s lifetime.');
  }
  const trades = await findTrades(wallet, transaction, ticket, position);
  const verified = trades.filter(trade => trade.timestampMs === closedAt).map(trade => ({
    trade, logIndex: matchingCloseLog(receipt, wallet, trade)
  })).filter(item => item.logIndex !== null);
  if (verified.length === 0) {
    throw new ProtocolError(422, 'No indexed Papertrade close or liquidation matches this ticket. Check the wallet and timing, or retry after indexing.');
  }
  if (verified.length > 1) throw new ProtocolError(409, 'Several positions match. Select the Papertrade position ID.');
  const { trade, logIndex } = verified[0];
  await db.prepare(`INSERT INTO protocol_receipts (round_id, player_id, wallet, transaction_hash, log_index, position_id,
    closed_at, verified_at, paper_minted_raw, adjusted_pnl_raw, user_paid_fee_raw)
    SELECT t.round_id, t.player_id, t.wallet, ?, ?, ?, ?, ?, ?, ?, ? FROM protocol_tickets t
    JOIN slot_wallets w ON w.player_id = t.player_id AND w.address = t.wallet AND w.verified_at = t.wallet_verified_at
    WHERE t.round_id = ? AND t.player_id = ? AND t.wallet = ?
    ON CONFLICT DO NOTHING`)
    .bind(transaction, logIndex, trade.positionId, closedAt, Math.max(closedAt, Date.now()),
      trade.paperMintedRaw, trade.adjustedPnlRaw, trade.userPaidFeeRaw, roundId, playerId, wallet).run();
  const saved = await lookup.first();
  if (!saved || saved.transaction_hash !== transaction || saved.position_id !== trade.positionId) {
    throw new ProtocolError(409, 'This close was already used or its ticket wallet changed.');
  }
  return saved;
}

async function storedReceipt(db, roundId, playerId, wallet) {
  const row = await db.prepare('SELECT * FROM protocol_receipts WHERE round_id = ? AND player_id = ? AND wallet = ?')
    .bind(roundId, playerId, wallet).first();
  return row ? receiptView(row) : null;
}

export async function protocolApi(request, env, playerId, url) {
  try {
    const path = url.pathname.slice('/api/protocol/'.length);
    const method = request.method;
    if ((['roll', 'roll/convert'].includes(path) && method === 'POST') || (path === 'preview' && method === 'GET')) {
      throw new ProtocolError(410, ARCHIVE_REASON);
    }
    const wallet = await walletFor(env.DB, playerId);
    if (path === 'status' && method === 'GET') {
      const [builder, market, recent] = await Promise.all([
        readBuilderStatus(env), currentMarket(), wallet ? recentTickets(env.DB, playerId, wallet.address) : []
      ]);
      return json({ chainId: CHAIN_ID, exchangeUrl: TRADE_URL + '/btc', mode: 'archive', canOpen: false, canCloseExisting: true,
        reason: ARCHIVE_REASON, wallet: wallet?.address ?? null, builder, market,
        latestTicketRoundId: recent[0]?.round_id ?? null, latestTicketCloseBy: recent[0]?.close_by ?? null,
        recentTicketRoundIds: recent.map(ticket => ticket.round_id), guestRoll: null });
    }
    if (path === 'account' && method === 'GET') return json(await accountFor(env.DB, playerId, requireWallet(wallet)));
    if (path === 'ticket' && method === 'GET') {
      const address = requireWallet(wallet);
      const id = url.searchParams.get('roundId');
      const roundId = id === null ? (await recentTickets(env.DB, playerId, address))[0]?.round_id : roundIdOf(id);
      const ticket = roundId ? await readTicket(env.DB, playerId, address, roundId) : null;
      const [receipt, native] = ticket
        ? await Promise.all([storedReceipt(env.DB, ticket.round_id, playerId, address), nativeOrderView(env.DB, ticket.round_id)])
        : [null, null];
      return json({ ticket: ticketView(ticket), receipt, native, guestRoll: null });
    }
    if ((path === 'native/prepare' || path === 'native/submit') && method === 'POST') {
      const input = await bodyOf(request);
      if (input.action === 'registerSessionKey' || input.action === 'openPosition') throw new ProtocolError(410, ARCHIVE_REASON);
      const address = requireWallet(wallet);
      const ticket = await readTicket(env.DB, playerId, address, roundIdOf(input.roundId));
      if (!ticket) throw new ProtocolError(404, 'No matching ticket for this round and wallet.');
      const context = { Error: ProtocolError, chainId: CHAIN_ID, exchange: EXCHANGE, exchangeUrl: EXCHANGE_URL, accountSnapshot };
      return json(await nativeOrder(context, env.DB, ticket, address, path.split('/')[1], input));
    }
    if (path === 'verify' && method === 'POST') {
      return json({ receipt: receiptView(await verifyTrade(env.DB, playerId, requireWallet(wallet), await bodyOf(request))) });
    }
    return json({ error: 'Papertrade route not found.' }, 404);
  } catch (error) {
    if (error instanceof ProtocolError) return json({ error: error.message }, error.status);
    return json({ error: 'Papertrade or HyperEVM data is temporarily unavailable. Try again shortly.' }, 503);
  }
}
