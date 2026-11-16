import {locationError} from './location.mjs';

export class LocationCaptureError extends Error{
 constructor(code,message){super(message);this.name='LocationCaptureError';this.code=code;}
}

// Called only after the visitor presses the location button. No live tracking.
export function requestBrowserLocation({geolocation=globalThis.navigator?.geolocation,secureContext=globalThis.isSecureContext!==false}={}){
 if(!secureContext)return Promise.reject(new LocationCaptureError('insecure','Open the secure version of BloodLink to share your location.'));
 if(!geolocation?.getCurrentPosition)return Promise.reject(new LocationCaptureError('unsupported','Your browser cannot share a location. Try another browser or device.'));
 return new Promise((resolve,reject)=>{
  try{
   geolocation.getCurrentPosition(position=>{
    const point={latitude:position?.coords?.latitude,longitude:position?.coords?.longitude};
    if(locationError(point,{required:true})){reject(new LocationCaptureError('invalid','We could not get a valid location. Please try again.'));return;}
    resolve(point);
   },error=>{
    const reason=error?.code;
    reject(new LocationCaptureError(reason===1?'denied':reason===3?'timeout':'unavailable',reason===1?'Location access is blocked. Allow it in your browser settings, then try again.':reason===3?'Finding your location took too long. Please try again.':'Your location is unavailable. Check your device location settings and try again.'));
   },{enableHighAccuracy:true,timeout:15000,maximumAge:60000});
  }catch{reject(new LocationCaptureError('unavailable','Your location is unavailable. Please try again.'));}
 });
}
