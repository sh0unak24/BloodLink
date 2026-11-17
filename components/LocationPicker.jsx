'use client';

import {useEffect,useRef,useState} from 'react';
import {requestBrowserLocation} from '../lib/browser-location.mjs';
import {locationError} from '../lib/location.mjs';

export default function LocationPicker({value,onChange,error,required=false,allowClear=true,id='donor-location',description,onBusyChange,disabled=false}){
 const [pending,P]=useState(false),[failure,F]=useState(''),[manual,M]=useState(false);
 const sequence=useRef(0);
 useEffect(()=>()=>{++sequence.current;},[]);
 const hasLocation=Boolean(value&&!locationError(value,{required:true}));
 const hasInput=Boolean(String(value?.latitude??'').trim()||String(value?.longitude??'').trim());
 function changeCoordinate(name,coordinate){F('');onChange({latitude:value?.latitude??'',longitude:value?.longitude??'',[name]:coordinate});}
 async function capture(){
  const request=++sequence.current;P(true);F('');onBusyChange?.(true);
  try{const point=await requestBrowserLocation();if(request===sequence.current)onChange(point);}
  catch(e){if(request===sequence.current)F(e.message||'We could not get your location. Please try again.');}
  finally{if(request===sequence.current){P(false);onBusyChange?.(false);}}
 }
 const message=failure||(!hasLocation&&(hasInput||required)?error:null);
 return <div className="bl-location-picker" role="group" aria-labelledby={id+'-label'} aria-describedby={[id+'-help',message?id+'-error':null].filter(Boolean).join(' ')} aria-busy={pending}>
  <div className="bl-location-heading"><span id={id+'-label'}>{required?'Search location':'Location for nearby alerts'}</span>{!required&&<small>Optional</small>}</div>
  <p id={id+'-help'}>{description||(required?'Choose a location as the centre of the 10 km donor search.':'Add a saved location to receive requests within 10 km. You can update it later in Settings.')}</p>
  <div className="bl-location-actions">
   <button type="button" name={manual?undefined:'location'} className="bl-location-button" onClick={capture} disabled={pending||disabled} aria-invalid={!!message} aria-describedby={message?id+'-error':id+'-help'}>
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/><path d="M12 2v4m0 12v4M2 12h4m12 0h4"/></svg>
    {pending?'Finding your location…':hasLocation?'Update location':'Use my location'}
   </button>
   {allowClear&&hasInput&&<button type="button" className="bl-location-clear" disabled={pending||disabled} onClick={()=>{F('');onChange(null);}}>Remove</button>}
   <button type="button" className="bl-location-manual-toggle" onClick={()=>M(!manual)} disabled={pending||disabled} aria-expanded={manual} aria-controls={id+'-coordinates'}>{manual?'Hide coordinate fields':'Enter coordinates manually'}</button>
  </div>
  {manual&&<div className="bl-location-manual" id={id+'-coordinates'}>
   <p id={id+'-coordinate-help'}>Enter a latitude and longitude to choose a location without device access. Use decimal degrees, such as 18.5204 and 73.8567.</p>
   <div className="bl-location-coordinates">{[['latitude','Latitude','−90 to 90'],['longitude','Longitude','−180 to 180']].map(([name,label,range])=><label className="bl-location-coordinate" key={name} htmlFor={id+'-'+name}>{label}<input id={id+'-'+name} name={name==='latitude'?'location':undefined} type="text" inputMode="decimal" autoComplete="off" maxLength={24} value={value?.[name]??''} onChange={event=>changeCoordinate(name,event.target.value)} disabled={pending||disabled} aria-invalid={!!message} aria-describedby={[id+'-coordinate-help',id+'-'+name+'-range',message?id+'-error':null].filter(Boolean).join(' ')}/><small id={id+'-'+name+'-range'}>{range}</small></label>)}</div>
  </div>}
  <span className={'bl-location-status'+(hasLocation?' bl-location-status-saved':'')} role="status">{hasLocation?'✓ Location added. Exact coordinates stay private.':manual?'Enter both coordinates. Your location is saved for matching, not tracked live.':'Your browser will ask for permission. Your location is saved for matching, not tracked live.'}</span>
  {message&&<span className="bl-location-error" id={id+'-error'} role="alert">{message}</span>}
  <input type="hidden" name="latitude" value={value?.latitude??''}/>
  <input type="hidden" name="longitude" value={value?.longitude??''}/>
 </div>;
}
