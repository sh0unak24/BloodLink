import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {db,disconnect} from '../lib/db.mjs';
import {client,success,cleanup} from './test-client.mjs';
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
