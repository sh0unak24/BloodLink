// Browser-safe validation shared by location controls and the server.
export const DONOR_RADIUS_KM=10;
const empty=value=>value===undefined||value===null||(typeof value==='string'&&value.trim()==='');
function coordinate(value){
 if(typeof value==='number')return value;
 if(typeof value==='string'&&/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()))return Number(value);
 return NaN;
}
export function locationError(data,{required=false}={}){
 const latitude=data?.latitude,longitude=data?.longitude;
 if(empty(latitude)&&empty(longitude))return required?'Add your location to find donors within 10 km.':'';
 const lat=coordinate(latitude),lon=coordinate(longitude);
 return !empty(latitude)&&!empty(longitude)&&Number.isFinite(lat)&&Number.isFinite(lon)&&lat>=-90&&lat<=90&&lon>=-180&&lon<=180?'':'Choose a valid location and try again.';
}
export function coordinateValues(data){
 if(locationError(data))throw new TypeError('Invalid location coordinates.');
 return empty(data?.latitude)&&empty(data?.longitude)?{latitude:null,longitude:null}:{latitude:coordinate(data.latitude),longitude:coordinate(data.longitude)};
}

// Trusted SQL fragment: every matching query uses donor alias d and request r.
// geography measures the 10 km radius in metres and can use the donor GiST index.
export const NEARBY_MATCH_SQL=`d.blood=r.blood
 AND d.geo_location IS NOT NULL AND r.geo_location IS NOT NULL
 AND public.ST_DWithin(d.geo_location,r.geo_location,${DONOR_RADIUS_KM*1000})`;
