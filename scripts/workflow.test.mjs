import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {db,deliver,disconnect} from '../lib/db.mjs';
import {client,success,cleanup,fixtureLocation,registerRequester} from './test-client.mjs';

test('donor accounts protect profiles, matching, consent and revoked sessions',async()=>{
 const run=randomUUID(),suffix=String(Date.now()).slice(-8),city='Auth-test-'+run;
 const email=`donor-${run}@example.test`,otherEmail=`other-${run}@example.test`,password='abc12!';
 const phone='90'+suffix,otherPhone='91'+suffix,coordinatorPhone='92'+suffix;
 const hospital='Fictional auth hospital '+run,pausedHospital='Fictional paused hospital '+run;
 const requesterEmail='requester-'+run+'@example.test';
 const donor=client(),other=client(),requester=client(),visitor=client();
 const fixture={...fixtureLocation,name:'Fictional auth donor',email,password,phone,blood:'A+',city,locality:'Central',consent:true};
 try{
  await registerRequester(requester,requesterEmail);
  assert.equal((await visitor.call('requester')).status,401,'requester history requires an account');
  assert.equal((await visitor.call('donor/me')).status,401,'anonymous donor profile access');
  assert.equal((await visitor.call('donors',fixture)).status,401,'legacy anonymous registration must be gated');
  assert.equal((await donor.call('auth/signup',{...fixture,consent:false})).status,400,'registration requires consent');
  for(const invalidPassword of ['abc1!', 'abcdef', '123456', 'abc12 ']){
   const invalid=await donor.call('auth/signup',{...fixture,password:invalidPassword});
   assert.equal(invalid.status,400,'signup rejects passwords that do not meet the shared policy');
   assert.ok(invalid.data.fields.password,'signup identifies the invalid password field');
  }
  const registered=await donor.call('auth/signup',fixture);
  const account=success(registered,'signup').account;
  assert.equal(account.email,email);
  assert.ok(registered.setCookies.some(c=>c.startsWith('bloodlink_auth=')&&/HttpOnly/i.test(c)&&/SameSite=Strict/i.test(c)),'auth cookie must be HttpOnly and SameSite Strict');
  const own=success(await donor.call('donor/me'),'own donor profile');
  const donorId=own.profile.id;
  assert.equal(own.profile.name,fixture.name);
  assert.equal(own.profile.phone,phone);
  assert.ok(!JSON.stringify(own).includes(password),'raw passwords must never be returned');
  assert.ok(!JSON.stringify(own).includes('password_hash'),'password hashes must never be returned');
  success(await other.call('auth/signup',{...fixture,name:'Fictional second donor',email:otherEmail,phone:otherPhone,blood:'O-'}),'second donor signup');
  const otherDashboard=success(await other.call('dashboard'),'second donor dashboard');
  assert.equal(otherDashboard.donors.length,1);
  assert.notEqual(otherDashboard.donors[0].id,donorId,'accounts must not share profiles');
  assert.equal((await other.call('availability',{id:donorId,available:false})).status,404,'cannot change another donor availability');
  assert.equal((await visitor.call('availability',{id:donorId,available:false})).status,401,'availability requires authentication');

  const wrongLogin=client();
  assert.equal((await wrongLogin.call('auth/signin',{email,password:'Not the donor password'})).status,401);
  const freshLogin=client();
  success(await freshLogin.call('auth/signin',{email:email.toUpperCase(),password}),'fresh browser signin');
  assert.equal(success(await freshLogin.call('donor/me'),'fresh browser profile').profile.id,donorId,'account login must recover donor profile across browsers');

  success(await requester.call('requests',{...fixtureLocation,requester_type:'individual',units_required:2,hospital,phone:coordinatorPhone,blood:'A+',city,locality:'Central'}),'blood request');
  const requestData=success(await requester.call('requester'),'requester dashboard');
  const requestId=requestData.requests.find(r=>r.hospital===hospital).id;
  await deliver();
  const profile=success(await donor.call('donor/me'),'donor alert');
  const alert=profile.notifications.find(n=>n.hospital===hospital);
  assert.ok(alert,'matching donor should receive an alert');
  assert.equal(alert.coordinator_phone,null,'coordinator contact stays hidden before acceptance');
  assert.equal((await visitor.call('dashboard')).status,401,'donor dashboard API requires authentication');
  const publicResult=await visitor.call('public');
  const publicData=success(publicResult,'public community counts');
  assert.deepEqual(Object.keys(publicData),['counts'],'public endpoint returns aggregate counts only');
  assert.deepEqual(Object.keys(publicData.counts).sort(),['connections','donors','requests']);
  assert.equal(publicResult.setCookies.length,0,'public counts do not create a requester or donor session');
  assert.ok(!JSON.stringify(publicData).includes(phone));
  const strangerRequests=success(await other.call('requester'),'unrelated signed-in requester records');
  assert.deepEqual(Object.keys(strangerRequests).sort(),['account','connections','requests']);
  assert.equal(strangerRequests.requests.length,0,'another requester cannot see a blood request');
  assert.equal(strangerRequests.connections.length,0,'another requester cannot see accepted contacts');
  assert.equal((await visitor.call('respond',{id:alert.id,response:'yes'})).status,401,'anonymous response is forbidden');
  const forbidden=await other.call('respond',{id:alert.id,response:'yes'});
  assert.ok([403,404,409].includes(forbidden.status),'another donor must not respond to this alert');
  assert.equal((await other.call('close',{id:requestId})).status,404,'another session cannot close requester record');
  success(await donor.call('respond',{id:alert.id,response:'yes'}),'accept donor connection');
  assert.equal((await donor.call('respond',{id:alert.id,response:'no'})).status,409,'response is recorded once');
  const accepted=success(await requester.call('requester'),'requester accepted connection').connections.find(c=>c.request_id===requestId);
  assert.equal(accepted.phone,phone,'consented donor contact visible to correct requester');
  const donorAccepted=success(await donor.call('donor/me'),'accepted donor alert').notifications.find(n=>n.id===alert.id);
  assert.equal(donorAccepted.coordinator_phone,coordinatorPhone);
  success(await requester.call('close',{id:requestId}),'close request');
  assert.equal((await donor.call('respond',{id:alert.id,response:'yes'})).status,409,'closed request rejects responses');

  success(await donor.call('availability',{id:donorId,available:false}),'pause donor');
  success(await requester.call('requests',{...fixtureLocation,requester_type:'individual',units_required:2,hospital:pausedHospital,phone:coordinatorPhone,blood:'A+',city,locality:'Central'}),'paused request');
  const pausedRequestId=success(await requester.call('requester'),'paused requester record').requests.find(r=>r.hospital===pausedHospital).id;
  const p=await db();
  const createdJobs=await p.query('SELECT id FROM bloodlink.notifications WHERE request_id=$1',[pausedRequestId]);
  assert.equal(createdJobs.rowCount,0,'paused donors are excluded from matching');
  // Model a job already queued before a pause without racing the running worker.
  await p.query('INSERT INTO bloodlink.notifications(request_id,donor_id) VALUES($1,$2)',[pausedRequestId,donorId]);
  await deliver();
  const cancelled=await p.query('SELECT status FROM bloodlink.notifications WHERE request_id=$1 AND donor_id=$2',[pausedRequestId,donorId]);
  assert.equal(cancelled.rows[0].status,'cancelled','delivery rechecks current availability');

  const revokedCookies=freshLogin.cookies();
  success(await freshLogin.call('auth/signout',{}),'signout');
  assert.equal((await freshLogin.call('donor/me')).status,401,'logged out browser loses access');
  const replay=client(revokedCookies);
  assert.equal((await replay.call('donor/me')).status,401,'revoked session token cannot be replayed');
  assert.equal(success(await donor.call('donor/me'),'other session remains signed in').profile.id,donorId);
 }finally{
  try{await cleanup(await db(),{emails:[email,otherEmail,requesterEmail],hospitals:[hospital,pausedHospital],city});}finally{await disconnect();}
 }
});
