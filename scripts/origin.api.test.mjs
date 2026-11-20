import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import http from 'node:http';
import {db,disconnect} from '../lib/db.mjs';
import {base,client,success,cleanup} from './test-client.mjs';
test('/health supports public ALB checks without creating a session',async()=>{
 const response=await fetch(base+'/health');
 assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
 assert.deepEqual(await response.json(),{status:'ok',service:'bloodlink'});assert.deepEqual(response.headers.getSetCookie(),[]);
 const head=await fetch(base+'/health',{method:'HEAD'});assert.equal(head.status,200);assert.equal(await head.text(),'');
});
test('/healthy is public, uncached and supports load-balancer GET and HEAD checks',async()=>{
 const response=await fetch(base+'/healthy');
 assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
 assert.deepEqual(await response.json(),{status:'ok'});assert.deepEqual(response.headers.getSetCookie(),[]);
 const head=await fetch(base+'/healthy',{method:'HEAD'});assert.equal(head.status,200);assert.equal(await head.text(),'');
});
test('the production server accepts ALB HTTPS headers while rejecting foreign origins and oversized JSON',async()=>{
 async function send(body,extra={}){
  return new Promise((resolve,reject)=>{
   const request=http.request(new URL('/api/auth/signin',base),{method:'POST',headers:{host:'bloodlink.example',origin:'https://bloodlink.example','x-forwarded-proto':'https','content-type':'application/json',...extra}},response=>{
    let text='';response.setEncoding('utf8');response.on('data',chunk=>text+=chunk);response.on('end',()=>{try{resolve({status:response.statusCode,data:JSON.parse(text)});}catch(error){reject(error);}});response.on('error',reject);
   });
   request.setTimeout(5000,()=>request.destroy(Error('Production header check timed out.')));request.on('error',reject);
   // Writes without Content-Length exercise the streamed request-body path.
   request.write(body);request.end();
  });
 }
 const same=await send('{');assert.equal(same.status,400);assert.equal(same.data.error,'Invalid request body','a valid HTTPS origin reaches body validation');
 const foreign=await send('{',{origin:'https://unrelated.example','x-forwarded-host':'unrelated.example'});assert.equal(foreign.status,403);
 const oversized=await send(' '.repeat(16*1024+1));assert.equal(oversized.status,413);assert.equal(oversized.data.error,'Request body is too large.');
});
test('browser origin can sign up; foreign origin cannot authenticate',async()=>{
 const run=randomUUID(),city='Origin-test-'+run,email=`origin-${run}@example.test`;
 const fixture={name:'Fictional origin regression donor',email,password:'Fictional origin passphrase 42!',phone:'93'+String(Date.now()).slice(-8),blood:'O-',city,locality:'Fixture',consent:true};
 const browser=client();
 try{
  assert.equal((await browser.call('auth/signup',fixture,{origin:'https://unrelated.example'})).status,403);
  success(await browser.call('auth/signup',fixture),'same origin signup');
  assert.equal((await browser.call('auth/signout',{}, {origin:'https://unrelated.example'})).status,403,'foreign origin cannot log donor out');
  assert.equal((await browser.call('donor/me')).status,200,'rejected signout must preserve session');
  success(await browser.call('auth/signout',{}),'same origin signout');
 }finally{
  try{await cleanup(await db(),{emails:[email],hospitals:[],city});}finally{await disconnect();}
 }
});
