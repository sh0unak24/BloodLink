import {randomBytes,createHash,scrypt as scryptCallback,timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
import {emailError,passwordError} from './validation.mjs';
import {secureCookies} from './session.mjs';
const scrypt=promisify(scryptCallback);
const SESSION_SECONDS=7*24*60*60;
export class InputError extends Error{constructor(message,status=400,fields){super(message);this.status=status;if(fields)this.fields=fields;}}
export function normalizeEmail(value){const message=emailError(value);if(message)throw new InputError(message,400,{email:message});return value.trim().toLowerCase();}
export function validatePassword(value,field='password'){const message=passwordError(value);if(message)throw new InputError(message,400,{[field]:message});}
export async function hashPassword(password){const salt=randomBytes(16).toString('hex');const hash=await scrypt(password,salt,64,{N:16384,r:8,p:1,maxmem:64*1024*1024});return `scrypt$${salt}$${hash.toString('hex')}`;}
export async function checkPassword(password,stored){if(typeof password!=='string'||password.length>128)return false;const [,salt,encoded]=(stored||'scrypt$00000000000000000000000000000000$'+ '0'.repeat(128)).split('$');const derived=await scrypt(password,salt,64,{N:16384,r:8,p:1,maxmem:64*1024*1024});const expected=Buffer.from(encoded,'hex');return expected.length===derived.length&&timingSafeEqual(expected,derived);}
function digest(value){return createHash('sha256').update(value).digest('hex');}
function tokenFrom(req){return req.headers.get('cookie')?.match(/(?:^|;\s*)bloodlink_auth=([a-f0-9]{64})(?:;|$)/)?.[1];}
function authCookie(token,maxAge=SESSION_SECONDS){return `bloodlink_auth=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secureCookies()?'; Secure':''}`;}
export async function authenticatedAccount(req,p){const token=tokenFrom(req);if(!token)return null;const r=await p.query(`SELECT a.id,a.name,a.email,a.role FROM bloodlink.auth_sessions s JOIN bloodlink.accounts a ON a.id=s.account_id WHERE s.token_hash=$1 AND s.expires_at>now()`,[digest(token)]);return r.rows[0]||null;}
export async function createAuthSession(client,accountId){const token=randomBytes(32).toString('hex');await client.query(`INSERT INTO bloodlink.auth_sessions(token_hash,account_id,expires_at) VALUES($1,$2,now()+interval '7 days')`,[digest(token),accountId]);return authCookie(token);}
export async function revokeAuthSession(req,p){const token=tokenFrom(req);if(token)await p.query('DELETE FROM bloodlink.auth_sessions WHERE token_hash=$1',[digest(token)]);return authCookie('',0);}
export async function enforceAuthLimit(p,kind,email,ownerKey){for(const subject of [email,`browser:${ownerKey}`]){const key=digest(`${kind}:${subject}`);const r=await p.query(`INSERT INTO bloodlink.auth_attempts(key,attempts,window_start) VALUES($1,1,now()) ON CONFLICT(key) DO UPDATE SET attempts=CASE WHEN bloodlink.auth_attempts.window_start<now()-interval '15 minutes' THEN 1 ELSE bloodlink.auth_attempts.attempts+1 END,window_start=CASE WHEN bloodlink.auth_attempts.window_start<now()-interval '15 minutes' THEN now() ELSE bloodlink.auth_attempts.window_start END RETURNING attempts`,[key]);if(r.rows[0].attempts>10)throw new InputError('Too many sign-in attempts. Please try again in 15 minutes.',429);}}
