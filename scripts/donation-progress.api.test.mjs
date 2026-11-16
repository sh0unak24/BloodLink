import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {db,deliver,disconnect} from '../lib/db.mjs';
import {client,success,cleanup,fixtureLocation,registerRequester} from './test-client.mjs';

function privateLocation(row,label){
 for(const key of ['latitude','longitude','geo_location'])assert.ok(!(key in row),label+' must not expose '+key);
}

test('requesters confirm unique donations and nearby donors see bounded private progress',async t=>{
 const run=randomUUID(),city='Progress-'+run,emails=[],hospitals=[],owner=client(),stranger=client();
 const pool=await db(),suffix=String(Date.now()).slice(-6);let sequence=0,main,peer,waiting,outside,large,race,largeAlert,raceAlerts,winner;
 const bulk=[];
 const point={latitude:fixtureLocation.latitude-3,longitude:fixtureLocation.longitude-3};
 async function register(label,changes={}){
  sequence++;const email='progress-'+label+'-'+run+'@example.test';emails.push(email);
  const fields={name:'Fictional progress donor '+label,email,phone:'74'+suffix+String(sequence).padStart(2,'0'),blood:'B+',city,locality:'Central',available:true,...point,...changes};
  const account=client();success(await account.call('auth/signup',{...fields,password:'Progress-test@123',consent:true}),'register '+label);
  const own=success(await account.call('donor/me'),'read '+label+' profile');
  return {client:account,fields,id:own.profile.id};
 }
 async function create(label,units_required=50){
  const hospital='Fictional progress '+label+' '+run;hospitals.push(hospital);
  success(await owner.call('requests',{...point,requester_type:'hospital',units_required,hospital,phone:'0000000000',blood:'B+',city,locality:'Central'}),'create '+label+' request');
  const own=success(await owner.call('requester'),'read created request').requests.find(r=>r.hospital===hospital);assert.ok(own);return own;
 }
 async function request(id){return success(await owner.call('requester'),'read request progress').requests.find(r=>r.id===id);}
 async function alert(record,id){return success(await record.client.call('donor/me'),'read donor progress').notifications.find(n=>n.id===id);}
 async function confirm(id,completed=true,account=owner){return account.call('donation',{id,completed});}
 async function markDelivered(id,donorIds){await pool.query("UPDATE bloodlink.notifications SET status='delivered' WHERE request_id=$1 AND ($2::uuid[] IS NULL OR donor_id=ANY($2::uuid[]))",[id,donorIds||null]);}
 try{
  for(const [account,label] of [[owner,'owner'],[stranger,'stranger']]){const email='progress-requester-'+label+'-'+run+'@example.test';emails.push(email);await registerRequester(account,email);}
  main=await register('main',{city:'Across-'+run,locality:'Different city label'});
  peer=await register('peer');waiting=await register('waiting');
  outside=await register('outside',{latitude:point.latitude+1});
  large=await create('50 units');await markDelivered(large.id);
  const initial=(await pool.query('SELECT id,donor_id FROM bloodlink.notifications WHERE request_id=$1',[large.id])).rows;
  assert.deepEqual(initial.map(n=>n.donor_id).sort(),[main.id,peer.id,waiting.id].sort());
  largeAlert=initial.find(n=>n.donor_id===main.id).id;

  await t.test('acceptance is not a completed donation and only the requester can confirm receipt',async()=>{
   success(await main.client.call('respond',{id:largeAlert,response:'yes'}),'accept a request');
   const before=await request(large.id);assert.equal(before.units_completed,0);assert.equal(before.units_remaining,50);
   assert.equal((await confirm(largeAlert,true,stranger)).status,404,'an unrelated requester cannot confirm');
   assert.equal((await confirm(largeAlert,true,main.client)).status,404,'the donor cannot self-confirm receipt');
   const notAccepted=initial.find(n=>n.donor_id===peer.id).id;
   assert.equal((await confirm(notAccepted)).status,409,'a pending willingness response cannot be counted');
   for(const body of [{id:largeAlert,completed:'true'},{id:largeAlert},{completed:true},{id:123,completed:true}])assert.equal((await owner.call('donation',body)).status,400);
   const unchanged=await request(large.id);assert.equal(unchanged.units_completed,0);assert.equal(unchanged.units_remaining,50);
  });

  await t.test('50 required and 30 confirmed means 20 remaining without exposing other donors',async()=>{
   // Model 29 previously completed donations in one fixture batch. The 30th is
   // recorded through the real requester endpoint rather than an aggregate edit.
   for(let index=0;index<29;index++){
    const email='progress-completed-'+index+'-'+run+'@example.test';emails.push(email);
    bulk.push({account_id:randomUUID(),donor_id:randomUUID(),notification_id:randomUUID(),email,name:'Fictional completed donor '+index,phone:'73'+suffix+String(index).padStart(2,'0')});
   }
   const connection=await pool.connect();
   try{
    await connection.query('BEGIN');
    await connection.query(`INSERT INTO bloodlink.accounts(id,name,email,password_hash)
     SELECT account_id,name,email,'test-only-not-for-login' FROM jsonb_to_recordset($1::jsonb) AS x(account_id uuid,name text,email text)`,[JSON.stringify(bulk)]);
    await connection.query(`INSERT INTO bloodlink.donors(id,owner_key,account_id,name,phone,blood,city,locality,latitude,longitude)
     SELECT donor_id,$2,account_id,name,phone,'B+',$3,'Central',$4,$5 FROM jsonb_to_recordset($1::jsonb) AS x(donor_id uuid,account_id uuid,name text,phone text)`,[JSON.stringify(bulk),'progress-fixture-'+run,city,point.latitude,point.longitude]);
    await connection.query(`INSERT INTO bloodlink.notifications(id,request_id,donor_id,status,response,donated_at)
     SELECT notification_id,$2,donor_id,'delivered','yes',now() FROM jsonb_to_recordset($1::jsonb) AS x(notification_id uuid,donor_id uuid)`,[JSON.stringify(bulk),large.id]);
    await connection.query('COMMIT');
   }catch(error){await connection.query('ROLLBACK');throw error;}finally{connection.release();}
   success(await confirm(largeAlert),'confirm the 30th donation');
   const own=await request(large.id);assert.equal(own.units_required,50);assert.equal(own.units_completed,30);assert.equal(own.units_remaining,20);privateLocation(own,'request activity');
   const pending=await alert(peer,initial.find(n=>n.donor_id===peer.id).id);
   assert.equal(pending.units_completed,30);assert.equal(pending.units_remaining,20);assert.equal(pending.coordinator_phone,null);assert.equal(pending.donated_at,null);privateLocation(pending,'nearby alert');
   assert.ok(!JSON.stringify(pending).includes(bulk[0].name));assert.ok(!JSON.stringify(pending).includes(bulk[0].phone));
   const ownConnection=success(await owner.call('requester'),'read confirmed donor').connections.find(c=>c.id===largeAlert);
   assert.ok(ownConnection.donated_at);privateLocation(ownConnection,'accepted donor connection');
   const unrelated=success(await stranger.call('requester'),'unrelated requester history');assert.deepEqual(unrelated.requests,[]);assert.deepEqual(unrelated.connections,[]);assert.equal(unrelated.account.role,'requester');
   assert.deepEqual(Object.keys(success(await stranger.call('public'),'public community data')),['counts']);
  });

  await t.test('confirmation and corrections are idempotent and cannot be forged by outside donors',async()=>{
   const timestamp=(await alert(main,largeAlert)).donated_at;assert.ok(timestamp);
   success(await confirm(largeAlert),'repeat donation confirmation');
   assert.equal((await alert(main,largeAlert)).donated_at,timestamp);
   assert.equal((await request(large.id)).units_completed,30);
   success(await confirm(largeAlert,false),'undo a mistaken confirmation');
   success(await confirm(largeAlert,false),'repeat correction');
   assert.equal((await request(large.id)).units_completed,29);assert.equal((await request(large.id)).units_remaining,21);
   success(await confirm(largeAlert),'restore the actual receipt');
   const fake=(await pool.query("INSERT INTO bloodlink.notifications(request_id,donor_id,status) VALUES($1,$2,'delivered') RETURNING id",[large.id,outside.id])).rows[0];
   assert.ok(!success(await outside.client.call('donor/me'),'read outside donor').notifications.some(n=>n.id===fake.id),'an outside donor cannot view live progress through an old alert');
   assert.equal((await outside.client.call('respond',{id:fake.id,response:'yes'})).status,409);
   assert.equal((await confirm(fake.id)).status,409,'an unaccepted forged alert cannot count toward the target');
   assert.equal((await request(large.id)).units_completed,30);
  });

  await t.test('the final unit is serialized across concurrent confirmations and fulfilled requests stop recruiting',async()=>{
   await pool.query('UPDATE bloodlink.donors SET available=false WHERE id=ANY($1::uuid[])',[bulk.map(d=>d.donor_id)]);
   race=await create('last unit',1);await markDelivered(race.id);
   raceAlerts=(await pool.query('SELECT id,donor_id FROM bloodlink.notifications WHERE request_id=$1',[race.id])).rows;
   const a=raceAlerts.find(n=>n.donor_id===main.id),b=raceAlerts.find(n=>n.donor_id===peer.id),pending=raceAlerts.find(n=>n.donor_id===waiting.id);
   success(await main.client.call('respond',{id:a.id,response:'yes'}),'first willing donor');
   success(await peer.client.call('respond',{id:b.id,response:'yes'}),'second willing donor');
   const simultaneous=await Promise.all([confirm(a.id),confirm(b.id)]);
   assert.deepEqual(simultaneous.map(result=>result.status).sort(),[200,409]);winner=simultaneous[0].status===200?a:b;
   const full=await request(race.id);assert.equal(full.units_completed,1);assert.equal(full.units_remaining,0);assert.equal(full.status,'open','target completion does not manually close the request');
   for(const response of ['yes','no'])assert.equal((await waiting.client.call('respond',{id:pending.id,response})).status,409);
   const visible=await alert(waiting,pending.id);assert.ok(visible);assert.equal(visible.units_remaining,0);assert.equal(visible.coordinator_phone,null);
   // This donor is eligible again only after the request was created. An old,
   // queued notification must still be cancelled because the target is full.
   await pool.query('UPDATE bloodlink.donors SET available=true WHERE id=$1',[bulk[0].donor_id]);
   const queued=(await pool.query("INSERT INTO bloodlink.notifications(request_id,donor_id) VALUES($1,$2) RETURNING id",[race.id,bulk[0].donor_id])).rows[0];
   await deliver();
   assert.equal((await pool.query('SELECT status FROM bloodlink.notifications WHERE id=$1',[queued.id])).rows[0].status,'cancelled');
  });

  await t.test('a correction on a closed request preserves closure, while unknown legacy targets stay unknown',async()=>{
   success(await owner.call('close',{id:race.id}),'close the fulfilled request');
   success(await confirm(winner.id,false),'correct a closed request');
   success(await confirm(winner.id,false),'repeat closed correction');
   const closed=await request(race.id);assert.equal(closed.status,'closed');assert.equal(closed.units_completed,0);assert.equal(closed.units_remaining,1);
   assert.equal((await confirm(winner.id)).status,409,'a correction cannot reopen a closed recruitment request');
   const hospital='Fictional progress legacy '+run;hospitals.push(hospital);
   const key=(await pool.query('SELECT owner_key FROM bloodlink.requests WHERE id=$1',[large.id])).rows[0].owner_key;
   const legacy=(await pool.query('INSERT INTO bloodlink.requests(owner_key,hospital,phone,blood,city,locality,latitude,longitude) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',[key,hospital,'0000000000','B+',city,'Central',point.latitude,point.longitude])).rows[0];
   const accepted=(await pool.query("INSERT INTO bloodlink.notifications(request_id,donor_id,status,response) VALUES($1,$2,'delivered','yes') RETURNING id",[legacy.id,main.id])).rows[0];
   const unknown=await request(legacy.id);assert.equal(unknown.units_required,null);assert.equal(unknown.units_remaining,null);
   assert.equal((await confirm(accepted.id)).status,409,'unknown target cannot invent a unit goal');
  });

  await t.test('answered history stays available after a move without revealing live progress outside 10 km',async()=>{
   success(await main.client.call('donor/settings',{...main.fields,latitude:point.latitude+1,longitude:point.longitude+1}),'move the donor away');
   const historic=await alert(main,largeAlert);assert.ok(historic);assert.ok(historic.donated_at);
   assert.equal(historic.units_completed,null);assert.equal(historic.units_remaining,null);privateLocation(historic,'historical donor alert');
   const current=await request(large.id);assert.equal(current.units_completed,30);assert.equal(current.units_remaining,20);
  });
 }finally{try{await cleanup(pool,{emails,hospitals,city});}finally{await disconnect();}}
});
