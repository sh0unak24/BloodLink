import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

// Compile the real component with the compiler already used by Next.js.
// These checks exercise rendered states without a database or email provider.
const component=new URL('../components/DonorDashboard.jsx',import.meta.url);
const require=createRequire(component);
const {transform}=require('next/dist/build/swc');
async function compileComponent(url){
 const {code}=await transform(await readFile(url,'utf8'),{
  filename:url.pathname,
  jsc:{parser:{syntax:'ecmascript',jsx:true},transform:{react:{runtime:'automatic'}}},
  module:{type:'commonjs'},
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
const Dashboard=(await compileComponent(component)).default;

function render(status,response,details={requester_type:'individual',units_required:2}){
 const data={account:{name:'Fictional rendering donor',email:'rendering@example.test'},donors:[],notifications:[{
  id:'render-fixture',blood:'B+',hospital:'Fictional rendering hospital',city:'Fixture City',locality:'Central',
  request_status:status,response,coordinator_phone:response==='yes'?'0000000000':null,...details,
 }]};
 return renderToStaticMarkup(React.createElement(Dashboard,{section:'requests',data,busy:false,action:async()=>({ok:true}),setNotice:()=>{}}));
}
for(const response of [null,'yes','no'])test('closed request displays closure with '+(response||'no response'),()=>{
 const html=render('closed',response);
 assert.match(html,/Request closed/);
 assert.match(html,/No further donor responses are needed/);
 assert.doesNotMatch(html,/Yes, share my contact|Arrange screening with the blood centre/);
 if(response==='yes'){
  assert.match(html,/You previously accepted this connection/);
  assert.match(html,/href="tel:0000000000"/);
 }else assert.doesNotMatch(html,/href="tel:/);
});
test('an open unanswered request retains response buttons without contact disclosure',()=>{
 const html=render('open',null);
 assert.match(html,/Awaiting your response/);assert.match(html,/Yes, share my contact/);
 assert.doesNotMatch(html,/href="tel:/);
});
test('an open accepted request retains its authorized coordinator contact',()=>{
 const html=render('open','yes');
 assert.match(html,/You accepted this connection/);assert.match(html,/href="tel:0000000000"/);
 assert.doesNotMatch(html,/Yes, share my contact|Request closed/);
});


for(const [requester_type,label,units_required] of [['individual','Individual',2],['hospital','Hospital',4],['blood_bank','Blood bank',7]])test('donor alerts show '+label+' and requested units',()=>{
 const text=render('open',null,{requester_type,units_required}).replace(/<[^>]*>/g,'');
 assert.ok(text.includes(label),'the donor should see who is requesting');
 assert.match(text,new RegExp('\\b'+units_required+'\\s*units\\b'),'the donor should see the requested quantity');
});
test('one requested unit uses a singular label',()=>{
 const text=render('open',null,{requester_type:'individual',units_required:1}).replace(/<[^>]*>/g,'');
 assert.match(text,/\b1\s*unit\b/);assert.doesNotMatch(text,/\b1\s*units\b/);
});
test('older alerts do not invent an individual requester or one-unit requirement',()=>{
 const text=render('open',null,{requester_type:null,units_required:null}).replace(/<[^>]*>/g,'');
 assert.ok(!text.includes('Individual'));assert.doesNotMatch(text,/\b1\s*unit\b/);
});

test('donor alerts show confirmed progress separately from accepted willingness',()=>{
 const html=render('open',null,{requester_type:'hospital',units_required:50,units_completed:30,units_remaining:20});
 assert.match(html,/30 of 50 donations confirmed/);assert.match(html,/20 donations still needed/);
 assert.match(html,/role="progressbar"/);assert.match(html,/aria-valuemax="50"/);assert.match(html,/aria-valuenow="30"/);
 assert.match(html,/For this request, 1 confirmed donation counts as 1 unit/);
 assert.match(html,/Yes, share my contact/);
 assert.doesNotMatch(html,/Fictional completed donor/);
 const accepted=render('open','yes',{requester_type:'hospital',units_required:50,units_completed:0,units_remaining:50,donated_at:null});
 assert.match(accepted,/0 of 50 donations confirmed/);assert.doesNotMatch(accepted,/Your donation was confirmed by the requester/);
});

test('fulfilled donor alerts stop offering responses and do not count as pending',()=>{
 const html=render('open',null,{requester_type:'hospital',units_required:50,units_completed:50,units_remaining:0});
 assert.match(html,/Target reached/);assert.match(html,/Donation target reached/);
 assert.doesNotMatch(html,/Yes, share my contact|>Unavailable</);
 assert.match(html,/Pending <span>0<\/span>/);
});

test('a donor sees their own requester-confirmed completion',()=>{
 const html=render('open','yes',{requester_type:'hospital',units_required:50,units_completed:30,units_remaining:20,donated_at:'2026-11-14T10:00:00.000Z'});
 assert.match(html,/Your donation was confirmed by the requester/);
 assert.match(html,/href="tel:0000000000"/);
});

test('historical alerts outside the radius do not invent live progress',()=>{
 const html=render('open','yes',{requester_type:'hospital',units_required:50,units_completed:null,units_remaining:null});
 assert.match(html,/Live progress is available for matching requests within 10 km/);
 assert.doesNotMatch(html,/role="progressbar"|0 of 50 donations confirmed|50 donations still needed/);
});
