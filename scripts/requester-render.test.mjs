import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

// Exercise the shipped JSX with Next's compiler; no browser, DB or provider.
const component=new URL('../components/RequesterDashboard.jsx',import.meta.url);
const require=createRequire(component),{transform}=require('next/dist/build/swc');
async function compileComponent(url){
 const {code}=await transform(await readFile(url,'utf8'),{
  filename:url.pathname,jsc:{parser:{syntax:'ecmascript',jsx:true},transform:{react:{runtime:'automatic'}}},module:{type:'commonjs'},
 });
 const dependencies=new Map(),localRequire=createRequire(url);
 for(const [,id] of code.matchAll(/\brequire\(["'](\.[^"']+)["']\)/g)){
  if(id.endsWith('.jsx'))dependencies.set(id,await compileComponent(new URL(id,url)));
  else if(id.endsWith('.mjs'))dependencies.set(id,await import(new URL(id,url)));
 }
 const loaded={exports:{}};
 new Function('module','exports','require',code)(loaded,loaded.exports,id=>dependencies.has(id)?dependencies.get(id):localRequire(id));
 return loaded.exports;
}
const {default:Dashboard,RequesterOverview,RequesterRequestCard,requestState}=await compileComponent(component);
const PublicForms=(await compileComponent(new URL('../components/PublicForms.jsx',import.meta.url))).default;
const render=(Component,props={})=>renderToStaticMarkup(React.createElement(Component,props));
const request={id:'request-one',hospital:'Fictional Community Hospital',blood:'B+',requester_type:'hospital',units_required:50,units_completed:30,units_remaining:20,status:'open',city:'Pune',locality:'Kothrud',has_location:true,created_at:'2026-11-16T10:00:00.000Z',matched_donors:40,notified_donors:38,accepted_donors:32};
const willing={id:'connection-one',request_id:request.id,name:'Fictional Willing Donor',phone:'0000000001',blood:'B+',donated_at:null};
const confirmed={id:'connection-two',request_id:request.id,name:'Fictional Confirmed Donor',phone:'0000000002',blood:'B+',donated_at:'2026-11-16T11:00:00.000Z'};

test('requester views distinguish active, target reached and manually closed requests',()=>{
 assert.equal(requestState(request),'active');
 assert.equal(requestState({...request,units_remaining:0}),'fulfilled');
 assert.equal(requestState({...request,status:'closed',units_remaining:0}),'closed','manual closure remains closed even after target completion');
 const requests=[request,{...request,id:'request-two',hospital:'Fictional Complete Hospital',units_completed:50,units_remaining:0},{...request,id:'request-three',hospital:'Fictional Closed Hospital',status:'closed'}];
 for(const [filter,present,absent] of [['active','Fictional Community Hospital','Fictional Complete Hospital'],['fulfilled','Fictional Complete Hospital','Fictional Closed Hospital'],['closed','Fictional Closed Hospital','Fictional Community Hospital']]){
  const html=render(RequesterOverview,{requests,filter});assert.match(html,new RegExp(present));assert.doesNotMatch(html,new RegExp(absent));
 }
});

test('requester cards expose 30 confirmed of 50 with 20 remaining and delivery status',()=>{
 const html=render(RequesterRequestCard,{request});
 assert.match(html,/30 of 50 donations confirmed/);assert.match(html,/20 donations still needed/);
 assert.match(html,/role="progressbar"/);assert.match(html,/aria-valuemax="50"/);assert.match(html,/aria-valuenow="30"/);
 assert.match(html,/Matched donors<\/dt><dd>40/);assert.match(html,/In-app alerts delivered<\/dt><dd>38/);assert.match(html,/Accepted offers<\/dt><dd>32/);
 assert.match(html,/For this request, 1 confirmed donation counts as 1 unit/);
});

test('accepted donor offers remain separate from completed donation receipts',()=>{
 const html=render(RequesterRequestCard,{request:{...request,units_completed:0,units_remaining:50},connections:[willing]});
 assert.match(html,/0 of 50 donations confirmed/);assert.match(html,/50 donations still needed/);
 assert.match(html,/An accepted offer does not fill a unit/);assert.match(html,/Willing to help/);
 assert.match(html,/href="tel:0000000001"/);assert.match(html,/aria-label="Confirm donation received from Fictional Willing Donor"/);
 assert.doesNotMatch(html,/Undo confirmation|Receipt confirmed/);
});

test('each donor connection offers confirmation or undo while preserving known receipts',()=>{
 const html=render(RequesterRequestCard,{request,connections:[willing,confirmed]});
 assert.equal((html.match(/>Confirm donation received<\/button>/g)||[]).length,1);
 assert.equal((html.match(/>Undo confirmation<\/button>/g)||[]).length,1);
 assert.match(html,/aria-label="Undo donation confirmation for Fictional Confirmed Donor"/);
 assert.match(html,/Counts as 1 unit/);
 const busy=render(RequesterRequestCard,{request,connections:[willing,confirmed],busy:true});
 assert.match(busy,/disabled=""[^>]*aria-label="Confirm donation received from Fictional Willing Donor"/);
 assert.match(busy,/disabled=""[^>]*aria-label="Undo donation confirmation for Fictional Confirmed Donor"/);
});

test('fulfilled and closed requests stop new confirmations but permit receipt corrections',()=>{
 for(const changes of [{units_completed:50,units_remaining:0},{status:'closed'}]){
  const html=render(RequesterRequestCard,{request:{...request,...changes},connections:[willing,confirmed]});
  assert.doesNotMatch(html,/>Confirm donation received<\/button>/);assert.match(html,/>Undo confirmation<\/button>/);
 }
 const closed=render(RequesterRequestCard,{request:{...request,status:'closed'}});assert.doesNotMatch(closed,/>Close request<\/button>/);
});

test('unknown legacy goals do not invent progress or enable donation confirmations',()=>{
 const html=render(RequesterRequestCard,{request:{...request,units_required:null,units_remaining:null,units_completed:0,has_location:false},connections:[willing]});
 assert.match(html,/Target not specified|Donation target not specified/);assert.match(html,/older request has no search location/);
 assert.doesNotMatch(html,/role="progressbar"|>Confirm donation received<\/button>|Target reached/);
});

test('empty requester dashboards offer one clear request action and preserve empty filter states',()=>{
 const empty=render(RequesterOverview);assert.match(empty,/Your first connection starts here/);assert.match(empty,/href="\/request"/);assert.doesNotMatch(empty,/Fictional Community Hospital/);
 const filtered=render(RequesterOverview,{requests:[{...request,status:'closed'}],filter:'active'});assert.match(filtered,/No requests in this view/);assert.doesNotMatch(filtered,/Your first connection starts here/);
});

test('private requester workspace renders its own navigation without landing-page content',()=>{
 const html=render(Dashboard);assert.match(html,/Requester workspace/);assert.match(html,/New blood request/);assert.match(html,/Your requester workspace/);
 assert.doesNotMatch(html,/Our mission|A small act\.|Built around people\.|Connecting willingness with need\./);
});

test('requester signup asks only account details and retains shared password guidance',()=>{
 const html=render(PublicForms,{kind:'requester',accountRole:'requester',ready:true,busy:false,onSubmit:()=>{},onNavigate:()=>{}});
 const fields=[...html.matchAll(/<(?:input|select)[^>]*\bname="([^"]+)"/g)].map(match=>match[1]);
 assert.deepEqual(fields,['name','email','password','confirmPassword']);
 assert.match(html,/Create your requester account/);assert.match(html,/at least 6 characters and one special character/);
 assert.doesNotMatch(html,/name="(?:phone|blood|city|locality|consent|latitude|longitude)"/);
 assert.match(html,/aria-pressed="true"[^>]*>I need blood<\/button>/);
});

test('sign-in workspace choice explains requester and donor tasks while sharing credentials',()=>{
 const props={kind:'signin',ready:true,busy:false,onSubmit:()=>{},onNavigate:()=>{}};
 const requester=render(PublicForms,{...props,accountRole:'requester'}),donor=render(PublicForms,{...props,accountRole:'donor'});
 assert.match(requester,/PRIVATE REQUESTER SIGN IN/);assert.match(requester,/track your blood requests/);assert.doesNotMatch(requester,/manage your availability/);
 assert.match(donor,/PRIVATE DONOR SIGN IN/);assert.match(donor,/manage your availability/);
 for(const html of [requester,donor])assert.match(html,/Use the same email and password to sign in/);
 assert.match(donor,/aria-pressed="true"[^>]*>I’m a donor<\/button>/);
});
