import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {db,disconnect} from '../lib/db.mjs';
import {client,success,cleanup,fixtureLocation,registerRequester} from './test-client.mjs';

test('individuals, hospitals and blood banks can request whole blood units privately',async t=>{
 const run=randomUUID(),city='Request-details-'+run,email='request-details-'+run+'@example.test';
 const requesterEmail='request-details-owner-'+run+'@example.test',strangerEmail='request-details-stranger-'+run+'@example.test';
 const donor=client(),requester=client(),stranger=client(),hospitals=[];
 const profile={...fixtureLocation,name:'Fictional request details donor',email,password:'Details@123',phone:'76'+String(Date.now()).slice(-8),blood:'B+',city,locality:'Central',consent:true};
 let pool,donorId,firstRequestId;
 try{
  await registerRequester(requester,requesterEmail);await registerRequester(stranger,strangerEmail);
  success(await donor.call('auth/signup',profile),'register request-details donor');
  donorId=success(await donor.call('donor/me'),'read request-details donor').profile.id;
  pool=await db();
  await t.test('request type and numeric quantity reach the requester, database and matched donor',async()=>{
   const examples=[['individual','3',3],['hospital',2,2],['blood_bank','7',7]];
   for(const [requester_type,units_required,expectedUnits] of examples){
    const hospital='Fictional request details '+requester_type+' '+run;hospitals.push(hospital);
    success(await requester.call('requests',{...fixtureLocation,hospital,phone:'0000000000',blood:'B+',city,locality:'Central',requester_type,units_required}),'create '+requester_type+' request');
    const own=success(await requester.call('requester'),'read own '+requester_type+' request').requests.find(r=>r.hospital===hospital);
    assert.ok(own);assert.equal(own.requester_type,requester_type);assert.equal(own.units_required,expectedUnits);assert.equal(typeof own.units_required,'number');
    firstRequestId||=own.id;
    const stored=(await pool.query('SELECT requester_type,units_required FROM bloodlink.requests WHERE id=$1',[own.id])).rows[0];
    assert.deepEqual(stored,{requester_type,units_required:expectedUnits});
   }
   await pool.query("UPDATE bloodlink.notifications n SET status='delivered' FROM bloodlink.requests r WHERE n.request_id=r.id AND r.city=$1 AND r.hospital=ANY($2::text[])",[city,hospitals]);
   const alerts=success(await donor.call('donor/me'),'read matched request details').notifications;
   for(const [requester_type,,expectedUnits] of examples){
    const alert=alerts.find(n=>n.hospital==='Fictional request details '+requester_type+' '+run);
    assert.ok(alert);assert.equal(alert.requester_type,requester_type);assert.equal(alert.units_required,expectedUnits);
    assert.equal(alert.coordinator_phone,null,'request metadata must not expose the coordinator before acceptance');
   }
   const other=success(await stranger.call('requester'),'read unrelated requester');
   assert.deepEqual(other.requests,[]);assert.deepEqual(other.connections,[]);
   const publicData=success(await stranger.call('public'),'read aggregate public data');
   assert.deepEqual(Object.keys(publicData),['counts']);
   assert.ok(!JSON.stringify(publicData).includes(hospitals[0]),'public data must not list individual requests');
  });
  await t.test('invalid types and quantities cannot create a request or donor notifications',async()=>{
   const hospital='Fictional rejected request details '+run;hospitals.push(hospital);
   const valid={...fixtureLocation,hospital,phone:'0000000000',blood:'B+',city,locality:'Central',requester_type:'hospital',units_required:2};
   const before=await pool.query('SELECT (SELECT count(*)::int FROM bloodlink.requests WHERE city=$1) AS requests,(SELECT count(*)::int FROM bloodlink.notifications n JOIN bloodlink.requests r ON r.id=n.request_id WHERE r.city=$1) AS notifications',[city]);
   for(const [field,value] of [
    ['requester_type',undefined],['requester_type','clinic'],['requester_type','__proto__'],['requester_type',{}],
    ['units_required',undefined],['units_required',''],['units_required',0],['units_required',-2],['units_required',1.5],['units_required','1e2'],['units_required',true],['units_required',[]],['units_required',2147483648],
   ]){
    const result=await requester.call('requests',{...valid,[field]:value});
    assert.equal(result.status,400,'invalid '+field+' must be rejected');assert.ok(result.data.fields?.[field],'identify the invalid '+field+' field');
   }
   const after=await pool.query('SELECT (SELECT count(*)::int FROM bloodlink.requests WHERE city=$1) AS requests,(SELECT count(*)::int FROM bloodlink.notifications n JOIN bloodlink.requests r ON r.id=n.request_id WHERE r.city=$1) AS notifications',[city]);
   assert.deepEqual(after.rows[0],before.rows[0],'invalid input must not partially create requests or alerts');
  });
  await t.test('older answered requests retain unknown type and quantity instead of invented defaults',async()=>{
   const hospital='Fictional legacy request details '+run;hospitals.push(hospital);
   const owner=(await pool.query('SELECT owner_key FROM bloodlink.requests WHERE id=$1',[firstRequestId])).rows[0].owner_key;
   const legacy=(await pool.query('INSERT INTO bloodlink.requests(owner_key,hospital,phone,blood,city,locality) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',[owner,hospital,'0000000000','B+',city,'Central'])).rows[0];
   await pool.query("INSERT INTO bloodlink.notifications(request_id,donor_id,status,response) VALUES($1,$2,'delivered','yes')",[legacy.id,donorId]);
   const own=success(await requester.call('requester'),'read older request').requests.find(r=>r.id===legacy.id);
   const alert=success(await donor.call('donor/me'),'read older alert').notifications.find(n=>n.hospital===hospital);
   for(const record of [own,alert]){assert.ok(record);assert.equal(record.requester_type,null);assert.equal(record.units_required,null);}
  });
 }finally{try{await cleanup(pool||await db(),{emails:[email,requesterEmail,strangerEmail],hospitals,city});}finally{await disconnect();}}
});
