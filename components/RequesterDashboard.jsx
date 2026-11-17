'use client';

import Link from 'next/link';
import {useContext,useEffect,useRef,useState} from 'react';
import {InitialAccountContext} from './AccountProvider.jsx';
import DonationProgress from './DonationProgress.jsx';
import LoadingState from './LoadingState.jsx';
import {requesterTypes} from '../lib/validation.mjs';

export function requestState(request){return request.status==='closed'?'closed':request.units_required!=null&&request.units_remaining===0?'fulfilled':'active';}
const labels={active:'Seeking donors',fulfilled:'Target reached',closed:'Closed'};
function count(value){return Number.isSafeInteger(Number(value))&&Number(value)>=0?Number(value):0;}
function date(value){return value?new Date(value).toLocaleDateString('en-IN',{day:'numeric',month:'short',year:'numeric'}):'';}
function Icon({name}){return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={name==='plus'?'M12 5v14M5 12h14':name==='lock'?'M7 10V7a5 5 0 0 1 10 0v3M6 10h12v11H6z':name==='arrow'?'M5 12h14m-6-6 6 6-6 6':name==='check'?'m5 12 4 4L19 6':name==='pin'?'M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 0 1 16 0Zm-8-3v6':'M20.4 4.6a5.5 5.5 0 0 0-7.8 0L12 5.2l-.6-.6a5.5 5.5 0 0 0-7.8 7.8L12 21l8.4-8.6a5.5 5.5 0 0 0 0-7.8Z'}/></svg>}

export default function RequesterDashboard(){
 const initialAccount=useContext(InitialAccountContext);
 const [data,setData]=useState({account:initialAccount,requests:[],connections:[]});
 const [ready,setReady]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[filter,setFilter]=useState('active');
 const sequence=useRef(0),leaving=useRef(false),saving=useRef(false);
 function leave(){leaving.current=true;setData({account:null,requests:[],connections:[]});window.location.replace('/signin?role=requester');}
 async function load(){const current=++sequence.current;try{
  const response=await fetch('/api/requester',{cache:'no-store'});
  if(current!==sequence.current)return false;
  if(response.status===401){leave();return false;}
  const result=await response.json();if(!response.ok)throw Error(result.error||'We could not load your requests.');
  if(current!==sequence.current)return false;
  setData(result);setReady(true);setError('');return true;
 }catch(e){if(current===sequence.current)setError(e instanceof TypeError||e instanceof SyntaxError?'We couldn’t connect. Please try again.':e.message);return false;}}
 useEffect(()=>{const url=new URL(window.location.href);if(url.searchParams.get('created')==='1'){setNotice('Your request is saved. Track donor responses and donation progress here.');url.searchParams.delete('created');window.history.replaceState(window.history.state,'',url.pathname+url.search+url.hash);}load();const interval=setInterval(()=>{if(!document.hidden&&!leaving.current&&!saving.current)load()},5000);return()=>{clearInterval(interval);++sequence.current}},[]);
 async function action(path,body){if(saving.current)return false;saving.current=true;setBusy(true);setNotice('');setError('');++sequence.current;try{
  const response=await fetch('/api/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(response.status===401){leave();return false;}
  const result=await response.json();if(!response.ok)throw Error(result.error||'We could not save this change.');
  const refreshed=await load();
  setNotice(path==='close'?'Request closed. Donors can no longer accept it.':body.completed?'Donation received and confirmed. Your progress has been updated.':'Donation confirmation removed. Your progress has been updated.');
  if(!refreshed)setNotice('Your change was saved. Refresh your requests to see the latest status.');
  return true;
 }catch(e){setError(e instanceof TypeError||e instanceof SyntaxError?'We couldn’t save your changes. Please try again.':e.message);return false;}finally{saving.current=false;setBusy(false)}}
 async function signout(){if(saving.current)return;saving.current=true;setBusy(true);++sequence.current;try{
  const response=await fetch('/api/auth/signout',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
  if(!response.ok)throw Error('We could not sign you out. Please try again.');
  leaving.current=true;setData({account:null,requests:[],connections:[]});window.location.replace('/');
 }catch(e){setError(e.message);saving.current=false;setBusy(false)}}
 const account=data.account||initialAccount;
 return <div className="rq-app">
  <a className="rq-skip-link" href="#requester-main">Skip to your requests</a>
  <header className="rq-header">
   <Link className="rq-brand" href="/requester"><span aria-hidden="true">♥</span> BloodLink<span aria-hidden="true">.</span></Link>
   <span className="rq-workspace-label">Requester workspace</span>
   <div className="rq-account"><span className="rq-account-avatar" aria-hidden="true">{account?.name?.slice(0,1).toUpperCase()}</span><span className="rq-account-name">{account?.name}<small>Private account</small></span><button className="rq-button rq-button-quiet" type="button" disabled={busy} onClick={signout}>Sign out</button></div>
  </header>
  <main className="rq-main" id="requester-main">
   <div className="rq-breadcrumb"><Link href="/">BloodLink</Link><span aria-hidden="true">/</span>Your requests</div>
   <div className="rq-intro"><div><span className="rq-eyebrow">YOUR REQUESTER DASHBOARD</span><h1>Your blood requests.</h1><p>Track responses, coordinate with donors, and confirm donations received.</p></div><Link className="rq-button rq-button-primary rq-new-request" href="/request"><Icon name="plus"/> New blood request</Link></div>
   {notice&&<div className="rq-notice" role="status"><Icon name="check"/><p>{notice}</p><button type="button" onClick={()=>setNotice('')} aria-label="Dismiss notification">×</button></div>}
   {error&&<div className="rq-notice rq-notice-error" role="alert"><p>{error}</p><button className="rq-button rq-button-quiet" type="button" disabled={busy} onClick={load}>Refresh requests</button></div>}
   {busy&&<LoadingState compact className="rq-saving" title="Updating your workspace…" message=""/>}
   {!ready?(error?<section className="rq-empty"><Icon name="heart"/><h2>Your requests are safe.</h2><p>We couldn’t load them right now. Use “Refresh requests” to try again.</p></section>:<LoadingState title="Your requester workspace" message="Loading your private requests and donor connections…" skeleton/>):<RequesterOverview requests={data.requests||[]} connections={data.connections||[]} filter={filter} setFilter={setFilter} busy={busy} action={action}/>}
   <aside className="rq-bottom-note"><Icon name="lock"/><p>Only you can manage these requests. Donor names and numbers appear here only after they accept. Continue coordinating with the hospital or blood centre.</p></aside>
   <div className="rq-footer-links"><Link href="/">Back to home</Link>{account?.role==='donor'&&<Link href="/dashboard">Open donor dashboard <span aria-hidden="true">↗</span></Link>}</div>
  </main>
 </div>;
}

export function RequesterOverview({requests=[],connections=[],filter='active',setFilter=()=>{},busy=false,action=async()=>false}){
 const states={active:requests.filter(r=>requestState(r)==='active'),fulfilled:requests.filter(r=>requestState(r)==='fulfilled'),closed:requests.filter(r=>requestState(r)==='closed'),all:requests};
 const confirmed=requests.reduce((sum,r)=>sum+count(r.units_completed),0);
 const awaiting=connections.filter(connection=>!connection.donated_at&&states.active.some(request=>request.id===connection.request_id)).length;
 const remaining=states.active.reduce((sum,r)=>sum+count(r.units_remaining),0);
 const hasUnknownRemaining=states.active.some(r=>r.units_required==null||r.units_remaining==null);
 const visible=states[filter]||states.active;
 return <>
  <section className="rq-stats" aria-label="Your request summary">
   <Summary value={states.active.length} label="Active requests" hint="Still seeking donations"/>
   <Summary value={awaiting} label="Willing donors" hint="Coordinate & confirm receipt"/>
   <Summary value={confirmed} label="Donations confirmed" hint="Across all your requests"/>
   <Summary value={hasUnknownRemaining?'—':remaining} label="Donations still needed" hint={hasUnknownRemaining?'Some active targets are unspecified':'Across active requests'}/>
  </section>
  <section className="rq-request-list" aria-labelledby="rq-requests-heading">
   <div className="rq-section-heading"><div><h2 id="rq-requests-heading">Request history</h2><p>Every response and donation, in one place.</p></div><span className="rq-live-note"><i aria-hidden="true"/> Updates automatically</span></div>
   <div className="rq-filters" role="group" aria-label="Filter your requests">{[['active','Active'],['fulfilled','Target reached'],['closed','Closed'],['all','All requests']].map(([key,label])=><button type="button" key={key} aria-pressed={filter===key} onClick={()=>setFilter(key)}>{label}<span>{states[key].length}</span></button>)}</div>
   {visible.length?<div className="rq-cards">{visible.map(request=><RequesterRequestCard key={request.id} request={request} connections={connections.filter(c=>c.request_id===request.id)} busy={busy} action={action}/>)}</div>:<div className="rq-empty"><Icon name="heart"/><h3>{requests.length?'No requests in this view.':'Your first connection starts here.'}</h3><p>{requests.length?'Switch to another view to see your other requests.':'Create a request for yourself, a hospital, or a blood bank. We’ll look for matching donors within 10 km of the request location.'}</p>{!requests.length&&<Link className="rq-button rq-button-primary" href="/request">Create a blood request <Icon name="arrow"/></Link>}</div>}
  </section>
 </>;
}
function Summary({value,label,hint}){return <div className="rq-stat"><span>{label}</span><strong>{value}</strong><small>{hint}</small></div>}

export function RequesterRequestCard({request:r,connections=[],busy=false,action=async()=>false}){
 const [closing,setClosing]=useState(false);
 const state=requestState(r),fulfilled=state==='fulfilled';
 const awaiting=connections.filter(c=>!c.donated_at).length;
 async function close(){if(await action('close',{id:r.id}))setClosing(false);}
 return <article className="rq-card" aria-labelledby={'rq-request-'+r.id}>
  <div className="rq-card-top"><div className="rq-card-identity"><span className="rq-blood">{r.blood}</span><div><span className="rq-card-type">{requesterTypes[r.requester_type]||'Blood request'}</span><h3 id={'rq-request-'+r.id}>{r.hospital}</h3></div></div><span className={'rq-status rq-status-'+state}>{state==='active'&&<i aria-hidden="true"/>}{labels[state]}</span></div>
  <div className="rq-card-meta"><span><Icon name="pin"/>{r.locality}, {r.city}</span><span>{r.units_required==null?'Target not specified':`${r.units_required} ${Number(r.units_required)===1?'unit':'units'} requested`}</span><time dateTime={r.created_at||undefined}>Created {date(r.created_at)}</time></div>
  <DonationProgress required={r.units_required} completed={r.units_completed} remaining={r.units_remaining}/>
  <dl className="rq-match-summary"><div><dt>Matched donors</dt><dd>{count(r.matched_donors)}</dd></div><div><dt>In-app alerts delivered</dt><dd>{count(r.notified_donors??r.delivered_donors)}</dd></div><div><dt>Accepted offers</dt><dd>{count(r.accepted_donors??connections.length)}</dd></div></dl>
  {r.has_location===false&&r.status==='open'&&<p className="rq-inline-note">This older request has no search location. Create a new request with a location to find donors within 10 km.</p>}
  {r.phone&&<p className="rq-coordinator">Your coordinator number: <span>{r.phone}</span></p>}
  {connections.length?<details className="rq-connections">
   <summary><span><strong>Donor connections</strong><small>{connections.length} accepted {connections.length===1?'offer':'offers'}{awaiting>0?` · ${awaiting} not yet confirmed`:''}</small></span><span className="rq-expand-label">View donors <span aria-hidden="true">⌄</span></span></summary>
   <div className="rq-connection-body"><p className="rq-confirm-help">An accepted offer does not fill a unit. Confirm only after the hospital or blood centre receives the donation.</p><div className="rq-donor-list">{connections.map(connection=><div key={connection.id} className={'rq-donor'+(connection.donated_at?' rq-donor-confirmed':'')}>
    <span className="rq-donor-avatar" aria-hidden="true">{connection.name?.slice(0,1).toUpperCase()}</span>
    <div className="rq-donor-details"><strong>{connection.name}</strong><a href={'tel:'+connection.phone}>{connection.phone}</a><small>{connection.donated_at?`Receipt confirmed ${date(connection.donated_at)} · Counts as 1 unit`:'Willing to help · Arrange the donation directly'}</small></div>
    {connection.donated_at?<button type="button" className="rq-undo" disabled={busy} onClick={()=>action('donation',{id:connection.id,completed:false})} aria-label={'Undo donation confirmation for '+connection.name}>Undo confirmation</button>:r.status==='open'&&r.units_required!=null&&!fulfilled?<button type="button" className="rq-button rq-button-primary rq-confirm" disabled={busy} onClick={()=>action('donation',{id:connection.id,completed:true})} aria-label={'Confirm donation received from '+connection.name}>Confirm donation received</button>:<span className="rq-donor-status">{r.status==='closed'?'Request closed':fulfilled?'Target reached':'Target not specified'}</span>}
   </div>)}</div></div>
  </details>:<div className="rq-no-connections"><Icon name="heart"/><p>{state==='closed'?'No donor offers were accepted for this request.':count(r.matched_donors)>0?'Waiting for donors to respond. Accepted offers will appear here.':'No matching donors were found within 10 km when this request was created.'}</p></div>}
  {r.status==='open'&&<div className="rq-card-footer">{closing?<div className="rq-close-confirm"><p>Close this request? Donors will no longer be able to accept it.</p><div><button type="button" className="rq-button rq-button-primary" disabled={busy} onClick={close}>Yes, close request</button><button type="button" className="rq-button rq-button-quiet" disabled={busy} onClick={()=>setClosing(false)}>Keep it open</button></div></div>:<><span>{fulfilled?'You’ve reached this request’s donation target.':'Close this request when donors are no longer needed.'}</span><button type="button" className="rq-close-button" disabled={busy} onClick={()=>setClosing(true)}>Close request</button></>}</div>}
 </article>;
}
