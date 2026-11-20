import {db,queueNotificationEmails} from '../../../lib/db.mjs';
import {coordinateValues,NEARBY_MATCH_SQL} from '../../../lib/location.mjs';
import {REQUEST_PROGRESS_JOIN_SQL,REQUEST_PROGRESS_FIELDS_SQL,REQUEST_NEEDS_DONATIONS_SQL} from '../../../lib/donation-progress.mjs';
import {session,json,sameOrigin} from '../../../lib/session.mjs';
import {readJsonRequest} from '../../../lib/request-body.mjs';
import {validateDonor,validateRequesterAccount,validateRequest,validateProfile,validateFields,requireValid,ValidationError} from '../../../lib/validation.mjs';
import {InputError,normalizeEmail,validatePassword,hashPassword,checkPassword,authenticatedAccount,createAuthSession,revokeAuthSession,enforceAuthLimit} from '../../../lib/auth.mjs';
export const runtime='nodejs';
export const dynamic='force-dynamic';
async function donorData(p,accountId){if(!accountId)return {donors:[],notifications:[]};const [d,n]=await Promise.all([
 p.query('SELECT id,name,phone,blood,city,locality,available,latitude,longitude,created_at FROM bloodlink.donors WHERE account_id=$1',[accountId]),
 p.query(`SELECT n.id,n.response,n.donated_at,n.created_at,r.status AS request_status,d.name,r.blood,r.hospital,r.requester_type,r.units_required,r.city,r.locality,
 CASE WHEN (${NEARBY_MATCH_SQL}) THEN donation_progress.units_completed END AS units_completed,
 CASE WHEN (${NEARBY_MATCH_SQL}) AND r.units_required IS NOT NULL THEN GREATEST(r.units_required-donation_progress.units_completed,0) END AS units_remaining,
 CASE WHEN n.response='yes' THEN r.phone END AS coordinator_phone
 FROM bloodlink.notifications n JOIN bloodlink.donors d ON d.id=n.donor_id JOIN bloodlink.requests r ON r.id=n.request_id ${REQUEST_PROGRESS_JOIN_SQL}
 WHERE d.account_id=$1 AND n.status='delivered' AND (n.response IS NOT NULL OR (${NEARBY_MATCH_SQL})) ORDER BY n.created_at DESC`,[accountId])]);return {donors:d.rows,notifications:n.rows};}
async function publicCounts(p){const result=await p.query(`SELECT (SELECT count(*)::int FROM bloodlink.donors WHERE available AND account_id IS NOT NULL) AS donors,(SELECT count(*)::int FROM bloodlink.requests r ${REQUEST_PROGRESS_JOIN_SQL} WHERE r.status='open' AND ${REQUEST_NEEDS_DONATIONS_SQL}) AS requests,(SELECT count(*)::int FROM bloodlink.notifications WHERE response='yes') AS connections`);return result.rows[0];}
// Upgrade the existing browser-owned history only while its holder is signed in.
// An account-owned request can never be claimed by another account.
async function claimLegacyRequests(p,ownerKey,accountId){
 await p.query('UPDATE bloodlink.requests SET account_id=$1 WHERE account_id IS NULL AND owner_key=$2',[accountId,ownerKey]);
}
async function requesterData(p,accountId){
 // Progress, response counts and accepted contacts share one database snapshot.
 // Owner identifiers and exact coordinates never enter the response projection.
 const result=await p.query(`WITH owned_requests AS (
  SELECT r.id,r.hospital,r.blood,r.requester_type,r.units_required,r.city,r.locality,r.phone,r.status,
   (r.geo_location IS NOT NULL) AS has_location,r.created_at
  FROM bloodlink.requests r WHERE r.account_id=$1
 ), request_rows AS (
  SELECT r.*,${REQUEST_PROGRESS_FIELDS_SQL},responses.* FROM owned_requests r ${REQUEST_PROGRESS_JOIN_SQL}
  LEFT JOIN LATERAL (
   SELECT count(*)::integer AS matched_donors,
    count(*) FILTER (WHERE n.status='delivered')::integer AS notified_donors,
    count(*) FILTER (WHERE n.response='yes')::integer AS accepted_donors,
    count(*) FILTER (WHERE n.response='no')::integer AS declined_donors,
    count(*) FILTER (WHERE n.status IN ('pending','delivered') AND n.response IS NULL)::integer AS pending_donors
   FROM bloodlink.notifications n WHERE n.request_id=r.id
  ) responses ON true
 ), connection_rows AS (
  SELECT n.id,n.request_id,n.donated_at,d.name,d.phone,d.blood,n.created_at AS sort_created_at
  FROM bloodlink.notifications n JOIN owned_requests r ON r.id=n.request_id
  JOIN bloodlink.donors d ON d.id=n.donor_id WHERE n.response='yes'
 ) SELECT
  COALESCE((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.created_at DESC,r.id) FROM request_rows r),'[]'::jsonb) AS requests,
  COALESCE((SELECT jsonb_agg(to_jsonb(c)-'sort_created_at' ORDER BY c.sort_created_at,c.id) FROM connection_rows c),'[]'::jsonb) AS connections`,[accountId]);
 const data=result.rows[0];
 return {requests:data.requests.map(r=>({...r,created_at:r.created_at==null?null:new Date(r.created_at).toISOString()})),connections:data.connections.map(c=>({...c,donated_at:c.donated_at==null?null:new Date(c.donated_at).toISOString()}))};
}
export async function GET(req,{params}){let s;try{const {path}=await params;const endpoint=path.join('/');
 if(endpoint==='health')return Response.json({status:'ok',service:'bloodlink'},{status:200,headers:{'Cache-Control':'no-store'}});
 if(endpoint==='healthy')return Response.json({status:'ok'},{status:200,headers:{'Cache-Control':'no-store'}});
 const p=await db();
 if(endpoint==='public')return Response.json({counts:await publicCounts(p)},{headers:{'Cache-Control':'no-store'}});
 s=session(req);
 const account=await authenticatedAccount(req,p);
 if(endpoint==='auth/me')return json({account},s);
 if(endpoint==='requester'){
  if(!account)return json({error:'Please sign in to manage your blood requests.'},s,401);
  await claimLegacyRequests(p,s.key,account.id);
  return json({account,...await requesterData(p,account.id)},s);
 }
 if(endpoint==='donor/me'){
  if(!account)return json({error:'Please sign in to your donor account.'},s,401);
  if(account.role!=='donor')return json({error:'This account does not have a donor profile.'},s,403);
  const own=await donorData(p,account.id);
  if(!own.donors.length)return json({error:'This account does not have a donor profile.'},s,403);
  return json({account,profile:own.donors[0],...own},s);
 }
 if(endpoint!=='dashboard')return json({error:'Not found'},s,404);
 if(!account)return json({error:'Please sign in to your donor account.'},s,401);
 if(account.role!=='donor')return json({error:'This account does not have a donor profile.'},s,403);
 const own=await donorData(p,account.id);
 if(!own.donors.length)return json({error:'This account does not have a donor profile.'},s,403);
 return json({counts:await publicCounts(p),account,...own,...await requesterData(p,account.id)},s);
 }catch{const error={error:'We could not reach the database. Please try again shortly.'};return s?json(error,s,503):Response.json(error,{status:503,headers:{'Cache-Control':'no-store'}});}}
async function authAction(req,path,data,p,s){
 if(path==='signout'){s.authCookies=[await revokeAuthSession(req,p)];return json({ok:true},s);}
 if(path==='password')return changePassword(req,data,p,s);
 if(!['signup','signin'].includes(path))return json({error:'Not found'},s,404);
 const role=data.role??'donor';
 if(path==='signup'){
  if(!['donor','requester'].includes(role))throw new InputError('Choose a donor or requester account.',400,{role:'Choose a donor or requester account.'});
  requireValid(role==='requester'?validateRequesterAccount(data):validateDonor(data));
 }
 const email=normalizeEmail(data.email);
 if(path==='signup')validatePassword(data.password);
 else if(typeof data.password!=='string'||data.password.length>128)throw new InputError('Email or password is incorrect.',401);
 await enforceAuthLimit(p,path,email,s.key);
 if(path==='signin'){
  const c=await p.connect();let account,cookie;
  try{await c.query('BEGIN');const result=await c.query('SELECT id,name,email,role,password_hash FROM bloodlink.accounts WHERE email=$1 FOR UPDATE',[email]);const row=result.rows[0];const valid=await checkPassword(data.password,row?.password_hash);
   if(!row||!valid)throw new InputError('Email or password is incorrect.',401);
   await revokeAuthSession(req,c);cookie=await createAuthSession(c,row.id);
   await claimLegacyRequests(c,s.key,row.id);
   account={id:row.id,name:row.name,email:row.email,role:row.role};await c.query('COMMIT');
  }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
  s.authCookies=[cookie];return json({ok:true,account},s);
 }
 if(await authenticatedAccount(req,p))throw new InputError('You are already signed in.',409);
 const coordinates=role==='donor'?coordinateValues(data):null,hasLocation=Object.hasOwn(data,'latitude')||Object.hasOwn(data,'longitude');
 const passwordHash=await hashPassword(data.password);const c=await p.connect();let account;
 try{await c.query('BEGIN');
  const old=role==='donor'?await c.query('SELECT id,owner_key,account_id FROM bloodlink.donors WHERE phone=$1 FOR UPDATE',[data.phone]):{rows:[]};
  if(old.rows[0]&&(old.rows[0].owner_key!==s.key||old.rows[0].account_id))throw new InputError('This phone number is already registered. Sign in if you already have an account.',409,{phone:'This phone number is already registered.'});
  const result=await c.query('INSERT INTO bloodlink.accounts(name,email,password_hash,role) VALUES($1,$2,$3,$4) RETURNING id,name,email,role',[data.name.trim(),email,passwordHash,role]);account=result.rows[0];
  if(role==='donor'){
   if(old.rows[0])await c.query('UPDATE bloodlink.donors SET account_id=$1,name=$2,blood=$3,city=$4,locality=$5,latitude=CASE WHEN $6::boolean THEN $7::double precision ELSE latitude END,longitude=CASE WHEN $6::boolean THEN $8::double precision ELSE longitude END WHERE id=$9',[account.id,data.name.trim(),data.blood,data.city.trim(),data.locality.trim(),hasLocation,coordinates.latitude,coordinates.longitude,old.rows[0].id]);
   else await c.query('INSERT INTO bloodlink.donors(owner_key,account_id,name,phone,blood,city,locality,latitude,longitude) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[s.key,account.id,data.name.trim(),data.phone,data.blood,data.city.trim(),data.locality.trim(),coordinates.latitude,coordinates.longitude]);
  }
  await claimLegacyRequests(c,s.key,account.id);
  s.authCookies=[await createAuthSession(c,account.id)];await c.query('COMMIT');
 }catch(e){await c.query('ROLLBACK');if(e.code==='23505')throw duplicateError(e);throw e;}finally{c.release();}
 return json({ok:true,account},s);
}
function duplicateError(error){const field=String(error.constraint||'').includes('email')?'email':'phone';const message=field==='email'?'This email address is already registered.':'This phone number is already registered.';return new InputError(message,409,{[field]:message});}
function requireCurrentPassword(value){if(typeof value!=='string'||!value||value.length>128)throw new InputError('Enter your current password.',400,{currentPassword:'Enter your current password.'});}
async function changePassword(req,data,p,s){
 const account=await authenticatedAccount(req,p);if(!account)return json({error:'Please sign in to your account.'},s,401);
 const fields=validateFields(data,['newPassword']);if(typeof data.currentPassword!=='string'||!data.currentPassword||data.currentPassword.length>128)fields.currentPassword='Enter your current password.';requireValid(fields);
 await enforceAuthLimit(p,'password-change',account.id,s.key);
 const c=await p.connect();let cookie;
 try{await c.query('BEGIN');const row=(await c.query('SELECT password_hash FROM bloodlink.accounts WHERE id=$1 FOR UPDATE',[account.id])).rows[0];
  if(!row||!await checkPassword(data.currentPassword,row.password_hash))throw new InputError('Current password is incorrect.',400,{currentPassword:'Current password is incorrect.'});
  const passwordHash=await hashPassword(data.newPassword);
  await c.query('UPDATE bloodlink.accounts SET password_hash=$1 WHERE id=$2',[passwordHash,account.id]);
  await c.query('DELETE FROM bloodlink.auth_sessions WHERE account_id=$1',[account.id]);cookie=await createAuthSession(c,account.id);await c.query('COMMIT');
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
 s.authCookies=[cookie];return json({ok:true,account},s);
}
async function updateSettings(account,data,p,s){
 requireValid(validateProfile(data));const email=normalizeEmail(data.email),coordinates=coordinateValues(data),hasLocation=Object.hasOwn(data,'latitude')||Object.hasOwn(data,'longitude');
 if(email!==account.email)requireCurrentPassword(data.currentPassword);
 // Charge sensitive checks before reserving a transaction connection.
 // Four simultaneous settings edits must not exhaust the pool while each
 // transaction waits for an additional limiter connection.
 if(email!==account.email||data.currentPassword!==undefined)await enforceAuthLimit(p,'email-change',account.id,s.key);
 const c=await p.connect();let updated;
 try{await c.query('BEGIN');const current=(await c.query('SELECT email,password_hash FROM bloodlink.accounts WHERE id=$1 FOR UPDATE',[account.id])).rows[0];
  if(!current)throw new InputError('Please sign in to your donor account.',401);
  if(email!==current.email){requireCurrentPassword(data.currentPassword);if(!await checkPassword(data.currentPassword,current.password_hash))throw new InputError('Current password is incorrect.',400,{currentPassword:'Current password is incorrect.'});}
  updated=(await c.query('UPDATE bloodlink.accounts SET name=$1,email=$2 WHERE id=$3 RETURNING id,name,email,role',[data.name.trim(),email,account.id])).rows[0];
  const profile=await c.query('UPDATE bloodlink.donors SET name=$1,phone=$2,blood=$3,city=$4,locality=$5,available=$6,latitude=CASE WHEN $7::boolean THEN $8::double precision ELSE latitude END,longitude=CASE WHEN $7::boolean THEN $9::double precision ELSE longitude END WHERE account_id=$10 RETURNING id',[data.name.trim(),data.phone,data.blood,data.city.trim(),data.locality.trim(),data.available,hasLocation,coordinates.latitude,coordinates.longitude,account.id]);
  if(!profile.rowCount)throw new InputError('Your donor profile could not be found.',404);
  await c.query('COMMIT');
 }catch(e){await c.query('ROLLBACK');if(e.code==='23505')throw duplicateError(e);throw e;}finally{c.release();}
 return json({ok:true,account:updated},s);
}
async function confirmDonation(account,data,p,s){
 if(typeof data.id!=='string'||!data.id)throw new InputError('Choose an accepted donor connection.',400);
 if(typeof data.completed!=='boolean')throw new InputError('Choose whether the donation was completed.',400);
 const c=await p.connect();let result;
 try{
  await c.query('BEGIN');
  // All completions for a request share this lock. Read the aggregate in a
  // separate statement after acquiring it, so simultaneous confirmations
  // cannot both consume the final remaining unit from a stale snapshot.
  const request=(await c.query(`SELECT r.id,r.status,r.units_required FROM bloodlink.requests r
   JOIN bloodlink.notifications n ON n.request_id=r.id WHERE n.id=$1 AND r.account_id=$2 FOR UPDATE OF r`,[data.id,account.id])).rows[0];
  if(!request)throw new InputError('Donor connection not found for your request.',404);
  const notification=(await c.query('SELECT response,status,donated_at FROM bloodlink.notifications WHERE id=$1 FOR UPDATE',[data.id])).rows[0];
  if(notification.response!=='yes'||notification.status!=='delivered')throw new InputError('Only an accepted donor connection can have a donation confirmed.',409);
  const count=(await c.query("SELECT count(*)::integer AS completed FROM bloodlink.notifications WHERE request_id=$1 AND response='yes' AND donated_at IS NOT NULL",[request.id])).rows[0].completed;
  const alreadyCompleted=Boolean(notification.donated_at);
  if(data.completed&&!alreadyCompleted){
   if(request.status!=='open')throw new InputError('This request is closed. New donations cannot be confirmed.',409);
   if(request.units_required==null)throw new InputError('This older request has no unit target. Create a new request with the units needed to track donations.',409);
   if(count>=request.units_required)throw new InputError('This request has already reached its donation target.',409);
  }
  let donatedAt=notification.donated_at;
  if(data.completed!==alreadyCompleted)donatedAt=(await c.query('UPDATE bloodlink.notifications SET donated_at=CASE WHEN $2::boolean THEN now() ELSE NULL END WHERE id=$1 RETURNING donated_at',[data.id,data.completed])).rows[0].donated_at;
  const completed=count+(data.completed&&!alreadyCompleted?1:!data.completed&&alreadyCompleted?-1:0);
  result={ok:true,donated_at:donatedAt,units_completed:completed,units_remaining:request.units_required==null?null:Math.max(request.units_required-completed,0)};
  await c.query('COMMIT');
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
 return json(result,s);
}
export async function POST(req,{params}){const s=session(req);if(!sameOrigin(req))return json({error:'Request origin rejected'},s,403);try{const {path}=await params;const data=await readJsonRequest(req);if(!data||typeof data!=='object'||Array.isArray(data))throw new InputError('Invalid request body');const p=await db();
 if(path[0]==='auth')return await authAction(req,path[1],data,p,s);
 const account=await authenticatedAccount(req,p);
 if(['donors','respond','availability'].includes(path[0])||path.join('/')==='donor/settings'){
  if(!account)return json({error:'Please sign in to your donor account.'},s,401);
  if(account.role!=='donor')return json({error:'Use a donor account to manage donor activity.'},s,403);
 }
 if(path.join('/')==='donor/settings')return await updateSettings(account,data,p,s);
 if(['requests','close','donation'].includes(path[0])){
  if(!account)return json({error:'Please sign in before creating or managing a blood request.'},s,401);
  await claimLegacyRequests(p,s.key,account.id);
 }
 if(path.join('/')==='donation')return await confirmDonation(account,data,p,s);
 if(path[0]==='donors'){requireValid(validateFields(data,['name','phone','blood','city','locality','consent','location']));const coordinates=coordinateValues(data);const existing=await p.query('SELECT id FROM bloodlink.donors WHERE account_id=$1',[account.id]);if(existing.rowCount)throw new InputError('Your account already has a donor profile.',409);await p.query('INSERT INTO bloodlink.donors(owner_key,account_id,name,phone,blood,city,locality,latitude,longitude) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[s.key,account.id,data.name.trim(),data.phone,data.blood,data.city.trim(),data.locality.trim(),coordinates.latitude,coordinates.longitude]);}
 else if(path[0]==='requests'){
  requireValid(validateRequest(data));const coordinates=coordinateValues(data);const c=await p.connect();let matchedDonors=0,requestId;
  try{await c.query('BEGIN');
   const request=await c.query('INSERT INTO bloodlink.requests(owner_key,account_id,hospital,phone,blood,city,locality,requester_type,units_required,latitude,longitude) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id',[s.key,account.id,data.hospital.trim(),data.phone,data.blood,data.city.trim(),data.locality.trim(),data.requester_type,Number(data.units_required),coordinates.latitude,coordinates.longitude]);
   const notifications=await c.query(`INSERT INTO bloodlink.notifications(request_id,donor_id) SELECT r.id,d.id FROM bloodlink.donors d JOIN bloodlink.requests r ON r.id=$1 WHERE d.available=true AND d.account_id IS NOT NULL AND (${NEARBY_MATCH_SQL}) ON CONFLICT DO NOTHING RETURNING id`,[request.rows[0].id]);
   requestId=request.rows[0].id;matchedDonors=notifications.rowCount;await queueNotificationEmails(c,notifications.rows.map(notification=>notification.id));await c.query('COMMIT');
  }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
  return json({ok:true,matched_donors:matchedDonors,request_id:requestId},s);
 }
 else if(path[0]==='respond'){if(!['yes','no'].includes(data.response))throw new InputError('Invalid response');const c=await p.connect();try{await c.query('BEGIN');
  await c.query(`SELECT r.id FROM bloodlink.notifications n JOIN bloodlink.donors d ON d.id=n.donor_id JOIN bloodlink.requests r ON r.id=n.request_id WHERE n.id=$1 AND d.account_id=$2 FOR UPDATE OF r`,[data.id,account.id]);
  const result=await c.query(`SELECT n.id FROM bloodlink.notifications n JOIN bloodlink.donors d ON d.id=n.donor_id JOIN bloodlink.requests r ON r.id=n.request_id ${REQUEST_PROGRESS_JOIN_SQL} WHERE n.id=$1 AND d.account_id=$2 AND r.status='open' AND n.status='delivered' AND n.response IS NULL AND ${NEARBY_MATCH_SQL} AND ${REQUEST_NEEDS_DONATIONS_SQL} FOR UPDATE OF n,d`,[data.id,account.id]);if(!result.rowCount){await c.query('ROLLBACK');return json({error:'This request is closed, fulfilled, already answered, or unavailable.'},s,409);}await c.query('UPDATE bloodlink.notifications SET response=$1 WHERE id=$2',[data.response,data.id]);await c.query('COMMIT');}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}
 else if(path[0]==='close'){const r=await p.query("UPDATE bloodlink.requests SET status='closed' WHERE id=$1 AND account_id=$2 RETURNING id",[data.id,account.id]);if(!r.rowCount)return json({error:'Request not found'},s,404);}
 else if(path[0]==='availability'){if(typeof data.available!=='boolean')throw new InputError('Choose an availability status.');const r=await p.query('UPDATE bloodlink.donors SET available=$1 WHERE id=$2 AND account_id=$3 RETURNING id',[data.available,data.id,account.id]);if(!r.rowCount)return json({error:'Donor profile not found'},s,404);}
 else return json({error:'Not found'},s,404);return json({ok:true},s);
 }catch(e){if(e instanceof InputError||e instanceof ValidationError)return json({error:e.message,...(e.fields?{fields:e.fields}:{})},s,e.status);if(e.code==='23505'){const duplicate=duplicateError(e);return json({error:duplicate.message,fields:duplicate.fields},s,409);}const safe=e.code==='23505'?'This phone number is already registered.':e.code==='22P02'?'Invalid identifier.':/^Please complete|^Choose a valid|^Use a phone/.test(e.message)?e.message:'Unable to save changes. Please try again.';return json({error:safe},s,e.code&&e.code!=='23505'&&e.code!=='22P02'?503:400);}}

// Donor account integration.
