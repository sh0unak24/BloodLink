import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {db,disconnect} from '../lib/db.mjs';
import {client,success,cleanup,fixtureLocation,registerRequester} from './test-client.mjs';

function noCoordinates(record,label){
 for(const key of ['latitude','longitude','geo_location'])assert.ok(!(key in record),label+' must not expose '+key);
}

test('nearby donor alerts use a private 10 km radius instead of city names',async t=>{
 const run=randomUUID(),city='Geo-'+run,emails=[],hospitals=[],requester=client(),stranger=client();
 const pool=await db();let sequence=0,requestId,inside,edge,outside,missing;
 // Derive fixture points with PostGIS's geodesic projection, independently of
 // the application's matching predicate. Coordinates stay far offshore.
 async function pointAt(metres,bearing=0){
  const result=await pool.query(`SELECT public.ST_Y(point::public.geometry) AS latitude,public.ST_X(point::public.geometry) AS longitude
   FROM (SELECT public.ST_Project(public.ST_SetSRID(public.ST_MakePoint($2,$1),4326)::public.geography,$3::double precision,radians($4::double precision)) AS point) projected`,[fixtureLocation.latitude,fixtureLocation.longitude,metres,bearing]);
  return result.rows[0];
 }
 async function register(label,changes={}){
  sequence++;
  const email='geo-'+label+'-'+run+'@example.test';emails.push(email);
  const fields={name:'Fictional geo donor '+label,email,phone:'75'+String(Date.now()).slice(-6)+String(sequence).padStart(2,'0'),blood:'B+',city,locality:'Central',available:true,...changes};
  const account=client();
  success(await account.call('auth/signup',{...fields,password:'Geo-test@123',consent:true}),'register '+label);
  const data=success(await account.call('donor/me'),'read '+label);
  if(fields.available===false)success(await account.call('availability',{id:data.profile.id,available:false}),'pause '+label);
  return {client:account,fields,id:data.profile.id,accountId:data.account.id};
 }
 async function update(record,changes={}){
  const {latitude,longitude,...fields}=record.fields;
  success(await record.client.call('donor/settings',{...fields,...changes}),'update '+record.fields.name);
 }
 async function request(label,changes={}){
  const hospital='Fictional geo request '+label+' '+run;hospitals.push(hospital);
  const body={...fixtureLocation,requester_type:'individual',units_required:2,hospital,phone:'0000000000',blood:'B+',city,locality:'Central',...changes};
  return {hospital,result:await requester.call('requests',body)};
 }
 async function alerts(record){return success(await record.client.call('donor/me'),'read private donor alerts').notifications;}
 try{
  for(const [account,label] of [[requester,'owner'],[stranger,'stranger']]){const email='geo-requester-'+label+'-'+run+'@example.test';emails.push(email);await registerRequester(account,email);}
  inside=await register('inside',{...await pointAt(9000,90),city:'Across-'+run,locality:'Different locality'});
  edge=await register('boundary',await pointAt(9999));
  outside=await register('outside',await pointAt(10001));
  missing=await register('missing');
  await register('wrong-group',{...fixtureLocation,blood:'O-'});
  await register('paused',{...fixtureLocation,available:false});

  await t.test('only available matching donors inside 10 km are notified, across city boundaries',async()=>{
   const created=await request('radius');
   assert.equal(success(created.result,'create nearby request').matched_donors,2);
   const own=success(await requester.call('requester'),'read saved request').requests.find(r=>r.hospital===created.hospital);
   assert.ok(own);assert.equal(own.has_location,true);requestId=own.id;
   const notified=await pool.query('SELECT donor_id FROM bloodlink.notifications WHERE request_id=$1',[requestId]);
   assert.deepEqual(notified.rows.map(row=>row.donor_id).sort(),[inside.id,edge.id].sort());
   await pool.query("UPDATE bloodlink.notifications SET status='delivered' WHERE request_id=$1",[requestId]);
   const notification=(await alerts(inside)).find(n=>n.hospital===created.hospital);
   assert.ok(notification,'nearby donor in another city/locality still receives the alert');
   assert.equal(notification.coordinator_phone,null);noCoordinates(notification,'donor alert');
   const ownProfile=success(await inside.client.call('donor/me'),'read own location').profile;
   assert.equal(ownProfile.latitude,inside.fields.latitude);assert.equal(ownProfile.longitude,inside.fields.longitude);
   const other=success(await stranger.call('requester'),'read unrelated requester');
   assert.deepEqual(other.requests,[]);assert.deepEqual(other.connections,[]);
   assert.deepEqual(Object.keys(success(await stranger.call('public'),'read public counts')),['counts']);
  });

  await t.test('coordinate changes and forged old alerts cannot bypass the radius; answered history stays private',async()=>{
   const edgeAlert=(await alerts(edge)).find(n=>n.request_status==='open');assert.ok(edgeAlert);
   success(await edge.client.call('respond',{id:edgeAlert.id,response:'yes'}),'accept an inside-radius request');
   await update(edge,{latitude:null,longitude:null});
   const answered=(await alerts(edge)).find(n=>n.id===edgeAlert.id);
   assert.ok(answered,'accepted history remains after location is cleared');assert.equal(answered.coordinator_phone,'0000000000');noCoordinates(answered,'accepted donor history');
   const connection=success(await requester.call('requester'),'read accepted donor').connections.find(c=>c.id===edgeAlert.id);
   assert.ok(connection);assert.equal(connection.phone,edge.fields.phone);noCoordinates(connection,'accepted donor contact');

   const insideAlert=(await alerts(inside)).find(n=>n.request_status==='open');assert.ok(insideAlert);
   await update(inside,await pointAt(11000,90));
   assert.ok(!(await alerts(inside)).some(n=>n.id===insideAlert.id));
   for(const response of ['yes','no'])assert.equal((await inside.client.call('respond',{id:insideAlert.id,response})).status,409);
   for(const record of [outside,missing]){
    const fake=(await pool.query("INSERT INTO bloodlink.notifications(request_id,donor_id,status) VALUES($1,$2,'delivered') RETURNING id",[requestId,record.id])).rows[0];
    assert.ok(!(await alerts(record)).some(n=>n.id===fake.id));
    assert.equal((await record.client.call('respond',{id:fake.id,response:'yes'})).status,409,'an old notification cannot override missing or outside coordinates');
   }
  });

  await t.test('registration can omit location; settings preserve or clear it; requests cannot fall back to city matching',async()=>{
   const initial=success(await missing.client.call('donor/me'),'read location-free registration').profile;
   assert.equal(initial.latitude,null);assert.equal(initial.longitude,null);
   await update(missing,fixtureLocation);
   await update(missing,{name:'Fictional renamed geo donor'});
   const saved=success(await missing.client.call('donor/me'),'read preserved location').profile;
   assert.equal(saved.latitude,fixtureLocation.latitude);assert.equal(saved.longitude,fixtureLocation.longitude);
   await update(missing,{latitude:null,longitude:null});
   const cleared=success(await missing.client.call('donor/me'),'read cleared location').profile;
   assert.equal(cleared.latitude,null);assert.equal(cleared.longitude,null);
   for(const coordinates of [{latitude:0},{latitude:true,longitude:0},{latitude:0,longitude:181},{latitude:[],longitude:0}]){
    const email='geo-invalid-'+emails.length+'-'+run+'@example.test';emails.push(email);
    const invalidSignup=await client().call('auth/signup',{...missing.fields,email,password:'Geo-test@123',consent:true,...coordinates});
    assert.equal(invalidSignup.status,400);assert.ok(invalidSignup.data.fields?.location);
    const invalidSettings=await missing.client.call('donor/settings',{...missing.fields,...coordinates});
    assert.equal(invalidSettings.status,400);assert.ok(invalidSettings.data.fields?.location);
   }
   const unchanged=success(await missing.client.call('donor/me'),'invalid settings do not change saved location').profile;
   assert.equal(unchanged.latitude,null);assert.equal(unchanged.longitude,null);

   const before=(await pool.query('SELECT count(*)::int AS count FROM bloodlink.requests WHERE city=$1',[city])).rows[0].count;
   for(const changes of [
    {latitude:undefined,longitude:undefined},{latitude:91},{longitude:181},{latitude:true},{longitude:[]},{latitude:null},
   ]){
    const invalid=await request('invalid-'+hospitals.length,changes);
    assert.equal(invalid.result.status,400);assert.ok(invalid.result.data.fields?.location);
   }
   assert.equal((await pool.query('SELECT count(*)::int AS count FROM bloodlink.requests WHERE city=$1',[city])).rows[0].count,before);
   const created=await request('no-fallback');assert.equal(success(created.result,'create request after donors move or clear location').matched_donors,0);
  });

  await t.test('older requests without coordinates stay in owner/history views without actionable nearby alerts',async()=>{
   const owner=(await pool.query('SELECT owner_key FROM bloodlink.requests WHERE id=$1',[requestId])).rows[0].owner_key;
   const hospital='Fictional geo legacy request '+run;hospitals.push(hospital);
   const legacy=(await pool.query('INSERT INTO bloodlink.requests(owner_key,hospital,phone,blood,city,locality) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',[owner,hospital,'0000000000','B+',city,'Central'])).rows[0];
   const pending=(await pool.query("INSERT INTO bloodlink.notifications(request_id,donor_id,status) VALUES($1,$2,'delivered') RETURNING id",[legacy.id,inside.id])).rows[0];
   await pool.query("INSERT INTO bloodlink.notifications(request_id,donor_id,status,response) VALUES($1,$2,'delivered','yes')",[legacy.id,edge.id]);
   const own=success(await requester.call('requester'),'read legacy request').requests.find(r=>r.id===legacy.id);
   assert.ok(own);assert.equal(own.has_location,false);
   assert.ok(!(await alerts(inside)).some(n=>n.id===pending.id));
   assert.equal((await inside.client.call('respond',{id:pending.id,response:'yes'})).status,409);
   assert.ok((await alerts(edge)).some(n=>n.hospital===hospital),'answered legacy history is preserved');
  });
 }finally{try{await cleanup(pool,{emails,hospitals,city});}finally{await disconnect();}}
});
