'use client';
import {useEffect,useState,useRef} from 'react';
import {useRouter} from 'next/navigation';
import LoadingState from './LoadingState.jsx';
import LandingPage from './LandingPage.jsx';
import PublicForms from './PublicForms.jsx';
import {validateDonor,validateRequest,validateFields,emailError} from '../lib/validation.mjs';

export default function PublicSite({initialView='home',accountRole='donor',afterAuth=''}){
 const router=useRouter();
 const [data,setData]=useState({counts:{donors:0,requests:0,connections:0},account:null});
 const [error,setError]=useState(''),[loadError,setLoadError]=useState(''),[retrying,setRetrying]=useState(false);
 const [busy,setBusy]=useState(false),[ready,setReady]=useState(false),[fieldErrors,setFieldErrors]=useState({});
 const navigating=useRef(false),sequence=useRef(0);
 const isRequester=accountRole==='requester';
 const formKind=initialView==='donor'&&isRequester?'requester':initialView;
 const authPage=['signin','donor'].includes(initialView);
 const authUrl=(page,role=accountRole)=>`/${page}?role=${role}${afterAuth==='request'?'&next=request':''}`;
 function destination(account){return afterAuth==='request'?'/request':isRequester||account?.role==='requester'?'/requester':'/dashboard';}
 async function load(){const current=++sequence.current;try{
  const [statsResponse,authResponse]=await Promise.all([initialView==='home'?fetch('/api/public',{cache:'no-store'}):null,fetch('/api/auth/me',{cache:'no-store'})]);
  const [stats,auth]=await Promise.all([statsResponse?statsResponse.json():{counts:{donors:0,requests:0,connections:0}},authResponse.json()]);
  if((statsResponse&&!statsResponse.ok)||!authResponse.ok)throw Error(stats.error||auth.error||'Please try again shortly.');
  if(current!==sequence.current)return;
  if(initialView==='request'&&!auth.account){navigating.current=true;window.location.replace('/signin?role=requester&next=request');return;}
  setData({counts:stats.counts,account:auth.account});setReady(true);setLoadError('');
 }catch(e){if(current===sequence.current)setLoadError(e instanceof SyntaxError||e instanceof TypeError?'We couldn’t connect. Please try again.':e.message);}}
 useEffect(()=>{load();const id=setInterval(()=>{if(!document.hidden&&!navigating.current)load()},30000);return()=>{clearInterval(id);++sequence.current}},[initialView]);
 useEffect(()=>{if(initialView==='home'){const view=new URLSearchParams(window.location.search).get('view');const path={signin:'/signin',donor:'/signup',request:'/request'}[view];if(path)router.replace(path);}},[initialView,router]);
 useEffect(()=>{if(ready&&authPage&&data.account&&!navigating.current){navigating.current=true;window.location.replace(destination(data.account));}},[ready,authPage,data.account?.id]);
 function navigate(view){setFieldErrors({});setError('');const paths={home:'/',donor:data.account?'/dashboard':'/signup',requesterSignup:authUrl('signup','requester'),signin:authUrl('signin'),request:'/request',dashboard:data.account?.role==='requester'?'/requester':'/dashboard',requester:'/requester',signup:authUrl('signup'),donorAuth:authUrl(initialView==='signin'?'signin':'signup','donor'),requesterAuth:authUrl(initialView==='signin'?'signin':'signup','requester')};if(paths[view])router.push(paths[view]);}
 async function submit(event,path){
  event.preventDefault();setFieldErrors({});setError('');const form=event.currentTarget,body=Object.fromEntries(new FormData(form));
  body.consent=body.consent==='on';
  if(path==='auth/signup')body.role=accountRole;
  const fields=path==='auth/signup'?(isRequester?validateFields(body,['name','email','password']):validateDonor(body)):path==='requests'?validateRequest(body):{};
  if(path==='auth/signin'){const email=emailError(body.email);if(email)fields.email=email;if(!body.password)fields.password='Enter your password.';}
  if(path==='auth/signup'&&body.password!==body.confirmPassword)fields.confirmPassword='Your passwords do not match.';
  function showFields(errors){setFieldErrors(errors);Array.from(form.elements).find(input=>errors[input.name])?.focus();}
  if(Object.keys(fields).length){showFields(fields);setError('Please correct the highlighted fields.');return;}
  delete body.confirmPassword;setBusy(true);++sequence.current;
  try{
   const response=await fetch('/api/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
   const result=await response.json();
   if(response.status===401&&path==='requests'){navigating.current=true;window.location.replace('/signin?role=requester&next=request');return;}
   if(!response.ok){showFields(result.fields||{});throw Error(result.error||'Please try again.');}
   navigating.current=true;
   window.location.replace(path==='requests'?'/requester?created=1':destination(result.account));
  }catch(e){setError(e instanceof SyntaxError||e instanceof TypeError?'We couldn’t save your changes. Please try again.':e.message);}finally{setBusy(false);}
 }
 async function retryLoad(){setRetrying(true);try{await load();}finally{setRetrying(false);}}
 return <div className={'site public-site'+(initialView!=='home'?' form-site':'')}>
  <header className="topbar">
   <a className="brand" href="/" aria-label="BloodLink home"><span className="brand-mark">♥</span>Blood<span>Link</span><i/></a>
   <nav aria-label="Main navigation">
    {[["home","Our mission"],...(!data.account?[["donor","Become a donor"]]:[]),["request","Find a donor"],...(data.account?[["dashboard","Dashboard"]]:[["signin","Sign in"]])].map(([key,label])=><button className={initialView===key?'active':''} aria-current={initialView===key?'page':undefined} key={key} onClick={()=>navigate(key)}>{label}</button>)}
   </nav>
   {data.account?<div className="account-menu"><span className="account-avatar" aria-hidden="true">{data.account.name.slice(0,1).toUpperCase()}</span><button className="small-button" onClick={()=>navigate(initialView==='request'?'requester':'dashboard')}>Open dashboard ↗</button></div>:<button className="nav-cta" onClick={()=>navigate('donor')}>Join the community <span>↗</span></button>}
  </header>
  <main>
   {loadError&&<div className="notice error" role="alert">{loadError} <button type="button" className="inline-link" disabled={retrying} onClick={retryLoad}>{retrying?'Trying again…':'Try again'}</button></div>}
   {busy&&<LoadingState compact className="bl-loading-public-pending" title={authPage?(initialView==='signin'?'Signing you in…':'Creating your account…'):'Finding nearby donors…'} message=""/>}
   {initialView==='home'?<LandingPage counts={data.counts} ready={ready} onNavigate={navigate}/>:(!data.account||initialView==='request')&&<PublicForms key={`${formKind}-${accountRole}`} kind={formKind} accountRole={accountRole} ready={ready} busy={busy} errors={fieldErrors} error={error} loadError={loadError} onSubmit={submit} onNavigate={navigate}/>}
   <footer><a className="brand" href="/"><span className="brand-mark">♥</span>Blood<span>Link</span><i/></a><p>Connecting willingness with need.<br/>Donation and screening happen at blood centres.</p><span>Built around people.<br/>Designed with care.</span></footer>
  </main>
 </div>;
}
