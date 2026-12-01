import { formatUnits, isAddress, sha256 } from 'ethers';
import { ApiError, json } from './http.mjs';
import { tickGame } from './game.mjs';
import { weekStart, WEEK, MARKET_TIMEOUT } from './game-rules.mjs';
import { beaconTime, beaconUrl, futureRound, rosterTree, verifiedBeacon, winningIndex } from './draw-math.mjs';
import { encodeVaultClaim, vaultStatus, vaultInterface } from './vault.mjs';
import { stakingStatus } from './staking.mjs';

const ELIGIBLE = `SELECT COALESCE(origin_player_id,player_id) AS player_id FROM cabinet_test_positions WHERE created_at>=? AND created_at<?
  UNION SELECT player_id FROM protocol_draw_entries WHERE completed_at>=? AND completed_at<?
  UNION SELECT player_id FROM game_rounds WHERE status IN ('won','lost','push','busted') AND close_at>=? AND close_at<?`;
const RULES = 'Your first committed spin each UTC week qualifies. Link your wallet before Monday 00:00 UTC to enter once, whatever happens to the position. A temporary session wallet cannot enter, because its key is discarded and a prize sent to it would be lost. Verified Papertrade receipts and previously earned entries count towards the same weekly entry. The prize is the USDC funded for that week.';
// A temporary session wallet has no recoverable key. It is never placed in a roster that pays USDC.
const payable = column => `NOT EXISTS(SELECT 1 FROM slot_privy_profiles x WHERE x.address=${column} AND x.provider_type='session-ephemeral')`;
const cfg = env => isAddress(env.VAULT_ADDRESS || '') ? env.VAULT_ADDRESS.toLowerCase() : null;
const dollars = raw => raw == null ? null : formatUnits(BigInt(raw),6).replace(/\.0$/,'');
const span = w => [w,w+WEEK,w,w+WEEK,w,w+WEEK];
const proofPath = w => '/api/draw/proof?week='+w;
const mode = value => typeof value === 'string' && !/^\d+$/.test(value) ? value.toLowerCase() : ['open','sealed','rolled','paid'][Number(value)];
const vaultCache = new Map();
async function readVault(env,address,w) {
  if (!address) return null;
  const key=address.toLowerCase()+':'+w;
  const cached=vaultCache.get(key);
  if (cached && Date.now()<cached.until) return cached.result;
  const result=await vaultStatus({...env,VAULT_ADDRESS:address},w/1000);
  if (vaultCache.size>80) vaultCache.clear();
  vaultCache.set(key,{until:Date.now()+(result?.available?10000:2000),result});
  return result;
}

async function ensureWeek(env,now) {
  const w=weekStart(now), addr=cfg(env);
  await env.DB.prepare(`INSERT INTO slot_draw_weeks(week_start,vault_address) VALUES(?,?)
    ON CONFLICT(week_start) DO UPDATE SET vault_address=excluded.vault_address
    WHERE slot_draw_weeks.vault_address IS NULL AND excluded.vault_address IS NOT NULL AND slot_draw_weeks.status='open'`).bind(w,addr).run();
  return w;
}
async function readRoster(db,w) {
  const out=[];
  for (;;) {
    const {results}=await db.prepare('SELECT address FROM slot_draw_entries WHERE week_start=? AND idx>=? ORDER BY idx LIMIT 750').bind(w,out.length).all();
    out.push(...results.map(r=>r.address));
    if (results.length<750) return out;
  }
}

async function advance(env,row,now) {
  const db=env.DB,w=row.week_start;
  const saved=()=>db.prepare('SELECT * FROM slot_draw_weeks WHERE week_start=?').bind(w).first();
  if (row.status==='open') {
    if (now < w+WEEK+MARKET_TIMEOUT) return;
    // Honour historical rounds accepted before the old cabinet retired.
    const outstanding = () => db.prepare("SELECT 1 FROM game_rounds WHERE status='pending' AND close_at>=? AND close_at<? LIMIT 1").bind(w,w+WEEK).first();
    if (await outstanding()) {await tickGame(env,now);if (await outstanding()) return;}
    // D1 serializes this batch. A second worker never appends late entrants to a frozen roster.
    await db.batch([
      db.prepare(`INSERT OR IGNORE INTO slot_draw_entries(week_start,idx,address)
        SELECT ?,row_number() OVER(ORDER BY wallet.address)-1,wallet.address FROM slot_draw_profiles wallet
        JOIN (${ELIGIBLE}) e ON e.player_id=wallet.player_id
        WHERE wallet.verified_at<? AND ${payable('wallet.address')} AND EXISTS(SELECT 1 FROM slot_draw_weeks WHERE week_start=? AND status='open') GROUP BY wallet.address`)
        .bind(w,...span(w),w+WEEK,w),
      db.prepare(`UPDATE slot_draw_weeks SET status='frozen', frozen_at=?, entries=(SELECT count(*) FROM slot_draw_entries WHERE week_start=?)
        WHERE week_start=? AND status='open'`).bind(now,w,w)
    ]);
    row=await saved();
  }
  let roster,tree;
  if (row.status==='frozen') {
    roster=await readRoster(db,w); tree=rosterTree(w,roster);
    // The roster is immutable before any beacon round is selected. Funded weeks use the round sealed on chain.
    const state=row.vault_address?'awaiting_seal':(roster.length?'sealed':'empty');
    const round=state==='sealed'?futureRound(now):null;
    await db.prepare("UPDATE slot_draw_weeks SET status=?,root=?,beacon_round=?,prize_raw=? WHERE week_start=? AND status='frozen'")
      .bind(state,tree.root,round,row.vault_address?null:'0',w).run();
    row=await saved();
  }
  if (row.status==='awaiting_seal' || (row.vault_address && (row.status==='sealed'||row.status==='drawn'))) {
    const chain=await readVault(env,row.vault_address,w);
    if (!chain?.available) return;
    const cw=chain.week,s=mode(cw.status);
    if (s==='open') return;
    if (s==='rolled' && !row.entries) {
      await db.prepare("UPDATE slot_draw_weeks SET status='empty',prize_raw=? WHERE week_start=? AND status='awaiting_seal'").bind(cw.prizeRaw,w).run(); return;
    }
    if (!['sealed','paid'].includes(s) || Number(cw.entrantCount)!==row.entries || cw.rosterRoot?.toLowerCase()!==row.root) return;
    // The contract seals after the week closes and pins a later round. An earlier round was already public.
    if (beaconTime(Number(cw.beaconRound))<=w+WEEK) return;
    // A drawn result keeps the round and prize it was drawn with. Only its payment can still change.
    await db.prepare(`UPDATE slot_draw_weeks SET beacon_round=CASE WHEN status='drawn' THEN beacon_round ELSE ? END,
      prize_raw=CASE WHEN status='drawn' THEN prize_raw ELSE ? END,paid=CASE WHEN tx_hash IS NOT NULL THEN 1 ELSE ? END,
      status=CASE WHEN status='awaiting_seal' THEN 'sealed' ELSE status END WHERE week_start=?`).bind(Number(cw.beaconRound),String(cw.prizeRaw),s==='paid'?1:0,w).run();
    row=await saved();
  }
  if (row.status!=='sealed' || beaconTime(row.beacon_round)>now) return;
  const beacon=await verifiedBeacon(row.beacon_round,env.BEACON_FETCH);
  roster??=await readRoster(db,w); tree??=rosterTree(w,roster);
  if (tree.root!==row.root || roster.length!==row.entries) throw new Error('The frozen roster failed verification.');
  // Only the signature is verified. The vault hashes it for randomness, so the relay's own text is not stored.
  const signature=beacon.signature.toLowerCase(),randomness=sha256('0x'+signature).slice(2);
  const idx=winningIndex(randomness,w,row.root,row.entries);
  await db.prepare(`UPDATE slot_draw_weeks SET status='drawn',randomness=?,signature=?,winner_idx=?,winner=?,winner_proof=?,drawn_at=?
    WHERE week_start=? AND status='sealed'`).bind(randomness,signature,idx,roster[idx],JSON.stringify(tree.proof(idx)),now,w).run();
}

export async function tickDraw(env,now=Date.now()) {
  const db=env.DB,w=await ensureWeek(env,now);
  // Include weeks of actual activity after an outage. An empty site need not manufacture a prize history.
  const since=w-52*WEEK;
  await db.prepare(`INSERT OR IGNORE INTO slot_draw_weeks(week_start,vault_address)
    SELECT week_start,? FROM (
      SELECT DISTINCT week_start FROM game_rounds WHERE week_start>=? AND week_start<?
      UNION SELECT DISTINCT ? + CAST((created_at-?)/? AS INTEGER)*? FROM cabinet_test_positions WHERE created_at>=? AND created_at<?
      UNION SELECT DISTINCT ? + CAST((completed_at-?)/? AS INTEGER)*? FROM protocol_draw_entries WHERE completed_at>=? AND completed_at<?
    )`).bind(cfg(env),since,w,since,since,WEEK,WEEK,since,w,since,since,WEEK,WEEK,since,w).run();
  const previous=await db.prepare('SELECT max(week_start) AS w FROM slot_draw_weeks WHERE week_start<?').bind(w).first();
  if (previous?.w!=null && previous.w<w-WEEK && cfg(env)) {
    const batch=[]; for(let missing=Math.max(previous.w+WEEK,w-52*WEEK);missing<w;missing+=WEEK) batch.push(db.prepare('INSERT OR IGNORE INTO slot_draw_weeks(week_start,vault_address) VALUES(?,?)').bind(missing,cfg(env)));
    if(batch.length) await db.batch(batch);
  }
  const {results}=await db.prepare(`SELECT * FROM slot_draw_weeks WHERE week_start<? AND status IN ('open','frozen','sealed','awaiting_seal') ORDER BY week_start DESC LIMIT 8`).bind(w).all();
  await Promise.allSettled(results.map(row=>advance(env,row,now)));
  const unpaid=await db.prepare("SELECT * FROM slot_draw_weeks WHERE status='drawn' AND vault_address IS NOT NULL AND paid=0 ORDER BY week_start DESC LIMIT 4").all();
  await Promise.allSettled(unpaid.results.map(row=>advance(env,row,now)));
}

function publicRow(row) {
  return {weekStart:row.week_start,weekEnd:row.week_start+WEEK,status:row.status,entries:row.entries,prizeUsdc:dollars(row.prize_raw),winner:row.winner,paid:!!row.paid,txHash:row.tx_hash??null,
    randomnessUrl:row.beacon_round?beaconUrl(row.beacon_round):null,proofUrl:proofPath(row.week_start)};
}
async function history(db) {
  return (await db.prepare("SELECT * FROM slot_draw_weeks WHERE status!='open' ORDER BY week_start DESC LIMIT 12").all()).results.map(publicRow);
}

export async function drawApi(request,env,auth,url) {
  if (request.method!=='GET') throw new ApiError(405,'Use GET for a draw record.');
  const db=env.DB,now=Date.now(),w=weekStart(now);
  if (url.pathname==='/api/draw/proof') {
    const target=Number(url.searchParams.get('week')),offset=Number(url.searchParams.get('offset')??0);
    if (!Number.isSafeInteger(target)||target!==weekStart(target)||target<=0||!Number.isSafeInteger(offset)||offset<0) throw new ApiError(400,'Use a UTC week start and a nonnegative roster offset.');
    let row=await db.prepare('SELECT * FROM slot_draw_weeks WHERE week_start=?').bind(target).first();
    if (!row || target>=w) throw new ApiError(404,'This weekly roster has not closed.');
    await advance(env,row,now).catch(()=>{});
    row=await db.prepare('SELECT * FROM slot_draw_weeks WHERE week_start=?').bind(target).first();
    const {results}=await db.prepare('SELECT address FROM slot_draw_entries WHERE week_start=? AND idx>=? ORDER BY idx LIMIT 100').bind(target,offset).all();
    const siblings=JSON.parse(row.winner_proof || '[]');
    let claimTx=null,sealTx=null;
    if (row.vault_address && row.status==='awaiting_seal' && row.root) {
      const chain=await readVault(env,row.vault_address,target);
      if (chain?.available && mode(chain.week.status)==='open') sealTx={to:row.vault_address,chainId:999,from:chain.operator,
        data:vaultInterface.encodeFunctionData('sealWeek',[target/1000,row.root,row.entries])};
    }
    if (row.vault_address && row.status==='drawn' && !row.paid && BigInt(row.prize_raw??0)>0n) {
      const chain=await readVault(env,row.vault_address,target);
      if(chain?.available && mode(chain.week.status)==='sealed' && chain.week.rosterRoot.toLowerCase()===row.root && Number(chain.week.beaconRound)===row.beacon_round) {
        const data=encodeVaultClaim({weekStart:target/1000,signature:'0x'+row.signature,winner:row.winner,index:row.winner_idx,proof:siblings});
        claimTx={to:row.vault_address,data,chainId:999};
      }
    }
    return json({...publicRow(row),root:row.root,round:row.beacon_round,randomness:row.randomness,signature:row.signature,
      index:row.winner_idx,siblings,roster:results.map(r=>r.address),offset,total:row.entries,claimTx,sealTx,explorerUrl:row.vault_address?'https://hyperevmscan.io/address/'+row.vault_address:null});
  }
  if (!['/api/treasury','/api/draw'].includes(url.pathname)) throw new ApiError(404,'Unknown draw record.');
  await ensureWeek(env,now);
  const current=await db.prepare('SELECT vault_address FROM slot_draw_weeks WHERE week_start=?').bind(w).first();
  const addr=current.vault_address;
  const [chain,closed]=await Promise.all([readVault(env,addr,w),history(db)]);
  const amount = raw => addr ? dollars(raw) : '0';
  const prize=amount(chain?.week?.prizeRaw);
  if (url.pathname==='/api/treasury') {
    const stake=await stakingStatus(env);
    return json({currency:'USDC',split:{draw:80,reserve:15,studio:5},funded:prize!=null && BigInt(chain?.week?.prizeRaw??0)>0n,
    available:!addr||!!chain?.available,vaultAddress:addr,weekStart:w,weekEnd:w+WEEK,prizeUsdc:prize,reserveUsdc:amount(chain?.reserveAccruedRaw),
    studioUsdc:amount(chain?.cumulativeStudioYieldRaw),builderUsdc:amount(chain?.cumulativeBuilderFeesRaw),paidUsdc:amount(chain?.cumulativePrizePaidRaw),
    staking:{configured:stake.configured,available:stake.available,address:stake.wallet,liquidPaper:stake.paperBalance,stakedPaper:stake.stakedPaper,
      claimableUsdc:stake.pendingUsdc,walletUsdc:stake.walletUsdc,blockNumber:stake.blockNumber??null},history:closed});
  }
  const totals=await db.prepare(`WITH e AS (${ELIGIBLE}) SELECT
    (SELECT COUNT(DISTINCT address) FROM slot_draw_profiles JOIN e USING(player_id) WHERE verified_at<? AND ${payable('slot_draw_profiles.address')}) AS entries,
    EXISTS(SELECT 1 FROM e WHERE player_id=? OR player_id IN (
      SELECT p.player_id FROM slot_draw_profiles p JOIN slot_wallets owner ON owner.address=p.address WHERE owner.player_id=? AND p.verified_at<?)) AS qualified,
    EXISTS(SELECT 1 FROM slot_wallets WHERE player_id=? AND verified_at<? AND ${payable('slot_wallets.address')}) AS linked`).bind(...span(w),w+WEEK,auth.playerId,auth.playerId,w+WEEK,auth.playerId,w+WEEK).first();
  return json({weekStart:w,weekEnd:w+WEEK,entries:totals.entries,entered:!!totals.qualified&&!!totals.linked,qualified:!!totals.qualified,requiresWallet:!totals.linked,prizeUsdc:prize,history:closed,rules:RULES});
}
