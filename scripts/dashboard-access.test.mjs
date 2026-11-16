import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {db,disconnect} from '../lib/db.mjs';
import {base,client,success,cleanup} from './test-client.mjs';

const dashboardPaths=['/dashboard','/dashboard/requests','/dashboard/settings'];
async function page(path,cookie=''){
 const response=await fetch(base+path,{redirect:'manual',headers:cookie?{cookie}:{}});
 return {status:response.status,location:response.headers.get('location'),body:await response.text()};
}
function assertSignInRedirect(result,path,privateName=''){
 assert.equal(result.status,307,`${path} must redirect unauthenticated visitors`);
 const location=new URL(result.location,base);
 assert.equal(location.pathname,'/signin',`${path} redirects to the canonical public sign-in page`);
 assert.doesNotMatch(result.body,/Your donor workspace|Donor workspace|Donor settings|Your donor profile/i,'redirect response must not render private dashboard headings');
 if(privateName)assert.ok(!result.body.includes(privateName),'redirect response must not reveal the member profile');
}
function assertPrivateChrome(result,path){
 assert.equal(result.status,200,`${path} must open for a signed-in donor`);
 assert.match(result.body,/Your donor workspace|Donor workspace/i,`${path} uses the independent private workspace`);
 assert.doesNotMatch(result.body,/Our mission|A small act\.|Built around people\.|Connecting willingness with need\./,`${path} must not include landing-page navigation, hero or marketing footer`);
}

test('private dashboard routes have independent chrome and require a live donor session',async()=>{
 const run=randomUUID(),city='Dashboard-test-'+run,email=`dashboard-${run}@example.test`;
 const name='Fictional dashboard donor '+run,password='Fictional dashboard passphrase 42!';
 const donor=client();
 try{
  for(const path of ['/','/signin','/signup','/?view=signin']){
   const publicPage=await page(path);
   assert.equal(publicPage.status,200,`${path} stays public`);
   assert.doesNotMatch(publicPage.body,/Your donor workspace|Donor workspace/i,'public pages do not expose private workspace chrome');
  }
  for(const path of dashboardPaths)assertSignInRedirect(await page(path),path);
  const anonymous=client();
  assert.equal((await anonymous.call('dashboard')).status,401,'private dashboard API is protected independently of page routing');
  const publicResult=await anonymous.call('public');
  const publicData=success(publicResult,'anonymous public counts');
  assert.deepEqual(Object.keys(publicData),['counts']);
  assert.equal(publicResult.setCookies.length,0,'public API must not issue session cookies');
  success(await donor.call('auth/signup',{name,email,password,phone:'98'+String(Date.now()).slice(-8),blood:'AB+',city,locality:'Fixture',consent:true}),'dashboard test signup');
  for(const path of dashboardPaths)assertPrivateChrome(await page(path,donor.cookies()),path);
  const signedInPublic=await donor.call('public');
  assert.deepEqual(Object.keys(success(signedInPublic,'signed-in public counts')),['counts'],'public response never includes a donor profile, even for signed-in donors');
  assert.equal(signedInPublic.setCookies.length,0);
  const revokedCookies=donor.cookies();
  success(await donor.call('auth/signout',{}),'dashboard test signout');
  assert.equal((await donor.call('dashboard')).status,401,'logged-out dashboard API access is rejected');
  assert.equal((await client(revokedCookies).call('dashboard')).status,401,'replayed revoked token cannot access the private API');
  for(const path of dashboardPaths){
   assertSignInRedirect(await page(path,donor.cookies()),path,name);
   assertSignInRedirect(await page(path,revokedCookies),path,name);
  }
  const newBrowser=client();
  success(await newBrowser.call('auth/signin',{email,password}),'dashboard test signin from another browser');
  for(const path of dashboardPaths)assertPrivateChrome(await page(path,newBrowser.cookies()),path);
 }finally{
  try{await cleanup(await db(),{emails:[email],hospitals:[],city});}finally{await disconnect();}
 }
});
