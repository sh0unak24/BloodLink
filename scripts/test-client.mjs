import assert from 'node:assert/strict';
export const base=process.env.TEST_URL||'http://127.0.0.1:3000';
// Synthetic offshore point, away from normal donor locations.
export const fixtureLocation={latitude:-60,longitude:-140};
export function client(initialCookies=''){
 const jar=new Map(initialCookies.split('; ').filter(Boolean).map(v=>{const i=v.indexOf('=');return [v.slice(0,i),v.slice(i+1)]}));
 return {
  cookies:()=>[...jar].map(([k,v])=>`${k}=${v}`).join('; '),
  async call(path,body,{origin=new URL(base).origin}={}){
   const response=await fetch(base+'/api/'+path,{method:body===undefined?'GET':'POST',headers:{...(jar.size?{cookie:[...jar].map(([k,v])=>`${k}=${v}`).join('; ')}:{}),...(body===undefined?{}:{'Content-Type':'application/json',origin})},...(body===undefined?{}:{body:JSON.stringify(body)})});
   const setCookies=response.headers.getSetCookie();
   for(const raw of setCookies){const pair=raw.split(';')[0],i=pair.indexOf('=');if(i>=0)jar.set(pair.slice(0,i),pair.slice(i+1));}
   const data=await response.json();
   return {status:response.status,data,setCookies};
  },
 };
}
export function success(result,label){assert.equal(result.status,200,`${label}: ${JSON.stringify(result.data)}`);return result.data;}
export async function registerRequester(account,email,name='Fictional requester'){
 return success(await account.call('auth/signup',{role:'requester',name,email,password:'Requester-test@123'}),'register requester account').account;
}
export async function cleanup(p,{emails=[],hospitals=[],city}){
 // Only records named and scoped by this test run can be removed.
 const c=await p.connect();
 try{
  await c.query('BEGIN');
  await c.query(`DELETE FROM bloodlink.notifications WHERE request_id IN (SELECT id FROM bloodlink.requests WHERE hospital=ANY($1::text[]) AND city=$2) OR donor_id IN (SELECT id FROM bloodlink.donors WHERE account_id IN (SELECT id FROM bloodlink.accounts WHERE email=ANY($3::text[])))`,[hospitals,city,emails]);
  await c.query('DELETE FROM bloodlink.requests WHERE hospital=ANY($1::text[]) AND city=$2',[hospitals,city]);
  await c.query('DELETE FROM bloodlink.donors WHERE account_id IN (SELECT id FROM bloodlink.accounts WHERE email=ANY($1::text[]))',[emails]);
  await c.query('DELETE FROM bloodlink.auth_sessions WHERE account_id IN (SELECT id FROM bloodlink.accounts WHERE email=ANY($1::text[]))',[emails]);
  await c.query('DELETE FROM bloodlink.accounts WHERE email=ANY($1::text[])',[emails]);
  await c.query('COMMIT');
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}
