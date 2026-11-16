import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sameOrigin} from '../lib/session.mjs';
function check(origin,{url='http://localhost:3000/api/donors',host='127.0.0.1:3000',extra={}}={}){
 const headers=new Headers({...extra,...(host?{host}:{}),...(origin===undefined?{}:{origin})});
 return sameOrigin(new Request(url,{headers}));
}
test('accept browser host when Next normalizes request URL to localhost',()=>{
 assert.equal(check('http://127.0.0.1:3000'),true);
 assert.equal(check('http://localhost:3000',{host:'localhost:3000'}),true);
 assert.equal(check('https://bloodlink.example',{url:'https://internal.example/api/donors',host:'bloodlink.example'}),true);
 assert.equal(check('http://localhost:3000',{host:null}),true);
});
test('reject foreign origins, aliases, ports, protocols and malformed values',()=>{
 for(const origin of ['https://other.example','http://localhost:3000','http://127.0.0.1:3001','https://127.0.0.1:3000','null','invalid','http://127.0.0.1:3000/','http://127.0.0.1:3000/path','http://127.0.0.1:3000@evil.example'])assert.equal(check(origin),false,origin);
});
test('forwarded headers cannot authorize a cross-origin request',()=>{
 assert.equal(check('https://evil.example',{extra:{'x-forwarded-host':'evil.example','x-forwarded-proto':'https'}}),false);
});
test('preserve scripted API clients without an Origin header',()=>assert.equal(check(undefined),true));
