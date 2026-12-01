import test from 'node:test';
import assert from 'node:assert/strict';
import {Wallet,concat,keccak256,solidityPackedKeccak256,ZeroHash} from 'ethers';
import {localDB} from '../scripts/local-db.mjs';
import {handleRequest} from '../src/app.mjs';
import {tickDraw,drawApi} from '../src/draw.mjs';
import {rosterTree,winningIndex,verifiedBeacon,beaconTime,futureRound} from '../src/draw-math.mjs';
import {weekStart,WEEK} from '../src/game-rules.mjs';
import {VAULT_USDC,usdcInterface,vaultInterface} from '../src/vault.mjs';

const VECTOR={round:1000000,randomness:'4da14d73e62d0c909d143e61a2adce866f6be3e7a9d58b1e32a95c87e780569c',signature:'139a803860ff6d842b822b8b37eaeccc4e278dd44440535a976530a1a503e85e11d84b824f18e608a85e627e6b1b08322060cbcf7eca1ea78489252907e8473a'};
const addr = id => '0x'+id.toString(16).padStart(40,'0');
async function settled(db,player,when,status='won') {
  const id=crypto.randomUUID();
  await db.prepare(`INSERT INTO game_rounds(id,player_id,request_id,commitment,seed,digest,client_nonce,max_leverage,asset,direction,leverage,status,created_at,entry_at,close_at,week_start,settled_at,pnl_units)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id,player,id,id,id,id,id,1,'BTC','up',1,status,when-100000,when-60000,when-1,weekStart(when),when,50).run();
}
function app(env) {
  let cookie='';
  async function call(path,data,extra={}) {
    const headers={'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{}),...extra};
    const req=new Request('https://arcade.example'+path,{method:data===undefined?'GET':'POST',headers,body:data===undefined?undefined:JSON.stringify(data)});
    const response=await handleRequest(req,env,null,()=>new Response('ok'));
    const issued=response.headers.get('Set-Cookie');if(issued) cookie=issued.split(';')[0];
    return {status:response.status,data:await response.json(),issued};
  }
  async function link(wallet) {
    const address=wallet.address;
    const challenge=await call('/api/wallet/challenge',{address});assert.equal(challenge.status,200);
    const signature=await wallet.signMessage(challenge.data.message);
    const result=await call('/api/wallet/verify',{address,signature});assert.equal(result.status,200);
    return {signature,address};
  }
  return {call,link};
}

test('wallet ownership, origin, replay and recovery preserve one entry for the same wallet across devices',async()=>{
  const env={DB:localDB()},db=env.DB;
  try {
    const wallet=Wallet.createRandom(),a=app(env),b=app(env);
    const initial=await a.call('/api/wallet');assert.equal(initial.data.address,null);assert.match(initial.issued,/HttpOnly; SameSite=Lax;.*Secure/);
    const foreign=await a.call('/api/wallet/challenge',{address:wallet.address},{Origin:'https://elsewhere.example'});assert.equal(foreign.status,403);
    let challenge=await a.call('/api/wallet/challenge',{address:wallet.address});
    const bad=await a.call('/api/wallet/verify',{address:wallet.address,signature:await Wallet.createRandom().signMessage(challenge.data.message)});assert.equal(bad.status,403);
    const credentials=await a.link(wallet);
    assert.equal((await a.call('/api/wallet/verify',credentials)).status,409);
    await b.call('/api/wallet');
    const guest=await db.prepare('SELECT player_id FROM slot_sessions WHERE player_id NOT IN (SELECT player_id FROM slot_wallets)').first();
    await settled(db,guest.player_id,Date.now()-2000);
    const before=await b.call('/api/draw');assert.equal(before.data.qualified,true);assert.equal(before.data.entered,false);
    await b.link(wallet);
    const restored=await b.call('/api/draw');assert.equal(restored.data.entries,1);assert.equal(restored.data.entered,true);
    assert.equal((await a.call('/api/draw')).data.entered,true);
    const owner=await db.prepare('SELECT player_id FROM slot_wallets').first();
    await settled(db,owner.player_id,Date.now()-1000,'lost');
    assert.equal((await a.call('/api/draw')).data.entries,1);
    const reset=await b.call('/api/wallet/unlink',{});assert.equal(reset.data.address,null);
    assert.equal((await b.call('/api/draw')).data.entered,false);
    const money=await a.call('/api/treasury');assert.equal(money.data.prizeUsdc,'0');assert.equal(money.data.funded,false);
  } finally {db.close();}
});

test('freeze, cutoff, unique wallet, signed future beacon, odd Merkle paths, concurrency, recovery and empty weeks',async()=>{
  const db=localDB(),env={DB:db,BEACON_FETCH:async()=>Response.json(VECTOR)};
  const freeze=beaconTime(VECTOR.round)-93000,w=weekStart(freeze)-WEEK;
  assert.equal(futureRound(freeze),VECTOR.round);
  try {
    await tickDraw(env,w+100);
    for(const n of [3,1,4,2,5]) {
      await db.prepare('INSERT INTO slot_wallets VALUES(?,?,?)').bind('p'+n,addr(n),n===4?w+WEEK:w+10).run();
      await settled(db,'p'+n,w+10000,n===5?'void':'won');
    }
    await settled(db,'p1',w+20000,'lost');
    await db.prepare('INSERT INTO slot_guest_draw_links VALUES(?,?,?)').bind('restore',addr(1),w+30000).run();
    await settled(db,'restore',w+20000);
    await settled(db,'anon',w+50000);
    await Promise.all([tickDraw(env,freeze),tickDraw(env,freeze)]);
    const read=()=>db.prepare('SELECT * FROM slot_draw_weeks WHERE week_start=?').bind(w).first();
    const frozen=await read();assert.equal(frozen.entries,3);assert.equal(frozen.status,'sealed');assert.equal(frozen.beacon_round,VECTOR.round);
    const wallets=[addr(1),addr(2),addr(3)],tree=rosterTree(w,wallets);assert.equal(tree.root,frozen.root);
    await Promise.all([tickDraw(env,beaconTime(VECTOR.round)+100),tickDraw(env,beaconTime(VECTOR.round)+100)]);
    const record=await read();assert.equal(record.status,'drawn');
    assert.equal(record.winner_idx,winningIndex(VECTOR.randomness,w,tree.root,3));assert.equal(record.winner,wallets[record.winner_idx]);
    for(let i=0;i<3;i++) {
      let hash=solidityPackedKeccak256(['uint64','uint32','address'],[w/1000,i,wallets[i]]),idx=i;
      for(const sibling of tree.proof(i)) {hash=keccak256(concat(idx%2?[sibling,hash]:[hash,sibling]));idx=Math.floor(idx/2);}
      assert.equal(hash,tree.root);
    }
    const url=new URL('https://arcade.example/api/draw/proof?week='+w+'&offset=1');
    const proof=await (await drawApi(new Request(url),env,{},url)).json();
    assert.deepEqual(proof.roster,wallets.slice(1));assert.equal(proof.claimTx,null);assert.equal(proof.prizeUsdc,'0');
    await tickDraw(env,w+2*WEEK+200);
    assert.equal((await db.prepare('SELECT status FROM slot_draw_weeks WHERE week_start=?').bind(w+WEEK).first()).status,'open');
    await tickDraw(env,w+2*WEEK+301000);
    assert.equal((await db.prepare('SELECT status FROM slot_draw_weeks WHERE week_start=?').bind(w+WEEK).first()).status,'empty');
    assert.equal(rosterTree(w,[]).root,ZeroHash);assert.throws(()=>rosterTree(w,[addr(2),addr(1)]));
  } finally {db.close();}
});

test('drand accepts the signed public vector and retries all relays on altered randomness',async()=>{
  assert.deepEqual(await verifiedBeacon(VECTOR.round,async()=>Response.json(VECTOR)),VECTOR);
  let attempts=0;
  await assert.rejects(verifiedBeacon(VECTOR.round,async()=>{attempts++;return new Response(null,{status:503});}));
  assert.equal(attempts,3);
  const quiet=console.error;console.error=()=>{};
  try {await assert.rejects(verifiedBeacon(VECTOR.round,async()=>Response.json({...VECTOR,randomness:'a'.repeat(64)})));}finally{console.error=quiet;}
});

test('24 blind spins give one weekly entry, starting at the first committed spin',async t=>{
  const db=localDB(),env={DB:db},browser=app(env);
  t.after(()=>db.close());
  const now=weekStart(Date.now())+2*86400000;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'fetch',async input=>{
    const url=new URL(input);
    if(url.pathname==='/query/markets/0/price-history'){
      const fromMs=Number(url.searchParams.get('fromMs')),toMs=Number(url.searchParams.get('toMs'));
      return Response.json({series:'market:0',aggregation:'last',intervalMs:125,fromMs,toMs,
        baseTimeMs:fromMs,coverage:{availableFromMs:fromMs,availableToMs:toMs},
        source:{asOfMs:now,revision:'r1',generation:'g1'},timeOffsetsMs:[now-1250-fromMs],
        columns:{price:[80000]},gapIndices:[]});
    }
    assert.equal(String(input),'https://exchange.papertrade.xyz/state/trading');
    return Response.json({schemaVersion:1,exchange:'next',tradingPaused:false,indexedThroughBlock:1,
      minimumLeverage:1,maximumLeverage:1250,
      instruments:[[0,'BTC',0,'10',true,false,false,false,false,null,null,null,'1','1',1250]]});
  });
  await browser.link(Wallet.createRandom());
  for(let i=0;i<24;i++){
    const approved=await browser.call('/api/cabinet/approve',{requestId:'cabinet-stake-'+i,stakeUsdc:'10'});
    assert.equal(approved.status,200);
    const approval=approved.data.approval;
    for(const key of ['direction','leverage','takeProfitPct','position']) assert.equal(Object.hasOwn(approval,key),false);
    if(i===0) assert.equal((await browser.call('/api/draw')).data.entered,false);
    const body={approvalId:approval.id};
    const spun=await browser.call('/api/cabinet/spin',body);
    assert.equal(spun.status,200);
    assert.equal(spun.data.position.status,'entering');
    assert.deepEqual((await browser.call('/api/cabinet/spin',body)).data,spun.data);
    assert.equal((await browser.call('/api/draw')).data.entries,1);
  }
  const balance=await db.prepare('SELECT balance_micros FROM cabinet_test_accounts').first('balance_micros');
  assert.equal(balance,760000000);
  const count=await db.prepare('SELECT COUNT(*) AS n FROM cabinet_test_positions').first('n');
  assert.equal(count,24);
  // Reconstruct a closed week even when the regular clock missed it.
  await db.prepare('DELETE FROM slot_draw_weeks').run();
  await tickDraw(env,weekStart(now)+WEEK+10*60_000);
  const frozen=await db.prepare('SELECT entries,status FROM slot_draw_weeks WHERE week_start=?').bind(weekStart(now)).first();
  assert.equal(frozen.entries,1);
  assert.equal(frozen.status,'sealed');
});

test('public resources request search exclusion and past points endpoints are retired',async t=>{
  const db=localDB();
  t.after(()=>db.close());
  for(const [path,status] of [['/slots',200],['/slots/',308],['/robots.txt',200],['/assets/operator-guide.pdf',200],
    ['/api/game/state',410],['/api/game/spin',410],['/api/game/rankings',410],['/api/no-such-action',404]]){
    const response=await handleRequest(new Request('https://arcade.example'+path),{DB:db},null,()=>new Response('public'));
    assert.equal(response.status,status);
    assert.match(response.headers.get('X-Robots-Tag'),/noindex/);
  }
});

// A JSON-RPC double for the vault. `chain.week` is whatever the endpoint claims the contract holds.
function vaultRpc(t,chain) {
  const one='0x'+'0'.repeat(39)+'1';
  t.mock.method(globalThis,'fetch',async(_,init)=>Response.json(JSON.parse(init.body).map(({id,method,params})=>{
    let result;
    if(method==='eth_chainId') result='0x3e7';
    if(method==='eth_blockNumber') result='0x10';
    if(method==='eth_getCode') result='0x6011';
    if(method==='eth_call') {
      const {to,data}=params[0];
      if(to===VAULT_USDC) result=usdcInterface.encodeFunctionResult('balanceOf',[0]);
      else {
        const {name}=vaultInterface.parseTransaction({data}).fragment;
        const w=chain.week;
        result=vaultInterface.encodeFunctionResult(name,name==='drawWeeks'?[w.prize,w.root,w.count,w.round,w.status,one.replace(/1$/,'0'),0]:
          [{VERSION:'margin-call-vault-v1',token:VAULT_USDC,operator:one,reserve:one,studio:one,currentWeek:chain.currentWeek}[name]??0]);
      }
    }
    return {jsonrpc:'2.0',id,result};
  })));
}
async function entrants(db,w,count) {
  for(let n=1;n<=count;n++) {
    await db.prepare('INSERT INTO slot_wallets VALUES(?,?,?)').bind('v'+n,addr(n),w+10).run();
    await settled(db,'v'+n,w+10000);
  }
  return Array.from({length:count},(_,i)=>addr(i+1));
}

test('a funded week is never drawn with a beacon round published before that week closed',async t=>{
  const db=localDB();t.after(()=>db.close());
  // The public vector was published during this week, so its randomness was known before the roster closed.
  const w=weekStart(beaconTime(VECTOR.round)),now=w+WEEK+6*60_000;
  assert.ok(beaconTime(VECTOR.round)<w+WEEK);
  const env={DB:db,VAULT_ADDRESS:addr(0xa11ce),BEACON_FETCH:async()=>Response.json(VECTOR)};
  await tickDraw(env,w+100);
  const wallets=await entrants(db,w,3);
  vaultRpc(t,{currentWeek:(w+WEEK)/1000,week:{prize:5_000_000,root:rosterTree(w,wallets).root,count:3,round:VECTOR.round,status:1}});
  await tickDraw(env,now);
  const row=await db.prepare('SELECT status,winner,beacon_round FROM slot_draw_weeks WHERE week_start=?').bind(w).first();
  assert.equal(row.status,'awaiting_seal');assert.equal(row.winner,null);assert.equal(row.beacon_round,null);
});

test('a drawn funded week keeps the beacon round and prize it was drawn with',async t=>{
  const db=localDB();t.after(()=>db.close());
  const reveal=beaconTime(VECTOR.round)+100,w=weekStart(reveal-93000)-WEEK;
  let clock=reveal;t.mock.method(Date,'now',()=>clock);
  const env={DB:db,VAULT_ADDRESS:addr(0xb0b),BEACON_FETCH:async()=>Response.json(VECTOR)};
  await tickDraw(env,w+100);
  const wallets=await entrants(db,w,3),root=rosterTree(w,wallets).root;
  const chain={currentWeek:(w+WEEK)/1000,week:{prize:5_000_000,root,count:3,round:VECTOR.round,status:1}};
  vaultRpc(t,chain);
  await tickDraw(env,reveal);
  const read=async()=>({...await db.prepare('SELECT * FROM slot_draw_weeks WHERE week_start=?').bind(w).first()});
  const drawn=await read();
  assert.equal(drawn.status,'drawn');assert.equal(drawn.beacon_round,VECTOR.round);assert.equal(drawn.prize_raw,'5000000');
  assert.equal(drawn.winner,wallets[winningIndex(VECTOR.randomness,w,root,3)]);
  // An endpoint that later reports a different round or prize cannot rewrite the published result.
  chain.week={...chain.week,round:VECTOR.round+7,prize:1};clock+=11_000;
  await tickDraw(env,clock);
  assert.deepEqual(await read(),drawn);
  // The payout itself is still noticed.
  chain.week={...chain.week,status:3};clock+=11_000;
  await tickDraw(env,clock);
  assert.deepEqual(await read(),{...drawn,paid:1});
});

test('the stored randomness is the hash of the verified signature, whatever text the relay sends beside it',async t=>{
  const db=localDB();t.after(()=>db.close());
  const reveal=beaconTime(VECTOR.round)+100,freeze=beaconTime(VECTOR.round)-93000,w=weekStart(freeze)-WEEK;
  const env={DB:db,BEACON_FETCH:async()=>Response.json({...VECTOR,randomness:VECTOR.randomness.toUpperCase()+'zz',signature:VECTOR.signature.toUpperCase()})};
  await tickDraw(env,w+100);
  const wallets=await entrants(db,w,3);
  await tickDraw(env,freeze);await tickDraw(env,reveal);
  const row=await db.prepare('SELECT * FROM slot_draw_weeks WHERE week_start=?').bind(w).first();
  assert.equal(row.status,'drawn');assert.equal(row.randomness,VECTOR.randomness);assert.equal(row.signature,VECTOR.signature);
  assert.equal(row.winner,wallets[winningIndex(VECTOR.randomness,w,row.root,3)]);
});
