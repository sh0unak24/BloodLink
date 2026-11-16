import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {db,disconnect} from '../lib/db.mjs';
import {base,client,success,cleanup,fixtureLocation,registerRequester} from './test-client.mjs';

async function page(path,cookie=''){
 const response=await fetch(base+path,{redirect:'manual',headers:cookie?{cookie}:{}});
 return {status:response.status,location:response.headers.get('location'),body:await response.text()};
}

test('requester accounts privately own requests across browsers and guard donor receipts',async t=>{
 const run=randomUUID(),city='Requester-auth-'+run,password='Requester-test@123';
 const email='requester-owner-'+run+'@example.test',otherEmail='requester-other-'+run+'@example.test',donorEmail='requester-donor-'+run+'@example.test';
 const owner=client(),other=client(),donor=client(),visitor=client(),fresh=client(),hospitals=[];
 const pool=await db();let account,requestId,notificationId,legacyId;
 const request={...fixtureLocation,requester_type:'hospital',units_required:2,hospital:'Fictional requester hospital '+run,phone:'0000000000',blood:'B+',city,locality:'Central'};
 hospitals.push(request.hospital);
 try{
  await t.test('anonymous visitors cannot create or inspect requests, close them or confirm donations',async()=>{
   for(const [endpoint,body] of [['requester',undefined],['requests',request],['close',{id:randomUUID()}],['donation',{id:randomUUID(),completed:true}]]){
    assert.equal((await visitor.call(endpoint,body)).status,401,endpoint+' requires a live account');
   }
   for(const path of ['/request','/requester']){
    const result=await page(path);assert.equal(result.status,307,path+' redirects before rendering private content');
    const destination=new URL(result.location,base);assert.equal(destination.pathname,'/signin');assert.equal(destination.searchParams.get('role'),'requester');
    assert.ok(!result.body.includes(request.hospital));
   }
  });

  await t.test('requester signup validates a small account form and creates no donor profile',async()=>{
   for(const [field,value] of [['name',' '],['email','missing-at.example.test'],['password','abcdef']]){
    const result=await owner.call('auth/signup',{role:'requester',name:'Fictional requester',email,password,[field]:value});
    assert.equal(result.status,400);assert.ok(result.data.fields?.[field]);
   }
   account=await registerRequester(owner,email);
   assert.equal(account.role,'requester');assert.equal(account.email,email);
   assert.equal(success(await owner.call('auth/me'),'requester identity').account.id,account.id);
   assert.equal((await owner.call('donor/me')).status,403);assert.equal((await owner.call('dashboard')).status,403);
   for(const endpoint of ['donors','respond','availability','donor/settings'])assert.equal((await owner.call(endpoint,{})).status,403,'requester role cannot use donor-only action '+endpoint);
   assert.equal((await pool.query('SELECT id FROM bloodlink.donors WHERE account_id=$1',[account.id])).rowCount,0,'requester signup must not manufacture a donor');
   const privatePage=await page('/requester',owner.cookies());assert.equal(privatePage.status,200);assert.match(privatePage.body,/Requester workspace|Your requester workspace|requester dashboard/i);
   assert.equal((await page('/request',owner.cookies())).status,200,'authenticated requester can open the request form');
   const donorPage=await page('/dashboard',owner.cookies());assert.equal(donorPage.status,307);assert.equal(new URL(donorPage.location,base).pathname,'/requester');
   await registerRequester(other,otherEmail);
  });

  await t.test('requests belong to the account and reappear on a fresh browser login',async()=>{
   success(await owner.call('requests',request),'create account-owned request');
   const data=success(await owner.call('requester'),'owner request history');
   assert.equal(data.account.id,account.id);const saved=data.requests.find(r=>r.hospital===request.hospital);assert.ok(saved);requestId=saved.id;
   const stored=(await pool.query('SELECT account_id FROM bloodlink.requests WHERE id=$1',[requestId])).rows[0];assert.equal(stored.account_id,account.id);
   for(const field of ['owner_key','account_id','latitude','longitude','geo_location'])assert.ok(!(field in saved),'private DTO does not expose '+field);
   success(await fresh.call('auth/signin',{email:email.toUpperCase(),password}),'requester signs in on another browser');
   assert.equal(success(await fresh.call('requester'),'cross-browser request history').requests.find(r=>r.id===requestId).id,requestId);
   const foreign=success(await other.call('requester'),'other account history');assert.deepEqual(foreign.requests,[]);assert.deepEqual(foreign.connections,[]);
   assert.equal((await other.call('close',{id:requestId})).status,404);
  });

  await t.test('only the owning account sees accepted contact details and confirms actual donations',async()=>{
   success(await donor.call('auth/signup',{...fixtureLocation,name:'Fictional nearby donor',email:donorEmail,password:'Donor-test@123',phone:'72'+String(Date.now()).slice(-8),blood:'B+',city,locality:'Central',consent:true}),'register nearby donor');
   const donorId=success(await donor.call('donor/me'),'nearby donor profile').profile.id;
   notificationId=(await pool.query("INSERT INTO bloodlink.notifications(request_id,donor_id,status) VALUES($1,$2,'delivered') RETURNING id",[requestId,donorId])).rows[0].id;
   assert.deepEqual(success(await owner.call('requester'),'before donor consent').connections,[]);
   success(await donor.call('respond',{id:notificationId,response:'yes'}),'donor accepts request');
   const accepted=success(await fresh.call('requester'),'accepted donor contact');
   assert.equal(accepted.connections.find(c=>c.id===notificationId).name,'Fictional nearby donor');
   const progress=accepted.requests.find(r=>r.id===requestId);assert.equal(progress.units_completed,0);assert.equal(progress.accepted_donors,1);assert.equal(progress.matched_donors,1);assert.equal(progress.notified_donors,1);
   assert.equal((await other.call('donation',{id:notificationId,completed:true})).status,404);
   assert.equal((await donor.call('donation',{id:notificationId,completed:true})).status,404,'a donor cannot confirm their own receipt');
   success(await fresh.call('donation',{id:notificationId,completed:true}),'owner confirms from second browser');
   const confirmed=success(await owner.call('requester'),'updated owner progress').requests.find(r=>r.id===requestId);assert.equal(confirmed.units_completed,1);assert.equal(confirmed.units_remaining,1);
   assert.deepEqual(success(await other.call('requester'),'foreign contacts remain private').connections,[]);
  });

  await t.test('legacy browser records are claimed once and account-owned records cannot be stolen through that browser',async()=>{
   const legacyBrowser=client();success(await legacyBrowser.call('auth/me'),'establish legacy browser cookie');
   const token=legacyBrowser.cookies().match(/(?:^|; )bloodlink_session=([a-f0-9]{64})(?:;|$)/)?.[1];assert.ok(token);
   const key=createHash('sha256').update(token).digest('hex'),hospital='Fictional legacy requester '+run;hospitals.push(hospital);
   legacyId=(await pool.query('INSERT INTO bloodlink.requests(owner_key,hospital,phone,blood,city,locality) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',[key,hospital,'0000000000','B+',city,'Central'])).rows[0].id;
   assert.equal((await legacyBrowser.call('requester')).status,401,'a browser cookie alone has no request access');
   assert.equal((await pool.query('SELECT account_id FROM bloodlink.requests WHERE id=$1',[legacyId])).rows[0].account_id,null);
   success(await legacyBrowser.call('auth/signin',{email,password}),'owner signs in on old browser');
   assert.ok(success(await legacyBrowser.call('requester'),'recover legacy request').requests.some(r=>r.id===legacyId));
   assert.equal((await pool.query('SELECT account_id FROM bloodlink.requests WHERE id=$1',[legacyId])).rows[0].account_id,account.id);
   success(await legacyBrowser.call('auth/signout',{}),'sign out old browser');
   success(await legacyBrowser.call('auth/signin',{email:otherEmail,password}),'another account uses the same browser');
   assert.ok(!success(await legacyBrowser.call('requester'),'same-browser isolation').requests.some(r=>r.id===legacyId));
   assert.equal((await legacyBrowser.call('close',{id:legacyId})).status,404);
   assert.equal((await pool.query('SELECT account_id FROM bloodlink.requests WHERE id=$1',[legacyId])).rows[0].account_id,account.id,'already-claimed ownership is immutable across sign-ins');
  });

  await t.test('signout revokes requester access while another account session continues normally',async()=>{
   const replay=client(fresh.cookies());success(await fresh.call('auth/signout',{}),'sign out requester');
   for(const browser of [fresh,replay]){
    assert.equal((await browser.call('requester')).status,401);
    assert.equal((await browser.call('close',{id:requestId})).status,401);
    assert.equal((await browser.call('donation',{id:notificationId,completed:true})).status,401);
    assert.equal((await page('/requester',browser.cookies())).status,307);
   }
   assert.ok(success(await owner.call('requester'),'original account session stays active').requests.some(r=>r.id===requestId));
   success(await owner.call('close',{id:requestId}),'close owned request');
  });
 }finally{try{await cleanup(pool,{emails:[email,otherEmail,donorEmail],hospitals,city});}finally{await disconnect();}}
});
