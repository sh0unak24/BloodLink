import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readJsonRequest,MAX_JSON_BODY_BYTES} from '../lib/request-body.mjs';

const encoder=new TextEncoder();
const request=(body,headers={})=>new Request('http://127.0.0.1/api/auth/signin',{method:'POST',body,headers,duplex:'half'});
function invalid(status,message){return error=>{assert.equal(error.status,status);assert.equal(error.message,message);return true;};}
function chunks(parts,{cancel=()=>{}}={}){
 let position=0;
 return new ReadableStream({pull(controller){if(position===parts.length)controller.close();else controller.enqueue(parts[position++]);},cancel});
}

test('bounded JSON reads valid requests and releases the stream lock',async()=>{
 const input=request(JSON.stringify({name:'Aarav',consent:true,location:{latitude:0,longitude:0}}));
 assert.deepEqual(await readJsonRequest(input),{name:'Aarav',consent:true,location:{latitude:0,longitude:0}});
 assert.equal(input.bodyUsed,true);assert.equal(input.body.locked,false);
});

test('the exact 16 KiB boundary is accepted while one extra byte returns 413',async()=>{
 const overhead=JSON.stringify({value:''}).length;
 const body=JSON.stringify({value:'a'.repeat(MAX_JSON_BODY_BYTES-overhead)});
 assert.equal(encoder.encode(body).byteLength,MAX_JSON_BODY_BYTES);
 assert.equal((await readJsonRequest(request(body))).value.length,MAX_JSON_BODY_BYTES-overhead);
 await assert.rejects(readJsonRequest(request(body+' ')),invalid(413,'Request body is too large.'));
});

test('UTF-8 bytes determine the limit rather than the number of characters',async()=>{
 const overhead=encoder.encode(JSON.stringify({value:''})).byteLength;
 const value='é'.repeat((MAX_JSON_BODY_BYTES-overhead)/2),body=JSON.stringify({value});
 assert.ok(body.length<MAX_JSON_BODY_BYTES);assert.equal(encoder.encode(body).byteLength,MAX_JSON_BODY_BYTES);
 assert.equal((await readJsonRequest(request(body))).value,value);
 const tooLarge=JSON.stringify({value:value+'é'});assert.ok(tooLarge.length<MAX_JSON_BODY_BYTES);
 await assert.rejects(readJsonRequest(request(tooLarge)),invalid(413,'Request body is too large.'));
});

test('chunked JSON and a split UTF-8 character are read correctly without a content length',async()=>{
 const bytes=encoder.encode(JSON.stringify({value:'éclair'}));
 const input=request(chunks([bytes.slice(0,11),bytes.slice(11,13),bytes.slice(13)]));
 assert.equal(input.headers.has('content-length'),false);
 assert.deepEqual(await readJsonRequest(input),{value:'éclair'});assert.equal(input.body.locked,false);
});

test('overflow across chunks cancels unread data and cannot bypass the limit with a smaller declared length',async()=>{
 let cancelled=0;
 const input=request(chunks([new Uint8Array(MAX_JSON_BODY_BYTES),new Uint8Array(1),encoder.encode('unread trailing bytes')],{cancel(){cancelled++;}}),{'content-length':'1'});
 await assert.rejects(readJsonRequest(input),invalid(413,'Request body is too large.'));
 assert.equal(cancelled,1);assert.equal(input.body.locked,false);
});

test('a stalled or rejected stream cancellation does not prevent the 413 response',async()=>{
 for(const cancel of [()=>new Promise(()=>{}),()=>Promise.reject(Error('cancellation failed'))]){
  const input=request(chunks([new Uint8Array(MAX_JSON_BODY_BYTES+1)],{cancel}));
  let timer;
  try{await assert.rejects(Promise.race([readJsonRequest(input),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('response stalled')),1000);})]),invalid(413,'Request body is too large.'));}
  finally{clearTimeout(timer);}
  assert.equal(input.body.locked,false);
 }
});

test('empty, malformed and unreadable JSON keep the existing 400 response message',async()=>{
 for(const body of ['', ' ', '{broken', '{"value":', 'undefined'])await assert.rejects(readJsonRequest(request(body)),invalid(400,'Invalid request body'));
 await assert.rejects(readJsonRequest(request(new ReadableStream({start(controller){controller.error(Error('read failed'));}}))),invalid(400,'Invalid request body'));
 const input=request('{}'),reader=input.body.getReader();
 try{await assert.rejects(readJsonRequest(input),invalid(400,'Invalid request body'));}finally{reader.releaseLock();}
});
