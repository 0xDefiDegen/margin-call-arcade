import { MINUTE } from './market.mjs';

export const POINT_SCALE = 100;
export const START_POINTS = 1000;
export const STAKE_POINTS = 100;
export const WEEK_LIMIT = 20;
export const MAX_LEVERAGE = 100;
export const WAIT_FOR_CANDLE = 3000;
export const MARKET_TIMEOUT = 5 * MINUTE;
export const WEEK = 7 * 24 * 60 * MINUTE;
const FIRST_MONDAY = 4 * 24 * 60 * MINUTE;
const encoder = new TextEncoder();

export const ALGORITHM = {
  version: 'margin-call-arcade-v1',
  commitment: 'Lowercase hex SHA-256 of the 32 raw server-seed bytes.',
  digest: 'HMAC-SHA-256 with the 32 raw server-seed bytes as key. Message is the UTF-8 encoding of JSON.stringify(["margin-call-arcade-v1", requestId, clientNonce, maxLeverage, entryAt, counter]), starting at counter 0.',
  asset: 'Digest byte 0 even gives BTC, odd gives ETH.',
  direction: 'Digest byte 1 even gives up, odd gives down.',
  leverage: 'Read digest bytes 2 and 3 as an unsigned big-endian integer. If it is at least 65536 - (65536 % maxLeverage), increment counter and recompute the entire digest. Otherwise leverage is 1 + integer % maxLeverage.',
  settlement: 'Use the open, high, low and close of the exact closed 1-minute mainnet Hyperliquid perpetual candle at entryAt. An adverse move of at least 1/leverage at its high or low busts the round for -100 points. Otherwise multiply the signed fractional close/open change by leverage and the 100 point stake. Cap at ±100 points and round to the nearest hundredth, ties away from zero.',
};

export const PAPER_ALGORITHM = {
  ...ALGORITHM,
  version: 'margin-call-arcade-v2',
  digest: ALGORITHM.digest.replace('margin-call-arcade-v1', 'margin-call-arcade-v2'),
  asset: 'Every round uses the Papertrade BTC market (instrument 0).',
  settlement: 'Use Papertrade’s published BTC market:0 price-history series at 1-second resolution. At each precommitted UTC minute boundary, use the last observation from the exact 1-second bucket starting at the boundary, once it is complete and covered by the provider. Missing buckets are never substituted. At close only, an adverse move of at least 1/leverage busts for -100 points. Otherwise multiply the signed fractional price change by leverage and the 100-point stake, cap at ±100 points and round to hundredths, ties away from zero.',
};

const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
const unhex = value => Uint8Array.from(value.match(/../g), byte => Number.parseInt(byte, 16));

export function weekStart(time) {
  return Math.floor((time - FIRST_MONDAY) / WEEK) * WEEK + FIRST_MONDAY;
}

export async function seedHash(seed) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', unhex(seed))));
}

export function randomSeed() {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}

export async function drawRound(seed, requestId, clientNonce, maxLeverage, entryAt, algorithm = ALGORITHM) {
  const key = await crypto.subtle.importKey('raw', unhex(seed), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const limit = 65536 - (65536 % maxLeverage);
  for (let counter = 0; ; counter += 1) {
    const message = encoder.encode(JSON.stringify([algorithm.version, requestId, clientNonce, maxLeverage, entryAt, counter]));
    const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, message));
    const roll = 256 * digest[2] + digest[3];
    if (roll >= limit) continue;
    return {
      digest: hex(digest),
      asset: algorithm.version === ALGORITHM.version && digest[0] % 2 !== 0 ? 'ETH' : 'BTC',
      direction: digest[1] % 2 === 0 ? 'up' : 'down',
      leverage: 1 + roll % maxLeverage,
    };
  }
}

// Price strings are scaled as integers so decimal rounding and exact bust thresholds are reproducible.
function priceUnits(value) {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(12, '0'));
}

export function settleRound(candle, direction, leverage) {
  const isUp = direction === 'up';
  const lev = BigInt(leverage);
  const open = priceUnits(candle.o);
  const close = priceUnits(candle.c);
  const adverse = isUp ? open - priceUnits(candle.l) : priceUnits(candle.h) - open;
  const liquidationPrice = Number(candle.o) * (leverage + (isUp ? -1 : 1)) / leverage;
  const stake = BigInt(STAKE_POINTS * POINT_SCALE);
  if (adverse * lev >= open) return { status: 'busted', pnlUnits: -Number(stake), liquidationPrice };
  const move = isUp ? close - open : open - close;
  const numerator = (move < 0n ? -move : move) * lev * stake;
  const rounded = (2n * numerator + open) / (2n * open);
  const points = Number(rounded > stake ? stake : rounded);
  return {
    status: move === 0n ? 'push' : move > 0n ? 'won' : 'lost',
    pnlUnits: move < 0n ? -points : points,
    liquidationPrice,
  };
}

export function settlePaperRound(entry, close, direction, leverage) {
  return settleRound({ o: entry.price, h: close.price, l: close.price, c: close.price }, direction, leverage);
}
