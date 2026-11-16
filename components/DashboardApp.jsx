'use client';

import Link from 'next/link';
import {useContext,useEffect,useRef,useState} from 'react';
import {useRouter} from 'next/navigation';
import {InitialAccountContext} from './AccountProvider.jsx';
import DonorDashboard from './DonorDashboard.jsx';
import LoadingState from './LoadingState.jsx';

// This authenticated application deliberately has no public-site components.
export default function DashboardApp({section='overview'}){
 const initialAccount=useContext(InitialAccountContext);
 const router=useRouter();
 const [data,setData]=useState({account:initialAccount,donors:[],notifications:[],requests:[],connections:[]});
 const [ready,setReady]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const [pendingMessage,setPendingMessage]=useState('Updating your workspace…');
 const sequence=useRef(0),leaving=useRef(false);
 async function load(){const current=++sequence.current;try{
  const response=await fetch('/api/dashboard',{cache:'no-store'});
  if(current!==sequence.current)return false;
  if(response.status===401){leaving.current=true;setData({account:null,donors:[],notifications:[],requests:[],connections:[]});window.location.replace('/signin');return false;}
  if(response.status===403){leaving.current=true;window.location.replace('/requester');return false;}
  const body=await response.json();if(!response.ok)throw Error(body.error||'Unable to load your dashboard.');
  if(current!==sequence.current)return false;setData(body);setReady(true);setError('');return true;
 }catch(e){if(current===sequence.current)setError(e.message);return false;}}
 useEffect(()=>{load();const id=setInterval(()=>{if(!document.hidden&&!leaving.current)load()},5000);return()=>{clearInterval(id);++sequence.current}},[]);
 async function action(path,body){setPendingMessage('Saving your changes…');setBusy(true);setNotice('');setError('');++sequence.current;try{
  const response=await fetch('/api/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const result=await response.json();
  if(response.status===401){leaving.current=true;window.location.replace('/signin');return {ok:false,error:'Please sign in again.'};}
  if(!response.ok)return {ok:false,error:result.error||'We could not save your changes.',fields:result.fields||{}};
  if(result.account)setData(old=>({...old,account:result.account}));
  await load();return {ok:true,...result};
 }catch(e){return {ok:false,error:e.message}}finally{setBusy(false)}}
 async function signout(){setPendingMessage('Signing you out…');setBusy(true);++sequence.current;try{
  const response=await fetch('/api/auth/signout',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
  if(!response.ok)throw Error('We could not sign you out. Please try again.');
  leaving.current=true;setData({account:null,donors:[],notifications:[],requests:[],connections:[]});router.replace('/signin');router.refresh();
 }catch(e){setError(e.message)}finally{setBusy(false)}}
 const account=data.account||initialAccount;
 return <div className="workspace-app">
  <header className="workspace-header">
   <Link className="workspace-brand" href="/dashboard"><span aria-hidden="true">♥</span> BloodLink<span aria-hidden="true">.</span></Link>
   <span className="workspace-label">Donor workspace</span>
   <div className="workspace-account">
    <span className="workspace-identity">{account?.name}<small>Signed in securely</small></span>
    <span className="workspace-avatar" aria-hidden="true">{account?.name?.slice(0,1).toUpperCase()}</span>
    <button className="workspace-signout" onClick={signout} disabled={busy}>Sign out</button>
   </div>
  </header>
  <main className="workspace-main">
   {notice&&<div className="workspace-notice" role="status">{notice}</div>}
   {error&&<div className="workspace-notice workspace-notice-error" role="alert">{error}</div>}
   {busy&&ready&&<div className="workspace-notice"><LoadingState compact title={pendingMessage} message=""/></div>}
   {!ready?(error?<div className="workspace-loading"><h1>Your donor workspace</h1><p>Your dashboard could not be loaded.</p><button className="workspace-retry" onClick={()=>{setError('');load()}}>Try again</button></div>:<LoadingState title="Your donor workspace" message="Loading your private donor information…" skeleton/>):data.account&&<DonorDashboard section={section} data={data} busy={busy} action={action} setNotice={setNotice}/>}
  </main>
 </div>;
}
