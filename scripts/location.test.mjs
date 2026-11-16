import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DONOR_RADIUS_KM,locationError,coordinateValues} from '../lib/location.mjs';
import {validateDonor,validateProfile,validateRequest} from '../lib/validation.mjs';

test('locations accept finite coordinate pairs, including zero and boundary values',()=>{
 assert.equal(DONOR_RADIUS_KM,10);
 for(const point of [
  {latitude:0,longitude:0},{latitude:-90,longitude:-180},{latitude:90,longitude:180},
  {latitude:-60.1234,longitude:-140.4567},{latitude:'18.5204',longitude:'73.8567'},
  {latitude:' 0 ',longitude:'-0'},{latitude:'1e-7',longitude:'-1e-7'},
 ]){
  assert.equal(locationError(point,{required:true}),'');
  const parsed=coordinateValues(point);
  assert.equal(parsed.latitude,Number(point.latitude));assert.equal(parsed.longitude,Number(point.longitude));
 }
});

test('optional location can be omitted or cleared, while a request needs a location',()=>{
 for(const point of [undefined,null,{}, {latitude:null,longitude:null},{latitude:'',longitude:''}]){
  assert.equal(locationError(point),'');
  assert.deepEqual(coordinateValues(point),{latitude:null,longitude:null});
  assert.ok(locationError(point,{required:true}));
 }
});

test('invalid, partial and non-finite coordinates are rejected before persistence',()=>{
 for(const point of [
  {latitude:0},{longitude:0},{latitude:0,longitude:null},{latitude:null,longitude:0},
  {latitude:91,longitude:0},{latitude:-91,longitude:0},{latitude:0,longitude:181},{latitude:0,longitude:-181},
  {latitude:NaN,longitude:0},{latitude:Infinity,longitude:0},{latitude:0,longitude:-Infinity},
  {latitude:true,longitude:0},{latitude:0,longitude:false},{latitude:[],longitude:[]},
  {latitude:{},longitude:{}},{latitude:'0x10',longitude:'0'},{latitude:'north',longitude:'east'},
  {latitude:'1e999',longitude:0},{latitude:'18,5',longitude:'73,8'},
 ]){
  assert.ok(locationError(point),JSON.stringify(point));
  assert.throws(()=>coordinateValues(point),TypeError);
 }
});

test('shared form validation keeps donor location optional and request location required',()=>{
 const profile={name:'Fictional location donor',email:'location@example.test',phone:'0000000000',blood:'B+',city:'Fixture City',locality:'Central',available:true};
 const signup={...profile,password:'Location@123',consent:true};
 assert.deepEqual(validateDonor(signup),{});
 assert.deepEqual(validateProfile({...profile,latitude:null,longitude:null}),{});
 assert.ok(validateDonor({...signup,latitude:18}).location);
 assert.ok(validateProfile({...profile,latitude:18,longitude:200}).location);
 const request={hospital:'Fictional location hospital',phone:'0000000000',blood:'B+',city:'Fixture City',locality:'Central',requester_type:'individual',units_required:2};
 assert.ok(validateRequest(request).location);
 assert.deepEqual(validateRequest({...request,latitude:-60,longitude:-140}),{});
});
