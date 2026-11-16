import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {db,disconnect} from '../lib/db.mjs';
import {client,success,cleanup,fixtureLocation,registerRequester} from './test-client.mjs';

test('profile edits preserve requested blood groups and prevent responses to stale matches',async t=>{
 const run=randomUUID(),city='Match-review-'+run,email='match-review-'+run+'@example.test';
 const requesterEmail='match-owner-'+run+'@example.test';
 const phone='99'+String(Date.now()).slice(-8),donor=client(),requester=client(),hospitals=[];
 const profile={...fixtureLocation,name:'Fictional matching review donor',email,phone,blood:'B+',city,locality:'Central',available:true};
 async function update(changes={}){success(await donor.call('donor/settings',{...profile,...changes}),'update matching profile');}
 async function alert(label){
  const hospital='Fictional matching review '+label+' '+run;hospitals.push(hospital);
  success(await requester.call('requests',{...fixtureLocation,requester_type:'individual',units_required:2,hospital,phone:'0000000000',blood:'B+',city,locality:'Central'}),'create matched request');
  const pool=await db();
  await pool.query("UPDATE bloodlink.notifications n SET status='delivered' FROM bloodlink.requests r WHERE n.request_id=r.id AND r.hospital=$1 AND r.city=$2",[hospital,city]);
  const notification=success(await donor.call('donor/me'),'read matched alert').notifications.find(n=>n.hospital===hospital);
  assert.ok(notification,'matching request must reach the donor');return notification;
 }
 try{
  await registerRequester(requester,requesterEmail);
  success(await donor.call('auth/signup',{...profile,password:'Review@123',consent:true}),'register matching fixture');
  await t.test('an answered request keeps the hospital blood group after a profile edit',async()=>{
   const notification=await alert('history');
   success(await donor.call('respond',{id:notification.id,response:'yes'}),'accept matching request');
   await update({blood:'A-'});
   const data=success(await donor.call('donor/me'),'read accepted history');
   assert.equal(data.profile.blood,'A-');
   const history=data.notifications.find(n=>n.id===notification.id);assert.ok(history);
   assert.equal(history.blood,'B+','hospital requirement must never inherit the edited donor group');
   assert.equal(history.coordinator_phone,'0000000000','accepted contact sharing is preserved');
  });
  await t.test('an unanswered blood-group mismatch is hidden and cannot be accepted or declined',async()=>{
   await update();const notification=await alert('blood');await update({blood:'A-'});
   const data=success(await donor.call('donor/me'),'read mismatched alerts');
   assert.ok(!data.notifications.some(n=>n.id===notification.id),'stale match must leave the actionable feed');
   for(const response of ['yes','no'])assert.equal((await donor.call('respond',{id:notification.id,response})).status,409);
  });
  await t.test('moving outside the radius or removing location cannot be bypassed with an old alert ID',async()=>{
   await update();const notification=await alert('location');
   for(const changes of [{latitude:-50,longitude:-130},{latitude:null,longitude:null}]){
    await update(changes);
    assert.ok(!success(await donor.call('donor/me'),'read changed coordinates').notifications.some(n=>n.id===notification.id));
    assert.equal((await donor.call('respond',{id:notification.id,response:'yes'})).status,409);
   }
  });
  await t.test('city and locality labels do not override a matching saved location',async()=>{
   await update();const notification=await alert('labels');await update({city:city+' changed',locality:'Another locality'});
   assert.ok(success(await donor.call('donor/me'),'read changed labels').notifications.some(n=>n.id===notification.id));
   success(await donor.call('respond',{id:notification.id,response:'yes'}),'answer nearby request across location labels');
  });
  await t.test('pausing new alerts does not block an already delivered matching request',async()=>{
   await update();const notification=await alert('paused');await update({available:false});
   assert.ok(success(await donor.call('donor/me'),'read paused profile').notifications.some(n=>n.id===notification.id));
   success(await donor.call('respond',{id:notification.id,response:'yes'}),'answer previously delivered matching request');
  });
 }finally{try{await cleanup(await db(),{emails:[email,requesterEmail],hospitals,city});}finally{await disconnect();}}
});
