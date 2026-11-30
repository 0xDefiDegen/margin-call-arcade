import { concat, keccak256, solidityPackedKeccak256, ZeroHash } from 'ethers';
import { fetchBeacon } from 'drand-client';

export const CHAIN = '04f1e9062b8a81f848fded9c12306733282b2727ecced50032187751166ec8c3';
const INFO = {
  hash: CHAIN, genesis_time: 1727521075, period: 3, schemeID: 'bls-bn254-unchained-on-g1',
  public_key: '07e1d1d335df83fa98462005690372c643340060d205306a9aa8106b6bd0b3820557ec32c2ad488e4d4f6008f89a346f18492092ccc0d594610de2732c8b808f0095685ae3a85ba243747b1b2f426049010f6b73a0cf1d389351d5aaaa1047f6297d3a4f9749b33eb2d904c9d9ebf17224150ddd7abd7567a9bec6c74480ee0b'
};

export const beaconTime = round => (INFO.genesis_time + (round - 1) * INFO.period) * 1000;
export const futureRound = now => Math.floor((Math.floor(now/1000) + 90 - INFO.genesis_time) / INFO.period) + 2;
export const beaconUrl = round => 'https://api.drand.sh/' + CHAIN + '/public/' + round;
export async function verifiedBeacon(round, fetcher = fetch) {
  for (const host of ['https://api.drand.sh','https://api2.drand.sh','https://api3.drand.sh']) {
    try {
      return await fetchBeacon({
        options: {disableBeaconVerification:false}, chain: () => ({info:async () => INFO}),
        get: async () => {
          const r = await fetcher(host + '/' + CHAIN + '/public/' + round, {signal:AbortSignal.timeout(4500)});
          if (!r.ok) throw new Error('Beacon unavailable.');
          return r.json();
        }
      }, round);
    } catch { /* Each relay must supply the same signed round. */ }
  }
  throw new Error('The signed beacon is unavailable.');
}

export function rosterTree(weekMs, addresses) {
  const wallets = addresses.map(a => a.toLowerCase());
  if (wallets.some((a,i) => !/^0x[0-9a-f]{40}$/.test(a) || (i && wallets[i-1] >= a))) throw new Error('The draw roster must be strictly sorted and unique.');
  const layers = [wallets.map((a,i) => solidityPackedKeccak256(['uint64','uint32','address'],[weekMs/1000,i,a]))];
  while (layers.at(-1).length > 1) {
    const a=layers.at(-1), parents=[];
    for (let i=0;i<a.length;i+=2) parents.push(keccak256(concat([a[i],a[i+1] ?? a[i]])));
    layers.push(parents);
  }
  return {root:layers.at(-1)[0] ?? ZeroHash, proof(index) {
    if (!Number.isInteger(index) || index<0 || index>=wallets.length) throw new Error('Index outside the draw.');
    const siblings=[];
    for (const layer of layers.slice(0,-1)) { siblings.push(layer[index^1] ?? layer[index]); index=Math.floor(index/2); }
    return siblings;
  }};
}

export function winningIndex(randomness, weekMs, root, count) {
  if (!Number.isSafeInteger(count) || count<1 || count>0xffffffff) throw new Error('Invalid entrant count.');
  const n=BigInt(count), threshold=(1n<<256n) % n;
  const seed=randomness.startsWith('0x') ? randomness : '0x'+randomness;
  for (let counter=0;counter<=0xffffffff;counter++) {
    const sample=BigInt(solidityPackedKeccak256(['bytes32','uint64','bytes32','uint32'],[seed,weekMs/1000,root,counter]));
    if (sample>=threshold) return Number(sample%n);
  }
  throw new Error('Rejection sampling exhausted.');
}
