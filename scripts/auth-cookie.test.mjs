import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createAuthSession,revokeAuthSession} from '../lib/auth.mjs';
import {session} from '../lib/session.mjs';

async function withEnvironment(values,run){
 const saved={NODE_ENV:process.env.NODE_ENV,COOKIE_SECURE:process.env.COOKIE_SECURE};
 try{
  for(const key of Object.keys(saved)){if(values[key]===undefined)delete process.env[key];else process.env[key]=values[key];}
  await run();
 }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
}

for(const [label,env,secure] of [
 ['production defaults to HTTPS',{NODE_ENV:'production'},true],
 ['production preserves the explicit local CI HTTP opt-out',{NODE_ENV:'production',COOKIE_SECURE:'false'},false],
 ['development supports local HTTP',{NODE_ENV:'development'},false],
 ['explicit HTTPS applies consistently to both cookies',{NODE_ENV:'development',COOKIE_SECURE:'true'},true],
])test(label,()=>withEnvironment(env,async()=>{
 const calls=[],pool={query:async(...args)=>{calls.push(args);return {rows:[]};}};
 const browser=session(new Request('http://127.0.0.1:3000/api/auth/me'));
 const auth=await createAuthSession(pool,'account-one');
 for(const cookie of [browser.cookie,auth]){
  assert.equal(/; Secure(?:;|$)/.test(cookie),secure);
  assert.match(cookie,/; HttpOnly; SameSite=Strict; Path=\//);
 }
 const token=auth.match(/^bloodlink_auth=([a-f0-9]{64});/)[1];
 assert.equal(calls[0][1][0],createHash('sha256').update(token).digest('hex'),'only a token hash is persisted');
 assert.equal(calls[0][1][1],'account-one');
 const cleared=await revokeAuthSession(new Request('http://127.0.0.1:3000/api/auth/signout',{headers:{cookie:`bloodlink_auth=${token}`}}),pool);
 assert.equal(/; Secure(?:;|$)/.test(cleared),secure);
 assert.match(cleared,/^bloodlink_auth=;.*Max-Age=0/);
 assert.match(calls[1][0],/DELETE FROM bloodlink.auth_sessions/);
 assert.equal(calls[1][1][0],calls[0][1][0]);
}));
