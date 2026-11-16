import {test} from 'node:test';
import assert from 'node:assert/strict';
import {requestBrowserLocation,LocationCaptureError} from '../lib/browser-location.mjs';

test('a one-time browser location request returns coordinates with bounded capture options',async()=>{
 let calls=0;
 const geolocation={getCurrentPosition(success,_failure,options){calls++;assert.deepEqual(options,{enableHighAccuracy:true,timeout:15000,maximumAge:60000});success({coords:{latitude:0,longitude:-140}});}};
 assert.equal(calls,0);
 assert.deepEqual(await requestBrowserLocation({geolocation,secureContext:true}),{latitude:0,longitude:-140});
 assert.equal(calls,1);
});
test('denied, unavailable and timed-out location requests give useful errors',async()=>{
 for(const [code,expected] of [[1,'denied'],[2,'unavailable'],[3,'timeout']]){
  const geolocation={getCurrentPosition(_success,failure){failure({code,message:'Device details must not be exposed'});}};
  await assert.rejects(()=>requestBrowserLocation({geolocation,secureContext:true}),error=>error instanceof LocationCaptureError&&error.code===expected&&!error.message.includes('Device details'));
 }
});
test('unsupported or insecure location requests never invoke device capture',async()=>{
 await assert.rejects(()=>requestBrowserLocation({geolocation:null,secureContext:true}),error=>error.code==='unsupported');
 const geolocation={getCurrentPosition(){throw Error('must not run')}};
 await assert.rejects(()=>requestBrowserLocation({geolocation,secureContext:false}),error=>error.code==='insecure');
});
test('invalid browser coordinates and synchronous device failures are rejected',async()=>{
 for(const coords of [{latitude:NaN,longitude:0},{latitude:91,longitude:0},{}])await assert.rejects(()=>requestBrowserLocation({secureContext:true,geolocation:{getCurrentPosition(success){success({coords});}}}),error=>error.code==='invalid');
 await assert.rejects(()=>requestBrowserLocation({secureContext:true,geolocation:{getCurrentPosition(){throw Error('Device secret')}}}),error=>error.code==='unavailable'&&!error.message.includes('Device secret'));
});
