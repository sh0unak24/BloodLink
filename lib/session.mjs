import {randomBytes,createHash} from 'node:crypto';
// Local HTTP checks explicitly opt out; deployed production cookies default to HTTPS.
export function secureCookies(env=process.env){return env.COOKIE_SECURE==='true'||(env.COOKIE_SECURE!=='false'&&env.NODE_ENV==='production');}
export function session(req){const match=req.headers.get('cookie')?.match(/(?:^|;\s*)bloodlink_session=([a-f0-9]{64})(?:;|$)/);const token=match?.[1]||randomBytes(32).toString('hex');return {key:createHash('sha256').update(token).digest('hex'),cookie:match?null:`bloodlink_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secureCookies()?'; Secure':''}`};}
export function json(data,s,status=200){const headers=new Headers({'Cache-Control':'no-store'});if(s.cookie)headers.append('Set-Cookie',s.cookie);for(const cookie of s.authCookies||[])headers.append('Set-Cookie',cookie);return Response.json(data,{status,headers});}
// Next.js can normalize req.url to localhost even when the browser uses
// 127.0.0.1. Host retains the browser's destination; do not trust forwarded headers.
export function sameOrigin(req){
 const origin=req.headers.get('origin');
 if(!origin)return true;
 try{
  const source=new URL(origin);
  const target=new URL(req.url);
  const host=(req.headers.get('host')||target.host).toLowerCase();
  return ['http:','https:'].includes(source.protocol)
   && source.origin===origin
   && source.protocol===target.protocol
   && source.host===host;
 }catch{return false;}
}
