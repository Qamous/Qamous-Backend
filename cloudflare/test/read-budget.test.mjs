import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {ReadBudgetLedger,READ_BUDGET_POLICY} from '../src/read-budget-ledger.ts';
import {guardD1,ReadBudgetError,queryReservation,queryCostKey} from '../src/read-budget.ts';

const day='2026-10-22',start=Date.parse(day+'T12:00:00Z');
function fixture(rows=0) {
  const db=new DatabaseSync(':memory:'),events=[];
  const store={sql:{exec(sql,...args){const rows=db.prepare(sql).all(...args);return {toArray:()=>rows,one:()=>{assert.equal(rows.length,1);return rows[0];}};},},transactionSync(callback){db.exec('BEGIN IMMEDIATE');try{const result=callback();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}}};
  const ledger=new ReadBudgetLedger(store,{day,rows},event=>events.push(event));
  return {db,store,events,ledger};
}
let seq=0;
const claim=(rows=100,tier='public',route='/word/:id')=>({id:'request-'+(++seq),rows,tier,route});

test('small public reads wait for a pessimistic in-flight batch reservation to settle before submitting SQL',async()=>{
  const f=fixture();let attempts=0,sql=0;
  const prior=f.ledger.reserve(claim(1),start);f.ledger.settle(prior.id,1,0,start);
  const heavy=f.ledger.reserve(claim(200_000,'public','cache:heavy'),start);assert.ok(heavy.allowed);
  const env={READ_BUDGET:{getByName:()=>({
    reserve:async input=>{if(++attempts===2)f.ledger.settle(heavy.id,3,0,start);return f.ledger.reserve(input,start);},
    settle:async(id,actual,writes)=>f.ledger.settle(id,actual,writes,start),
  })}};
  const raw={prepare:()=>({async all(){sql++;return {success:true,results:[],meta:{rows_read:7,rows_written:0}};}})};
  try {
    await guardD1(raw,env,{route:'cache:word',tier:'public'}).prepare('SELECT * FROM words ORDER BY id').all();
    assert.equal(attempts,2);assert.equal(sql,1);
    const status=f.ledger.status(start);
    assert.equal(status.usage.charged,11);assert.equal(status.usage.unresolved,0);assert.deepEqual(status.costCircuits,{});
  }finally{f.db.close();}
});

test('bounded burn retries never bypass an exhausted minute or retry a write or larger batch',async()=>{
  for(const [sql,rows,expectedAttempts] of [
    ['SELECT 1',1,5],['UPDATE words SET reportCount=reportCount',50_000,1],['/* qamous-read:200000 */ SELECT * FROM words',200_000,1],
  ]) {
    const f=fixture(),spent=f.ledger.reserve(claim(250_000),start);f.ledger.settle(spent.id,250_000,0,start);
    let attempts=0,submitted=0;
    const env={READ_BUDGET:{getByName:()=>({reserve:async input=>{attempts++;assert.equal(input.rows,rows);return f.ledger.reserve(input,start);}})}};
    const raw={prepare:()=>({async all(){submitted++;throw Error('SQL must not execute');}})};
    try {
      await assert.rejects(guardD1(raw,env,{route:'cache:word',tier:'public'}).prepare(sql).all(),{reason:'burn_rate',sqlSubmitted:false});
      assert.equal(attempts,expectedAttempts);assert.equal(submitted,0);assert.equal(f.ledger.status(start).usage.charged,250_000);
    }finally{f.db.close();}
  }
});
function changeState(f,day,change) {
  const state=JSON.parse(f.db.prepare('SELECT state FROM read_budget_compact_days WHERE day=?').get(day).state);
  change(state);f.db.prepare('UPDATE read_budget_compact_days SET state=? WHERE day=?').run(JSON.stringify(state),day);
}

function cacheUsage(f,charged,essential=0) {
  f.db.prepare('INSERT INTO public_cache_write_days(day,charged,essential) VALUES(?,?,?) ON CONFLICT(day) DO UPDATE SET charged=excluded.charged,essential=excluded.essential').run(day,charged,essential);
}

test('a dictionary crawl cannot consume the interactive search and account reserves',()=>{
  const f=fixture(2_870_008);
  try {
    cacheUsage(f,1154);
    changeState(f,day,state=>{
      state.ledgerRows=68850;
      state.tierLedgerRows={public:68840,essential:10,import:0,unknown:0};
    });
    assert.equal(f.ledger.status(start).storageBudget.publicRowsAvailable,6);
    assert.equal(f.ledger.reserve(claim(4096,'public','cache:word'),start).reason,'do_storage_budget');
    assert.equal(f.ledger.reserve(claim(4096,'import','cache:items'),start).reason,'do_storage_budget');
    for(const route of ['/word/search/:filter','/word/suggestions','cache:explore','cache:items','cache:feed']) {
      const r=f.ledger.reserve(claim(128,'public',route),start);
      assert.ok(r.allowed,route);
      f.ledger.settle(r.id,2,0,start);
    }
    const {interactiveLedgerCeiling,publicLedgerCeiling,ledgerCeiling}=f.ledger.status(start).storageBudget;
    assert.equal(interactiveLedgerCeiling-publicLedgerCeiling,2000);
    assert.equal(ledgerCeiling-interactiveLedgerCeiling,8000);
    changeState(f,day,state=>{state.tierLedgerRows.public=interactiveLedgerCeiling;state.ledgerRows=interactiveLedgerCeiling+10;});
    assert.equal(f.ledger.reserve(claim(128,'public','cache:items'),start).reason,'do_storage_budget');
    assert.equal(f.ledger.reservePublicCacheWrites(1,'public',start),false);
    assert.equal(f.ledger.reservePublicCacheWrites(1,'essential',start),true);
    assert.ok(f.ledger.reserve(claim(128,'essential','/auth/me'),start).allowed);
    changeState(f,day,state=>{state.charged=READ_BUDGET_POLICY.publicRows;state.ledgerRows=0;state.tierLedgerRows.public=0;});
    assert.equal(f.ledger.reserve(claim(128,'public','/word/search/:filter'),start).reason,'daily_budget');
  }finally{f.db.close();}
});

test('the live public accounting cap can borrow unused cache capacity without resetting spent rows',()=>{
  const f=fixture(2_749_910);
  try {
    changeState(f,day,state=>{state.ledgerRows=54_055;state.tierLedgerRows={public:53_995,essential:60,import:0,unknown:0};state.operations=10_811;});
    assert.equal(f.ledger.reserve(claim(128),start).reason,'do_storage_budget','an unknown cache baseline cannot create headroom');
    cacheUsage(f,3662);
    const before=f.ledger.status(start);assert.equal(before.storageBudget.publicRowsAvailable,12_343);
    const admitted=f.ledger.reserve(claim(128),start);assert.ok(admitted.allowed);
    f.ledger.settle(admitted.id,7,0,start);
    const restarted=new ReadBudgetLedger(f.store,{day,rows:0}),after=restarted.status(start);
    assert.equal(after.usage.charged,2_749_917);assert.equal(after.usage.ledgerRows,54_060);
    assert.equal(after.usage.tierLedgerRows.public,54_000);assert.equal(after.publicCacheWrites.charged,3662);
    assert.equal(after.storageBudget.publicRowsAvailable,before.storageBudget.publicRowsAvailable-5);
    cacheUsage(f,20_000);
    assert.equal(restarted.reserve(claim(1),start).reason,'do_storage_budget','spent cache capacity cannot also fund the ledger');
  }finally{f.db.close();}
});

test('shared storage preserves essential ledger and cache reservations in either admission order',()=>{
  for(const cacheFirst of [true,false]){
    const f=fixture();
    try{
      changeState(f,day,state=>{state.ledgerRows=69_992;state.tierLedgerRows={public:60_000,essential:9992,import:0,unknown:0};});
      cacheUsage(f,10_000);
      assert.equal(f.ledger.reserve(claim(1),start).reason,'do_storage_budget');
      assert.equal(f.ledger.reservePublicCacheWrites(1,'public',start),false);
      const cache=()=>{for(let n=0;n<8;n++)assert.equal(f.ledger.reservePublicCacheWrites(499,'essential',start),true);};
      const essential=()=>assert.equal(f.ledger.reserve(claim(1,'essential'),start).allowed,true);
      if(cacheFirst){cache();essential();}else{essential();cache();}
      const restarted=new ReadBudgetLedger(f.store,{day,rows:0}),status=restarted.status(start);
      assert.equal(status.usage.ledgerRows+status.publicCacheWrites.charged,84_000);
      assert.equal(status.publicCacheWrites.essential,4000);
      assert.equal(restarted.reserve(claim(1,'essential'),start).reason,'do_storage_budget');
      assert.equal(restarted.reservePublicCacheWrites(1,'essential',start),false);
      assert.equal(READ_BUDGET_POLICY.ledgerCacheRows+READ_BUDGET_POLICY.auxiliaryTotalRows,96_000);
    }finally{f.db.close();}
  }
});

test('sharing does not expand import allowance or forget legacy cache charges',()=>{
  const f=fixture();
  try{
    f.db.exec('DROP TABLE public_cache_write_days; CREATE TABLE public_cache_write_days(day TEXT PRIMARY KEY,charged INTEGER NOT NULL) WITHOUT ROWID');
    f.db.prepare('INSERT INTO public_cache_write_days(day,charged) VALUES(?,?)').run(day,15_001);
    const upgraded=new ReadBudgetLedger(f.store,{day,rows:0,cacheDay:day,cacheRows:0});
    assert.equal(upgraded.status(start).publicCacheWrites.charged,15_001);
    assert.equal(upgraded.status(start).publicCacheWrites.essential,0);
    changeState(f,day,state=>{state.ledgerRows=31_995;state.tierLedgerRows={public:0,essential:0,import:31_995,unknown:0};});
    assert.equal(upgraded.reserve(claim(1,'import'),start).reason,'do_storage_budget');
    assert.equal(upgraded.reserve(claim(1,'public'),start).allowed,true);
    const tomorrow=upgraded.status(start+86400000);
    assert.equal(tomorrow.storageBudget.publicLedgerCeiling,70_000);
    assert.equal(tomorrow.usage.ledgerRows,0);
  }finally{f.db.close();}
});
function legacySchema(f) {
  f.db.exec(`CREATE TABLE read_budget_days(day TEXT PRIMARY KEY,charged INTEGER NOT NULL,measured INTEGER NOT NULL DEFAULT 0,baseline INTEGER NOT NULL DEFAULT 0,denied INTEGER NOT NULL DEFAULT 0,tripped TEXT,alerted INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE read_budget_leases(id TEXT PRIMARY KEY,day TEXT NOT NULL,tier TEXT NOT NULL,route TEXT NOT NULL,reserved INTEGER NOT NULL,started INTEGER NOT NULL,minute INTEGER NOT NULL,status TEXT NOT NULL,actual INTEGER);
    CREATE TABLE read_budget_minutes(minute INTEGER PRIMARY KEY,charged INTEGER NOT NULL DEFAULT 0,essential INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE read_budget_routes(day TEXT NOT NULL,route TEXT NOT NULL,tier TEXT NOT NULL,charged INTEGER NOT NULL DEFAULT 0,measured INTEGER NOT NULL DEFAULT 0,queries INTEGER NOT NULL DEFAULT 0,writes INTEGER NOT NULL DEFAULT 0,denied INTEGER NOT NULL DEFAULT 0,unknown INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(day,route,tier));
    DELETE FROM read_budget_compact_days;`);
}

test('public allowance is 4.5m; importer pauses first; essential reserve stops at 4.9m',()=>{
  const f=fixture(3_499_950);
  assert.equal(f.ledger.reserve(claim(100,'import'),start).reason,'import_paused');
  assert.equal(f.ledger.reserve(claim(100),start).allowed,true);
  f.ledger.reconcile({day,rowsRead:4_499_950,observedAt:new Date(start).toISOString()},start);
  assert.equal(f.ledger.reserve(claim(100),start).reason,'daily_budget');
  assert.equal(f.ledger.reserve(claim(100,'essential'),start).allowed,true);
  f.ledger.reconcile({day,rowsRead:4_899_950,observedAt:new Date(start).toISOString()},start);
  assert.equal(f.ledger.reserve(claim(100,'essential'),start).reason,'daily_budget');
  assert.equal(READ_BUDGET_POLICY.publicRows,4_500_000);
  assert.equal(5_000_000-READ_BUDGET_POLICY.totalRows,100_000);
  f.db.close();
});

test('987 distributed uncached requests share one day cap regardless of IP or URL',()=>{
  const f=fixture();let admitted=0;
  for(let i=0;i<987;i++) {
    const now=start+i*6000,r=f.ledger.reserve(claim(10_000,'public','/word/'+i),now);
    if(r.allowed){admitted++;f.ledger.settle(r.id,10_000,0,now);}
  }
  const status=f.ledger.status(start+987*6000);
  assert.equal(admitted,450);assert.equal(status.usage.charged,4_500_000);assert.equal(status.usage.denied,537);
  assert.equal(f.events.filter(e=>e.event==='d1_read_budget_threshold'&&e.threshold===4_500_000).length,1);
  f.db.close();
});

test('unknown results keep their reservation after a crash; only concurrency expires',()=>{
  const f=fixture(),r=f.ledger.reserve(claim(50_000),start);
  assert.ok(r.allowed);
  f.ledger.settle(r.id,null,0,start+1000);
  const restart=new ReadBudgetLedger(f.store,{day,rows:0},()=>{});
  assert.equal(restart.status(start+100_000).usage.charged,50_000);
  assert.equal(restart.reserve(claim(50_000),start+100_000).allowed,true);
  restart.settle(r.id,9,3,start+100_000);
  assert.equal(restart.status(start+100_000).usage.charged,50_009);
  restart.settle(r.id,9,3,start+100_000);
  assert.equal(restart.status(start+100_000).usage.charged,50_009);
  f.db.close();
});

test('cost overruns quarantine their query while unrelated public and essential reads remain available',()=>{
  const f=fixture(),r=f.ledger.reserve(claim(100),start);
  f.ledger.settle(r.id,101,0,start+1);
  assert.equal(f.ledger.status(start+1).usage.charged,101);
  assert.equal(f.ledger.reserve(claim(1,'essential'),start+2).allowed,true);
  assert.equal(f.ledger.reserve(claim(1,'public','/countries'),start+2).allowed,true);
  const restart=new ReadBudgetLedger(f.store,{day,rows:0},()=>{});
  assert.equal(restart.reserve(claim(1),start+3).reason,'query_cost_circuit_open');
  assert.equal(restart.status(start+3).usage.tripped,null);
  assert.equal(f.events.filter(e=>e.event==='d1_read_cost_overrun').length,1);
  f.db.close();
});

test('UTC rollover pauses new work, carries uncertain work, and starts the next clean day',()=>{
  const f=fixture(),near=Date.parse(day+'T23:58:30Z'),r=f.ledger.reserve(claim(500),near);
  assert.equal(f.ledger.reserve(claim(100),near+30_001).reason,'utc_rollover');
  const tomorrow=Date.parse('2026-10-23T00:00:01Z');
  assert.equal(f.ledger.status(tomorrow).usage.charged,500);
  f.ledger.settle(r.id,20,0,tomorrow);
  assert.equal(f.ledger.status(tomorrow).usage.charged,500,'late settlement never refunds next-day carry');
  assert.equal(f.ledger.reserve(claim(100),tomorrow).allowed,true);
  const exhausted=fixture(6_812_838);
  assert.equal(exhausted.ledger.reserve(claim(1),start).reason,'daily_budget');
  assert.equal(exhausted.ledger.status(tomorrow).usage.charged,0);
  f.db.close();exhausted.db.close();
});

test('baseline reconciliation is fresh, upward only, and cannot clear an overrun',()=>{
  const f=fixture(100);
  assert.equal(f.ledger.reconcile({day,rowsRead:1,observedAt:new Date(start+5_000).toISOString()},start).usage.charged,100);
  assert.throws(()=>f.ledger.reconcile({day,rowsRead:1,observedAt:new Date(start+5_001).toISOString()},start));
  assert.throws(()=>f.ledger.reconcile({day,rowsRead:0,observedAt:new Date(start-301_000).toISOString()},start));
  assert.throws(()=>f.ledger.reconcile({day:'2026-10-21',rowsRead:0,observedAt:new Date(start).toISOString()},start));
  assert.equal(f.ledger.reconcile({day,rowsRead:1,observedAt:new Date(start).toISOString()},start).usage.charged,100);
  const r=f.ledger.reserve(claim(100),start);f.ledger.settle(r.id,101,0,start);
  const reconciled=f.ledger.reconcile({day,rowsRead:0,observedAt:new Date(start).toISOString()},start);
  assert.equal(Object.keys(reconciled.costCircuits).length,1);
  assert.equal(f.ledger.reserve(claim(1),start).reason,'query_cost_circuit_open');
  f.db.close();
});

test('legacy whole-account trips recover only with complete retained costs and a current provider baseline',()=>{
  const f=fixture(),request=f.ledger.reserve(claim(50_000,'public','/word/search/kwd_old'),start);
  f.ledger.settle(request.id,91_864,0,start);
  changeState(f,day,state=>{state.tripped='reservation_exceeded';delete state.costCircuits;});
  const before=f.ledger.status(start).usage;
  assert.equal(f.ledger.reserve(claim(1,'essential','/auth/health'),start).reason,'cost_circuit_open');
  assert.equal(f.ledger.reconcile({day,rowsRead:91_863,observedAt:new Date(start).toISOString()},start).usage.tripped,'reservation_exceeded');
  const recovered=f.ledger.reconcile({day,rowsRead:91_864,observedAt:new Date(start).toISOString()},start);
  assert.equal(recovered.usage.tripped,null);assert.equal(recovered.usage.charged,before.charged);
  assert.equal(recovered.usage.ledgerRows,before.ledgerRows);assert.equal(recovered.usage.operations,before.operations);
  assert.equal(f.ledger.reserve(claim(1,'public','/word/search/kwd_old'),start).reason,'query_cost_circuit_open');
  assert.equal(f.ledger.reserve(claim(1,'essential','/auth/health'),start).allowed,true);
  assert.equal(f.events.filter(event=>event.event==='d1_legacy_cost_circuit_isolated').length,1);
  const uncertain=fixture(),pending=uncertain.ledger.reserve(claim(100),start);
  changeState(uncertain,day,state=>{state.tripped='reservation_exceeded';});
  assert.equal(uncertain.ledger.reconcile({day,rowsRead:100,observedAt:new Date(start).toISOString()},start).usage.tripped,'reservation_exceeded');
  assert.equal(uncertain.ledger.status(start).usage.unresolved,100);
  assert.ok(pending.allowed);f.db.close();uncertain.db.close();
});

test('same-minute burn, concurrency, importer concurrency and duplicate reservations are bounded',()=>{
  const f=fixture();
  const first=claim(50_000,'import'),r=f.ledger.reserve(first,start);
  assert.equal(f.ledger.reserve(first,start).reason,'replayed_reservation');
  assert.equal(f.ledger.status(start).usage.charged,50_000);
  assert.equal(f.ledger.reserve(claim(50_000,'import'),start).reason,'import_concurrency');
  for(let i=0;i<3;i++)assert.equal(f.ledger.reserve(claim(50_000),start).allowed,true);
  assert.equal(f.ledger.reserve(claim(1),start).reason,'concurrency');
  assert.equal(f.ledger.reserve(claim(50_000,'essential'),start).allowed,true);
  assert.equal(f.ledger.reserve(claim(50_000,'essential'),start).allowed,true);
  assert.equal(f.ledger.reserve(claim(1,'essential'),start).reason,'concurrency');
  const burst=fixture();assert.equal(burst.ledger.reserve(claim(250_000),start).allowed,true);
  assert.equal(burst.ledger.reserve(claim(1),start).reason,'burn_rate');
  assert.equal(burst.ledger.reserve(claim(50_000,'essential'),start).allowed,true);
  assert.equal(burst.ledger.reserve(claim(1,'essential'),start).reason,'burn_rate');
  f.db.close();burst.db.close();
});

test('a late overrun retains its carry and charges the excess before unrelated queries resume',()=>{
  const f=fixture(),request=f.ledger.reserve({...claim(100),queryKey:'a'.repeat(64)},start);
  const tomorrow=start+86400000;
  f.ledger.reconcile({day:'2026-10-23',rowsRead:4_499_950,observedAt:new Date(tomorrow).toISOString()},tomorrow);
  f.ledger.settle(request.id,201,0,tomorrow);
  const status=f.ledger.status(tomorrow);
  assert.equal(status.usage.charged,4_500_051);assert.equal(status.usage.baseline,4_500_051);
  assert.equal(status.usage.tripped,null);assert.equal(Object.keys(status.costCircuits).length,1);
  assert.equal(f.ledger.reserve({...claim(1),queryKey:'b'.repeat(64)},tomorrow).reason,'daily_budget');
  assert.equal(f.ledger.reserve({...claim(1,'essential'),queryKey:'c'.repeat(64)},tomorrow).allowed,true);
  f.db.close();
});

test('proved-unused settlement holds retain the essential reserve and survive restart',()=>{
  const f=fixture();
  const publicOperations=Math.floor((READ_BUDGET_POLICY.ledgerPublicRows-READ_BUDGET_POLICY.ledgerRowsPerOperation)/READ_BUDGET_POLICY.ledgerSettledRows)+1;
  const totalOperations=Math.floor((READ_BUDGET_POLICY.ledgerTotalRows-READ_BUDGET_POLICY.ledgerRowsPerOperation)/READ_BUDGET_POLICY.ledgerSettledRows)+1;
  for(let n=0;n<publicOperations;n++) {
    const r=f.ledger.reserve(claim(1),start);assert.equal(r.allowed,true);
    f.ledger.settle(r.id,0,0,start);
  }
  assert.equal(f.ledger.status(start).usage.charged,0);
  assert.equal(f.ledger.reserve(claim(1),start).reason,'do_storage_budget');
  assert.equal(f.ledger.reserve(claim(1,'import'),start).reason,'do_storage_budget');
  const restart=new ReadBudgetLedger(f.store,{day,rows:0},event=>f.events.push(event));
  for(let n=publicOperations;n<totalOperations;n++) {
    const r=restart.reserve(claim(1,'essential'),start);assert.equal(r.allowed,true);
    restart.settle(r.id,0,0,start);
  }
  const before=f.db.prepare('SELECT total_changes() AS n').get().n;
  for(let n=0;n<1000;n++)assert.equal(restart.reserve(claim(1,'essential'),start).reason,'do_storage_budget');
  assert.equal(f.db.prepare('SELECT total_changes() AS n').get().n,before,'blocked retries write no rows');
  assert.equal(restart.status(start).usage.operations,totalOperations);
  assert.equal(restart.status(start).usage.ledgerRows,totalOperations*READ_BUDGET_POLICY.ledgerSettledRows);
  assert.equal(f.events.filter(event=>event.event==='do_storage_budget_threshold').length,1);
  assert.ok(f.events.filter(event=>event.event==='do_storage_budget_denied').length<20);
  f.db.close();
});

test('tier classification preserves legacy/global spend and restores only unused import capacity',()=>{
  const f=fixture();legacySchema(f);f.db.exec('ALTER TABLE read_budget_days ADD COLUMN operations INTEGER NOT NULL DEFAULT 0');
  f.db.prepare('INSERT INTO read_budget_days(day,charged,operations) VALUES(?,?,?)').run(day,582524,1512);
  for(const [tier,queries] of [['public',1311],['import',93],['essential',108]])f.db.prepare('INSERT INTO read_budget_routes(day,route,tier,queries) VALUES(?,?,?,?)').run(day,'/legacy-'+tier,tier,queries);
  new ReadBudgetLedger(f.store,{day,rows:0},()=>{});
  changeState(f,day,state=>{state.operations+=695;state.ledgerRows+=695*8;state.routes['essential:/legacy-essential'].queries+=695;delete state.tierLedgerRows;});
  const upgraded=new ReadBudgetLedger(f.store,{day,rows:0},()=>{}),before=upgraded.status(start).usage;
  assert.equal(before.ledgerRows,53944);assert.equal(before.charged,582524);
  assert.deepEqual(before.tierLedgerRows,{public:41952,import:2976,essential:9016,unknown:0});
  const admitted=upgraded.reserve(claim(1,'import'),start);assert.equal(admitted.allowed,true);upgraded.settle(admitted.id,0,0,start);
  const restart=new ReadBudgetLedger(f.store,{day,rows:0},()=>{});
  assert.equal(restart.status(start).usage.ledgerRows,53949);assert.equal(restart.status(start).usage.tierLedgerRows.import,2981);
  changeState(f,day,state=>{state.ledgerRows+=9072;state.tierLedgerRows.public+=9072;});
  assert.equal(restart.reserve(claim(1,'import'),start).reason,'do_storage_budget');
  assert.equal(restart.reserve(claim(1,'essential'),start).allowed,true,'combined nonessential spend preserves the essential allocation');
  f.db.close();
});

test('unclassified compact lifecycle spend remains charged against import and nonessential capacity',()=>{
  const f=fixture();changeState(f,day,state=>{state.operations=5000;state.ledgerRows=40000;delete state.tierLedgerRows;});
  const upgraded=new ReadBudgetLedger(f.store,{day,rows:0},()=>{});
  assert.deepEqual(upgraded.status(start).usage.tierLedgerRows,{public:0,import:0,essential:0,unknown:40000});
  assert.equal(upgraded.reserve(claim(1,'import'),start).reason,'do_storage_budget');
  assert.equal(upgraded.reserve(claim(1,'public'),start).allowed,true);
  f.db.close();
});

test('public cache storage pool reserves counter writes, protects essential headroom and never resets D1 totals',()=>{
  const f=fixture(1234);
  assert.equal(f.ledger.reservePublicCacheWrites(1,'public',start),false,'initial cache usage requires its own verified baseline');
  const ledger=new ReadBudgetLedger(f.store,{day,rows:0,cacheDay:day,cacheRows:15000},()=>{});
  assert.equal(ledger.status(start).publicCacheWrites.charged,15001,'bootstrap counter write is included');
  for(let n=0;n<499;n++)assert.equal(ledger.reservePublicCacheWrites(1,'public',start),true);
  const before=f.db.prepare('SELECT total_changes() n').get().n;
  for(let n=0;n<1000;n++)assert.equal(ledger.reservePublicCacheWrites(1,'public',start),false);
  assert.equal(f.db.prepare('SELECT total_changes() n').get().n,before,'denials never write a counter');
  const restart=new ReadBudgetLedger(f.store,{day,rows:0,cacheDay:day,cacheRows:0},()=>{});
  assert.equal(restart.status(start).publicCacheWrites.charged,15999,'bootstrap cannot reset earlier allocations');
  assert.equal(restart.reservePublicCacheWrites(1,'essential',start),true);
  assert.equal(restart.status(start).usage.charged,1234);assert.equal(restart.status(start).usage.ledgerRows,0);
  for(const [cost,tier] of [[0,'public'],[-1,'public'],[513,'public'],[1,'import'],[NaN,'essential']])assert.equal(restart.reservePublicCacheWrites(cost,tier,start),false);
  assert.equal(restart.reservePublicCacheWrites(1,'public',start+86400000),true);
  assert.equal(restart.status(start+86400000).publicCacheWrites.charged,2,'new-day admission writes only its precharged counter');
  f.db.close();
});

test('auxiliary storage precharges its counter and isolates runtime, importer and revision limits across restarts',()=>{
  const f=fixture(1234);
  assert.equal(f.ledger.reserveAuxiliaryWrites(1,'runtime',start),false,'a new pool cannot assume zero previous usage');
  const ledger=new ReadBudgetLedger(f.store,{day,rows:0,auxiliaryDay:day,auxiliaryRows:2000},()=>{});
  const beforeD1=ledger.status(start).usage;
  for(let n=0;n<600;n++)assert.equal(ledger.reserveAuxiliaryWrites(4,'runtime',start),true);
  assert.equal(ledger.status(start).auxiliaryWrites.runtime,3000);
  let before=f.db.prepare('SELECT total_changes() n').get().n;
  for(let n=0;n<1000;n++)assert.equal(ledger.reserveAuxiliaryWrites(1,'runtime',start),false);
  assert.equal(f.db.prepare('SELECT total_changes() n').get().n,before);
  const restart=new ReadBudgetLedger(f.store,{day,rows:0,auxiliaryDay:day,auxiliaryRows:0},()=>{});
  assert.equal(restart.status(start).auxiliaryWrites.unknown,2001);
  assert.equal(restart.reserveAuxiliaryWrites(12,'import',start),true,'runtime exhaustion cannot consume the import allocation');
  for(let n=0;n<200;n++)assert.equal(restart.reserveAuxiliaryWrites(14,'revision',start),true);
  assert.equal(restart.reserveAuxiliaryWrites(1,'revision',start),false);
  assert.deepEqual(restart.status(start).usage,beforeD1);
  for(const [cost,kind] of [[0,'import'],[-1,'runtime'],[513,'revision'],[1,'public'],[NaN,'import']])assert.equal(restart.reserveAuxiliaryWrites(cost,kind,start),false);
  assert.equal(restart.reserveAuxiliaryWrites(12,'import',start+86400000),true);
  assert.equal(restart.status(start+86400000).auxiliaryWrites.charged,13);
  f.db.close();
});

test('legacy admitted queries consume the storage allowance during migration',()=>{
  const f=fixture();
  legacySchema(f);
  f.db.prepare('INSERT INTO read_budget_days(day,charged) VALUES(?,?)').run(day,12345);
  f.db.prepare('INSERT INTO read_budget_routes(day,route,tier,queries) VALUES(?,?,?,?)').run(day,'/legacy','public',7770);
  const upgraded=new ReadBudgetLedger(f.store,{day,rows:0},()=>{});
  assert.equal(upgraded.status(start).usage.operations,7770);
  assert.equal(upgraded.status(start).usage.ledgerRows,7770*32);
  assert.equal(upgraded.status(start).usage.charged,12345);
  assert.equal(upgraded.reserve(claim(1,'essential'),start).reason,'do_storage_budget');
  const before=f.db.prepare('SELECT total_changes() AS n').get().n;
  const restarted=new ReadBudgetLedger(f.store,{day,rows:0},()=>{});
  assert.equal(restarted.reserve(claim(1,'essential'),start).reason,'do_storage_budget');
  assert.equal(f.db.prepare('SELECT total_changes() AS n').get().n,before);
  f.db.close();
});

test('legacy pending and unknown leases migrate without refunds or lost concurrency',()=>{
  const f=fixture();legacySchema(f);
  f.db.exec('ALTER TABLE read_budget_days ADD COLUMN operations INTEGER NOT NULL DEFAULT 0');
  f.db.prepare('INSERT INTO read_budget_days(day,charged,baseline,operations) VALUES(?,?,?,?)').run(day,1400,1000,4);
  f.db.prepare('INSERT INTO read_budget_routes(day,route,tier,charged,queries) VALUES(?,?,?,?,?)').run(day,'/legacy','public',400,4);
  for(let n=0;n<4;n++)f.db.prepare('INSERT INTO read_budget_leases(id,day,tier,route,reserved,started,minute,status) VALUES(?,?,?,?,?,?,?,?)').run('legacy-'+n,day,'public','/legacy',100,start,Math.floor(start/60000),'pending');
  const upgraded=new ReadBudgetLedger(f.store,{day,rows:0},()=>{});
  assert.equal(upgraded.status(start).usage.charged,1400);
  assert.equal(upgraded.status(start).usage.ledgerRows,128);
  assert.equal(upgraded.reserve(claim(1),start).reason,'concurrency');
  upgraded.settle('legacy-0',null,0,start);
  const restart=new ReadBudgetLedger(f.store,{day,rows:0},()=>{});
  assert.equal(restart.status(start).usage.charged,1400);
  restart.settle('legacy-0',20,2,start);
  assert.equal(restart.status(start).usage.charged,1320);
  assert.equal(restart.status(start).routes[0].writes,2);
  assert.equal(restart.reserve({...claim(1),id:'legacy-0'},start).reason,'replayed_reservation');
  const tomorrow=start+86400000;
  assert.equal(restart.status(tomorrow).usage.charged,300);
  restart.settle('legacy-1',5,0,tomorrow);
  assert.equal(restart.status(tomorrow).usage.charged,300);
  assert.equal(restart.status(tomorrow).usage.ledgerRows,8);
  assert.equal(f.db.prepare("SELECT status FROM read_budget_leases WHERE id='legacy-0'").get().status,'pending','legacy evidence stays immutable');
  const future=start+5*86400000;
  for(let n=0;n<12;n++){const r=restart.reserve(claim(1),future);assert.equal(r.allowed,true);restart.settle(r.id,0,0,future);}
  const before=restart.status(future).usage;
  assert.equal(restart.settle('legacy-0',0,0,future).settled,false,'cleanup must not resurrect the original pending legacy lease');
  assert.deepEqual(restart.status(future).usage,before);
  f.db.close();
});

test('a failed compact state write rolls back its lease and never admits SQL',()=>{
  const f=fixture(),exec=f.store.sql.exec;let fail=false;
  f.store.sql.exec=(sql,...args)=>{if(fail&&sql.startsWith('INSERT INTO read_budget_compact_days'))throw Error('Storage write failed');return exec(sql,...args);};
  const request=claim(100);fail=true;
  assert.throws(()=>f.ledger.reserve(request,start),/Storage write failed/);
  assert.equal(f.ledger.status(start).usage.charged,0);
  assert.equal(f.ledger.status(start).usage.operations,0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM read_budget_compact_leases').get().n,0);
  fail=false;assert.equal(f.ledger.reserve(request,start).allowed,true);
  fail=true;assert.throws(()=>f.ledger.settle(request.id,1,0,start),/Storage write failed/);
  fail=false;
  const restart=new ReadBudgetLedger(f.store,{day,rows:0},()=>{});
  assert.equal(restart.status(start).usage.charged,100);
  assert.equal(restart.status(start).usage.ledgerRows,8,'a failed settlement cannot release storage allocation');
  assert.equal(f.db.prepare('SELECT storageRefund FROM read_budget_compact_leases WHERE id=?').get(request.id).storageRefund,3,'rollback preserves the durable release tag');
  assert.equal(restart.settle(request.id,1,0,start).settled,true);
  assert.equal(restart.status(start).usage.charged,1);
  assert.equal(restart.status(start).usage.ledgerRows,5);
  assert.equal(f.db.prepare('SELECT storageRefund FROM read_budget_compact_leases WHERE id=?').get(request.id).storageRefund,0);
  f.db.close();
});

test('compact route and minute state stays bounded and retains accounting after eviction',()=>{
  const f=fixture();
  for(let n=0;n<300;n++) {
    const now=start+n*60000,r=f.ledger.reserve(claim(1,'public','/dynamic-'+n),now);
    assert.equal(r.allowed,true);f.ledger.settle(r.id,1,0,now);
  }
  const state=JSON.parse(f.db.prepare('SELECT state FROM read_budget_compact_days WHERE day=?').get(day).state);
  assert.ok(Object.keys(state.routes).length<=128);
  assert.equal(Object.values(state.routes).reduce((n,r)=>n+r.queries,0),300);
  assert.equal(Object.values(state.routes).reduce((n,r)=>n+r.measured,0),300);
  assert.equal(Object.keys(state.minutes).length,300);
  const restart=new ReadBudgetLedger(f.store,{day,rows:0},()=>{});
  assert.equal(restart.status(start+300*60000).usage.charged,300);
  f.db.close();
});

test('refusals never write cleanup or expiry and UTC rollover persists only one carry row',()=>{
  const f=fixture();
  for(let n=0;n<4;n++)assert.equal(f.ledger.reserve(claim(1),start).allowed,true);
  const before=f.db.prepare('SELECT total_changes() AS n').get().n;
  assert.equal(f.ledger.reserve(claim(1),start).reason,'concurrency');
  assert.equal(f.db.prepare('SELECT total_changes() AS n').get().n,before);
  const later=start+120_000,minute=Math.floor(later/60_000);
  changeState(f,day,state=>{state.minutes[minute]={charged:READ_BUDGET_POLICY.minuteRows,essential:0};});
  const burned=f.db.prepare('SELECT total_changes() AS n').get().n;
  assert.equal(f.ledger.reserve(claim(1),later).reason,'burn_rate');
  assert.equal(f.db.prepare('SELECT total_changes() AS n').get().n,burned,'expired leases stay untouched during denial');
  const tomorrow=Date.parse('2026-10-23T23:59:30Z');
  assert.equal(f.ledger.status(tomorrow).usage.charged,4);
  assert.equal(f.db.prepare('SELECT total_changes() AS n').get().n,burned,'status preview is read only');
  assert.equal(f.ledger.reserve(claim(1),tomorrow).reason,'utc_rollover');
  assert.equal(f.ledger.status(tomorrow).usage.charged,4);
  assert.equal(f.db.prepare('SELECT total_changes() AS n').get().n,burned+1,'the first rollover refusal persists its conservative carry once');
  for(let n=0;n<10;n++) {
    const restarted=new ReadBudgetLedger(f.store,{day,rows:0},()=>{});
    assert.equal(restarted.reserve(claim(1),tomorrow).reason,'utc_rollover');
  }
  assert.equal(f.db.prepare('SELECT total_changes() AS n').get().n,burned+1,'cold retries do not rewrite the carry');
  f.db.close();
});

test('unknown settlement retries are idempotent and late settlements pay todays storage allowance',()=>{
  const f=fixture(),r=f.ledger.reserve(claim(100),start);
  f.ledger.settle(r.id,null,0,start);
  const unknown=f.db.prepare('SELECT total_changes() AS n').get().n;
  for(let n=0;n<1000;n++)f.ledger.settle(r.id,null,0,start);
  assert.equal(f.db.prepare('SELECT total_changes() AS n').get().n,unknown);
  const tomorrow=Date.parse('2026-10-23T12:00:00Z');
  f.ledger.settle(r.id,10,0,tomorrow);
  assert.equal(f.ledger.status(tomorrow).usage.operations,1);
  assert.equal(f.ledger.status(tomorrow).usage.charged,100,'late success cannot refund the conservative carry');
  const other=f.ledger.reserve(claim(100),start+1000);
  changeState(f,'2026-10-23',state=>{state.ledgerRows=READ_BUDGET_POLICY.ledgerTotalRows;});
  const closed=f.db.prepare('SELECT total_changes() AS n').get().n;
  assert.equal(f.ledger.settle(other.id,10,0,tomorrow).reason,'do_storage_budget');
  assert.equal(f.db.prepare('SELECT total_changes() AS n').get().n,closed);
  f.db.close();
});

test('rollover preview never replaces persisted counters and refreshes after meaningful mutations',()=>{
  const f=fixture(),tomorrow=Date.parse('2026-10-23T12:00:00Z');
  const first=f.ledger.reserve(claim(100),start);
  assert.equal(f.ledger.status(tomorrow).usage.charged,100);
  // An operation on the preview's source day changes its unresolved carry.
  f.ledger.settle(first.id,20,0,start+1);
  assert.equal(f.ledger.status(tomorrow).usage.charged,0);
  const second=f.ledger.reserve(claim(200),start+2);
  assert.equal(f.ledger.status(tomorrow).usage.charged,200);
  f.ledger.settle(second.id,null,0,start+3);
  assert.equal(f.ledger.status(tomorrow).usage.charged,200);
  const next=f.ledger.reserve(claim(50),tomorrow);
  assert.equal(next.allowed,true);
  assert.equal(f.ledger.status(tomorrow).usage.charged,250);
  assert.equal(f.ledger.status(tomorrow).usage.operations,1);
  f.ledger.reconcile({day:'2026-10-23',rowsRead:4_500_000,observedAt:new Date(tomorrow).toISOString()},tomorrow);
  assert.equal(f.ledger.reserve(claim(1),tomorrow).reason,'daily_budget');
  assert.equal(f.ledger.status(tomorrow).usage.charged,4_500_000);
  const restart=new ReadBudgetLedger(f.store,{day,rows:0},()=>{});
  assert.equal(restart.reserve(claim(1),tomorrow).reason,'daily_budget');
  assert.equal(restart.status(tomorrow).usage.operations,1);
  f.db.close();
});

function fakeD1({reads=12,writes=0,wait,fail=false,missing=false}={}) {
  let calls=0,firstCalls=0;
  const create=sql=>({sql,bind(){return create(sql);},async all(){calls++;if(wait)await wait;if(fail)throw Error('D1 unknown response');return {success:true,results:[{answer:42}],meta:missing?{}:{rows_read:reads,rows_written:writes}};},async run(){return this.all();},async first(){firstCalls++;throw Error('first must not hide metadata');}});
  const db={prepare:create,async batch(statements){return Promise.all(statements.map(s=>s.all()));},withSession(){return {...db,getBookmark:()=> 'bookmark-1'};},async exec(){throw Error('raw bypass');},async dump(){throw Error('raw bypass');}};
  return {db,get calls(){return calls;},get firstCalls(){return firstCalls;}};
}
const environment=(ledger,now=start)=>({READ_BUDGET:{getByName:()=>({reserve:input=>Promise.resolve(ledger.reserve(input,now)),settle:(...args)=>Promise.resolve(ledger.settle(...args,now))})}});

test('the recorded 91864-row search cannot shut down health or escape quarantine through new keywords and routes',async()=>{
  const f=fixture(),raw=fakeD1({reads:91_864}),sql='SELECT answer FROM sample';
  const search=guardD1(raw.db,environment(f.ledger),{route:'/word/search/kwd=first',tier:'public'});
  await search.prepare(sql).bind('first').all();assert.equal(raw.calls,1);
  assert.equal(f.ledger.status(start).usage.charged,91_864);
  const restart=new ReadBudgetLedger(f.store,{day,rows:0},()=>{});
  const before=f.db.prepare('SELECT total_changes() AS n').get().n;
  for(const route of ['/word/search/kwd=other','/word/999','/another-api']) {
    await assert.rejects(()=>guardD1(raw.db,environment(restart),{route,tier:'public'}).prepare(sql).bind('other').all(),
      error=>error instanceof ReadBudgetError&&error.reason==='query_cost_circuit_open'&&error.sqlSubmitted===false);
  }
  assert.equal(f.db.prepare('SELECT total_changes() AS n').get().n,before,'denials spend no storage writes');
  assert.equal(raw.calls,1);
  const healthy=fakeD1({reads:1}),health=guardD1(healthy.db,environment(restart),{route:'/auth/health',tier:'essential'});
  assert.equal(await health.prepare('SELECT 1').first('answer'),42);
  assert.equal(healthy.calls,1);assert.equal(restart.status(start).usage.charged,91_865);
  const key=await queryCostKey([sql]);assert.match(key,/^[a-f0-9]{64}$/);
  assert.equal(Object.keys(restart.status(start).costCircuits)[0],'sql:'+key);
  assert.equal(restart.status(start).routes[0].route,'/word/search/:filter','search text is not retained as a route identity');
  f.db.close();
});

test('query quarantines remain bounded while daily spend and independent healthy queries remain enforced',()=>{
  const f=fixture();
  for(let index=0;index<140;index++) {
    const request=f.ledger.reserve({...claim(1),queryKey:index.toString(16).padStart(64,'0')},start);
    assert.equal(request.allowed,true);f.ledger.settle(request.id,2,0,start);
  }
  assert.equal(Object.keys(f.ledger.status(start).costCircuits).length,128);
  assert.equal(f.ledger.status(start).usage.charged,280);
  assert.equal(f.ledger.reserve({...claim(1),queryKey:'f'.repeat(64)},start).allowed,true);
  assert.equal(f.ledger.reserve({...claim(1),queryKey:'not-a-server-hash'},start).reason,'invalid_reservation');
  f.ledger.reconcile({day,rowsRead:4_500_000,observedAt:new Date(start).toISOString()},start);
  assert.equal(f.ledger.reserve({...claim(1),queryKey:'e'.repeat(64)},start).reason,'daily_budget');
  f.db.close();
});

test('first/all/run/batch/session are metered including reads caused by writes; raw escape hatches fail',async()=>{
  const f=fixture(),raw=fakeD1({reads:12,writes:4}),env=environment(f.ledger),db=guardD1(raw.db,env,{route:'/word/124?private=1',tier:'public'});
  assert.equal(await db.prepare('SELECT answer FROM sample').bind(1).first('answer'),42);
  assert.equal(raw.firstCalls,0);
  await db.prepare('UPDATE sample SET answer=42').run();
  await db.batch([db.prepare('SELECT answer FROM sample'),db.prepare('SELECT answer FROM sample')]);
  const session=db.withSession('first-primary');
  assert.equal(session.getBookmark(),'bookmark-1');await session.prepare('SELECT answer FROM sample').all();
  assert.equal(f.ledger.status(start).usage.charged,60);assert.equal(raw.calls,5);
  assert.equal(f.ledger.status(start).routes[0].writes,20);
  assert.equal(f.ledger.status(start).routes[0].route,'/word/:id');
  await assert.rejects(()=>db.exec('SELECT 1'),ReadBudgetError);
  await assert.rejects(()=>db.dump(),ReadBudgetError);
  await assert.rejects(()=>db.prepare('SELECT 1').raw(),ReadBudgetError);
  await assert.rejects(()=>db.batch([raw.db.prepare('SELECT 1')]),ReadBudgetError);
  await assert.rejects(()=>db.batch(Array.from({length:6},()=>db.prepare('SELECT answer FROM sample'))),ReadBudgetError);
  assert.equal(raw.calls,5);f.db.close();
});

test('987 concurrent callers cannot race past persisted global reservations',{timeout:30_000},async()=>{
  const f=fixture();let release;
  const wait=new Promise(resolve=>release=resolve),raw=fakeD1({reads:20,wait}),env=environment(f.ledger);
  const work=Array.from({length:987},(_,n)=>guardD1(raw.db,env,{route:'/word/'+n,tier:'public'}).prepare('SELECT answer FROM sample').all());
  // Hold the admitted queries until every other caller has exhausted its
  // contention retries. A fixed sleep could release slots before late timers
  // ran on a busy CI host, legitimately admitting more than the first four.
  const denied=new Promise(resolve=>{let count=0;for(const promise of work) promise.catch(()=>{if(++count===987-READ_BUDGET_POLICY.publicConcurrent)resolve();});});
  const settled=Promise.allSettled(work);await denied;
  assert.equal(raw.calls,4);assert.equal(f.ledger.status(start).usage.charged,200_000);
  release();const results=await settled;
  assert.equal(results.filter(r=>r.status==='fulfilled').length,4);assert.equal(f.ledger.status(start).usage.charged,80);
  f.db.close();
});

test('coordinator failure submits no SQL; unknown D1 result never refunds the reservation',async()=>{
  const raw=fakeD1(),broken={READ_BUDGET:{getByName:()=>({reserve:async()=>{throw Error('unavailable');}})}};
  await assert.rejects(()=>guardD1(raw.db,broken,{route:'/word',tier:'public'}).prepare('SELECT answer FROM sample').all(),error=>error instanceof ReadBudgetError&&error.sqlSubmitted===false);assert.equal(raw.calls,0);
  const f=fixture(),failed=fakeD1({fail:true});
  await assert.rejects(()=>guardD1(failed.db,environment(f.ledger),{route:'/word',tier:'public'}).prepare('SELECT answer FROM sample').all());
  assert.equal(f.ledger.status(start).usage.charged,50_000);
  const noMeta=fakeD1({missing:true});
  await assert.rejects(()=>guardD1(noMeta.db,environment(f.ledger),{route:'/word',tier:'public'}).prepare('SELECT answer FROM sample').all(),error=>error instanceof ReadBudgetError&&error.sqlSubmitted===true);
  assert.equal(f.ledger.status(start).usage.charged,100_000);f.db.close();
});

test('SQL LIMIT never becomes a scanned-row estimate; invalid contracts fail closed',()=>{
  assert.equal(queryReservation('SELECT * FROM definitions ORDER BY random() LIMIT 1'),50_000);
  assert.equal(queryReservation('SELECT * FROM users WHERE id=?'),128);
  assert.equal(queryReservation('SELECT 1'),1);
  assert.throws(()=>queryReservation('/* qamous-read:0 */ SELECT 1'),ReadBudgetError);
  assert.throws(()=>queryReservation('/* qamous-read:500000 */ SELECT 1'),ReadBudgetError);
});

test('public mutation barrier runs after admission and before SQL; denied writes retain cached content',async()=>{
  const f=fixture(),raw=fakeD1();let invalidations=0;
  const db=guardD1(raw.db,environment(f.ledger),{route:'/definitions/1',tier:'essential',beforeWrite:async()=>{assert.equal(raw.calls,1);invalidations++;}});
  await db.prepare('SELECT answer FROM sample').all();assert.equal(invalidations,0);
  await db.prepare('/* qamous-read:4000 */ UPDATE definitions SET definition=? WHERE id=?').bind('new',1).run();
  assert.equal(invalidations,1);assert.equal(raw.calls,2);
  f.ledger.reconcile({day,rowsRead:4_900_000,observedAt:new Date(start).toISOString()},start);
  await assert.rejects(()=>db.prepare('DELETE FROM definitions WHERE id=?').bind(1).run(),ReadBudgetError);
  assert.equal(invalidations,1);assert.equal(raw.calls,2);f.db.close();
});
