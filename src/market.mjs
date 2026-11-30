export const MINUTE = 60_000;
export const MARKET_SOURCE = 'Hyperliquid mainnet BTC/ETH perpetuals';
const INFO_URL = 'https://api.hyperliquid.xyz/info';

async function info(body) {
  const response = await fetch(INFO_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error('Hyperliquid unavailable');
  return response.json();
}

function positive(value) {
  return typeof value === 'string' && /^\d{1,12}(?:\.\d{1,12})?$/.test(value) && Number(value) > 0;
}

export function exactCandle(data, asset, entryAt) {
  if (!Array.isArray(data)) return null;
  const matches = data.filter(candle => candle?.t === entryAt);
  if (matches.length !== 1) return null;
  const { s, i, t, T, o, h, l, c, n, v } = matches[0];
  if (s !== asset || i !== '1m' || T !== entryAt + MINUTE - 1 ||
      !Number.isSafeInteger(n) || n < 1 ||
      ![o, h, l, c].every(positive) ||
      Number(l) > Math.min(Number(o), Number(c)) ||
      Number(h) < Math.max(Number(o), Number(c))) return null;
  return { s, i, t, T, o, h, l, c, n, v: positive(v) ? v : null };
}

export async function fetchCandle(asset, entryAt) {
  try {
    const data = await info({
      type: 'candleSnapshot',
      req: { coin: asset, interval: '1m', startTime: entryAt, endTime: entryAt + MINUTE - 1 },
    });
    return exactCandle(data, asset, entryAt);
  } catch {
    return null;
  }
}

export const PAPER_MARKET_SOURCE = 'Papertrade BTC execution midpoint (HyperCore BBO)';
export const PAPER_SETTLEMENT_SOURCE = 'Papertrade BTC archived price history';
const MAX_LIVE_AGE = 10_000;
const PAPER_REGISTRY_URL = 'https://exchange.papertrade.xyz/state/trading';
const PAPER_EXCHANGE = '0x6cd5661646289fb6e65ea5c032310fded797d0a2';
const PAPER_ORACLE = '0xa9b4c7b7ca5835652d81e25739c870d49f39cc2e';
const EXCHANGE_ORACLE_GETTER = '0x7dc0d1d0'; // oracle()
const EXECUTION_PRICE_GETTER = '0xc0182669'; // uint32 HyperCore asset index
const MARKET_PRICE_STATE_GETTER = '0x766cd255'; // uint32 -> oracle, mark, bid, ask, scale
const BTC_INDEX = '0'.repeat(64);
const PAPER_CHAIN = '0x3e7';
const BTC_SCALE = 10n;
const RPC_URLS = ['https://rpc.hyperliquid.xyz/evm', 'https://rpc.hypurrscan.io'];
const HEX = /^0x(?:0|[a-f0-9][a-f0-9]*)$/;
const BLOCK_HASH = /^0x[a-f0-9]{64}$/;

async function rpc(endpoint, method, params) {
  const response = await fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'manual',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(2800),
  });
  if (!response.ok) throw new Error('HyperEVM RPC unavailable');
  const value = await response.json();
  if (value?.jsonrpc !== '2.0' || value.id !== 1 || value.error || value.result == null) {
    throw new Error('Invalid HyperEVM response');
  }
  return value.result;
}

async function paperRpc(run) {
  for (const endpoint of RPC_URLS) {
    try {
      const call = (method, args) => rpc(endpoint, method, args);
      if (await call('eth_chainId', []) !== PAPER_CHAIN) continue;
      const result = await run(call);
      if (result) return result;
    } catch {
      // Try the next public HyperEVM node on errors, including missing historical precompile state.
    }
  }
  return null;
}

async function blockAt(call, tag) {
  const block = await call('eth_getBlockByNumber', [tag, false]);
  if (!HEX.test(block.number) || !HEX.test(block.timestamp) ||
      !BLOCK_HASH.test(block.hash) || !BLOCK_HASH.test(block.parentHash) ||
      (tag !== 'latest' && tag !== block.number)) throw new Error('Invalid HyperEVM block');
  const height = Number(BigInt(block.number));
  const time = Number(BigInt(block.timestamp)) * 1000;
  if (!Number.isSafeInteger(height) || !Number.isSafeInteger(time) || time <= 0 || time > Date.now()) {
    throw new Error('Invalid block time or height');
  }
  return { height, time, hash: block.hash, parentHash: block.parentHash };
}

function decimal(raw) {
  return String(raw / BTC_SCALE) + '.' + String(raw % BTC_SCALE);
}

async function blockQuote(call, block) {
  // Current reads are for the ticker. Public nodes do not reliably replay historical oracle calls.
  const canonical = 'latest';
  const oracleAddress = await call('eth_call', [{ to: PAPER_EXCHANGE, data: EXCHANGE_ORACLE_GETTER }, canonical]);
  if (oracleAddress !== '0x' + '0'.repeat(24) + PAPER_ORACLE.slice(2)) throw new Error('Papertrade oracle changed');
  const [execution, state] = await Promise.all([
    call('eth_call', [{ to: PAPER_ORACLE, data: EXECUTION_PRICE_GETTER + BTC_INDEX }, canonical]),
    call('eth_call', [{ to: PAPER_ORACLE, data: MARKET_PRICE_STATE_GETTER + BTC_INDEX }, canonical]),
  ]);
  if (!/^0x[0-9a-f]{64}$/.test(execution) || !/^0x[0-9a-f]{320}$/.test(state)) {
    throw new Error('Invalid Papertrade oracle encoding');
  }
  const [,, bid, ask, scale] = state.slice(2).match(/.{64}/g).map(word => BigInt('0x' + word));
  const midpoint = BigInt(execution);
  if (bid <= 0n || ask < bid || ask > 9_999_999_999_999n ||
      scale !== BTC_SCALE || midpoint !== (bid + ask) / 2n) throw new Error('Invalid Papertrade BTC midpoint');
  return {
    chainId: 999, instrumentId: 0, blockNumber: block.height, blockHash: block.hash, time: block.time,
    oracleContract: PAPER_ORACLE, executionSelector: EXECUTION_PRICE_GETTER,
    bid: decimal(bid), ask: decimal(ask), price: decimal(midpoint),
  };
}

export async function paperLiveQuote() {
  return paperRpc(async call => {
    const block = await blockAt(call, 'latest');
    if (Date.now() - block.time > MAX_LIVE_AGE) return null;
    const quote = await blockQuote(call, block);
    return Date.now() - block.time <= MAX_LIVE_AGE ? { ...quote, observedAt: Date.now() } : null;
  });
}

export async function paperMarketRegistry(maxLeverage) {
  try {
    const response = await fetch(PAPER_REGISTRY_URL, {
      headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' }, redirect: 'manual',
      signal: AbortSignal.timeout(2800),
    });
    if (!response.ok) return null;
    const registry = await response.json();
    const markets = registry.instruments?.filter(candidate => candidate?.[0] === 0);
    const btc = markets?.[0];
    const controls = registry.intakeControls;
    if (registry.schemaVersion !== 1 || registry.exchange !== 'next' || registry.tradingPaused !== false ||
        !Number.isSafeInteger(registry.indexedThroughBlock) || registry.indexedThroughBlock <= 0 ||
        markets?.length !== 1 || btc[1] !== 'BTC' || btc[2] !== 0 || btc[3] !== '10' ||
        btc[4] !== true || !btc.slice(5, 9).every(flag => flag === false) || btc.length < 15 ||
        !Number.isSafeInteger(btc[14]) || btc[14] < maxLeverage ||
        !Number.isSafeInteger(registry.maximumLeverage) || registry.maximumLeverage < maxLeverage ||
        (controls !== undefined && (!Array.isArray(controls?.[2]) ||
          !controls[2].every(action => typeof action === 'string') || controls[2].includes('openPosition')))) return null;
    return { indexedThroughBlock: registry.indexedThroughBlock, maxLeverage: Math.min(btc[14], registry.maximumLeverage) };
  } catch {
    return null;
  }
}

export const PAPER_CHART_SOURCE = 'Papertrade BTC price history';
const HISTORY_URL = 'https://exchange.papertrade.xyz/query/markets/0/price-history';
const CHART_TILE = 360 * MINUTE;
const SETTLEMENT_INTERVAL = 1000;
const SETTLEMENT_TILE = 15 * MINUTE;

async function historyTile(start, tile, interval) {
  try {
    const end = start + tile;
    const query = new URLSearchParams({ fromMs: String(start), intervalMs: String(interval), toMs: String(end) });
    const queryUrl = HISTORY_URL + '?' + query;
    const response = await fetch(queryUrl, {
      headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(2800), redirect: 'manual',
    });
    if (!response.ok) return null;
    const history = await response.json();
    const { timeOffsetsMs: offsets, baseTimeMs, coverage, source, gapIndices, columns } = history;
    const size = tile / interval;
    if (history.series !== 'market:0' || history.aggregation !== 'last' || history.intervalMs !== interval ||
        history.fromMs !== start || history.toMs !== end || !Number.isSafeInteger(baseTimeMs) ||
        !Number.isSafeInteger(source?.asOfMs) || source.asOfMs > Date.now() ||
        typeof source.revision !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(source.revision) ||
        typeof source.generation !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(source.generation) ||
        !Number.isSafeInteger(coverage?.availableFromMs) || !Number.isSafeInteger(coverage?.availableToMs) ||
        coverage.availableFromMs < start || coverage.availableToMs > end ||
        !Array.isArray(offsets) || !Array.isArray(columns?.price) || columns.price.length !== offsets.length ||
        offsets.length > size || !Array.isArray(gapIndices) ||
        !gapIndices.every(index => Number.isSafeInteger(index) && index >= 0 && index <= offsets.length) ||
        !offsets.every((offset, i) => Number.isSafeInteger(offset) && offset >= 0 && (!i || offset > offsets[i - 1]))) {
      return null;
    }
    return { ...history, queryUrl };
  } catch {
    return null;
  }
}

function publishedBucket(history, i) {
  const offset = history.timeOffsetsMs[i];
  const bucketStart = history.baseTimeMs + offset;
  const bucketEnd = bucketStart + history.intervalMs;
  const value = history.columns.price[i];
  // gapIndices marks a break in coverage preceding an index. Be conservative
  // about the sample at the edge of a reported gap.
  if (!Number.isSafeInteger(bucketStart) || bucketStart % history.intervalMs ||
      bucketStart < history.fromMs || bucketStart < history.coverage.availableFromMs ||
      bucketEnd > history.toMs || bucketEnd > history.coverage.availableToMs ||
      bucketEnd > history.source.asOfMs + 1 || history.gapIndices.includes(i) ||
      !Number.isFinite(value) || !positive(String(value))) return null;
  return { bucketStart, bucketEnd, price: String(value) };
}

export async function paperBoundaryQuote(boundaryAt) {
  const now = Date.now();
  if (!Number.isSafeInteger(boundaryAt) || boundaryAt % MINUTE || boundaryAt + SETTLEMENT_INTERVAL > now) return null;
  const from = Math.floor(boundaryAt / SETTLEMENT_TILE) * SETTLEMENT_TILE;
  const history = await historyTile(from, SETTLEMENT_TILE, SETTLEMENT_INTERVAL);
  if (!history) return null;
  const i = history.timeOffsetsMs.indexOf(boundaryAt - history.baseTimeMs);
  if (i < 0) return null;
  const bucket = publishedBucket(history, i);
  if (!bucket) return null;
  const { asOfMs, revision, generation } = history.source;
  return {
    instrumentId: 0, boundaryAt, time: bucket.bucketEnd, ...bucket, queryUrl: history.queryUrl,
    series: history.series, aggregation: history.aggregation, intervalMs: history.intervalMs,
    tileFromMs: history.fromMs, tileToMs: history.toMs, baseTimeMs: history.baseTimeMs,
    bucketIndex: i, bucketOffsetMs: history.timeOffsetsMs[i], source: { asOfMs, revision, generation },
  };
}

async function chartTile(start) {
  const history = await historyTile(start, CHART_TILE, MINUTE);
  if (!history) return [];
  return history.timeOffsetsMs.flatMap((_, i) => {
    const bucket = publishedBucket(history, i);
    return bucket ? [{ time: bucket.bucketEnd, price: Number(bucket.price) }] : [];
  });
}

let historyCache;
export async function paperChartHistory(now = Date.now()) {
  if (historyCache && now >= historyCache.at && now - historyCache.at < 15_000) return historyCache.result;
  const start = Math.floor(now / CHART_TILE) * CHART_TILE;
  const current = await chartTile(start);
  const older = now - start < 30 * MINUTE ? await chartTile(start - CHART_TILE) : [];
  const btc = [...older, ...current].filter(point => point.time > now - 35 * MINUTE).slice(-30);
  const result = { source: PAPER_CHART_SOURCE, btc, asOf: btc.at(-1)?.time ?? null };
  historyCache = { at: now, result };
  return result;
}
