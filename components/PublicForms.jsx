'use client';

import {useEffect,useRef,useState} from 'react';
import LoadingState from './LoadingState.jsx';
import LocationPicker from './LocationPicker.jsx';
import {groups,requesterTypes,validateFields} from '../lib/validation.mjs';

function Icon({name,...props}){
 const paths={
  arrow:<><path d="M5 12h14M13 6l6 6-6 6"/></>,
  back:<><path d="M19 12H5m6-6-6 6 6 6"/></>,
  lock:<><rect x="5" y="10" width="14" height="11" rx="3"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"/></>,
  heart:<path d="M20.4 4.6a5.5 5.5 0 0 0-7.8 0L12 5.2l-.6-.6a5.5 5.5 0 0 0-7.8 7.8L12 21l8.4-8.6a5.5 5.5 0 0 0 0-7.8Z"/>,
  pin:<><path d="M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="2.5"/></>,
  check:<><circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/></>,
  eye:<><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></>,
  eyeOff:<><path d="m3 3 18 18M10.6 5.1 12 5c6.5 0 10 7 10 7a22 22 0 0 1-3.1 3.8M6.1 6.1A22 22 0 0 0 2 12s3.5 7 10 7a10 10 0 0 0 5.9-1.9M10 10a3 3 0 0 0 4 4"/></>,
 };
 return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" {...props}>{paths[name]||paths.heart}</svg>;
}

function ConnectionIllustration(){
 return <div className="bl-form-illustration" aria-hidden="true">
  <svg viewBox="0 0 360 205" fill="none" focusable="false">
   <circle cx="180" cy="102" r="94" stroke="currentColor" opacity=".11"/>
   <circle cx="180" cy="102" r="66" stroke="currentColor" opacity=".14"/>
   <path d="M48 127C96 127 98 61 146 61s63 78 111 78 52-39 64-39" stroke="currentColor" strokeWidth="1.5" opacity=".45"/>
   <path d="M48 127C96 127 98 61 146 61s63 78 111 78 52-39 64-39" stroke="currentColor" strokeWidth="1.5" strokeDasharray="3 7" opacity=".55"/>
   <circle cx="55" cy="124" r="27" fill="var(--surface)" stroke="var(--line)"/>
   <g transform="translate(43 112)" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M20.4 4.6a5.5 5.5 0 0 0-7.8 0L12 5.2l-.6-.6a5.5 5.5 0 0 0-7.8 7.8L12 21l8.4-8.6a5.5 5.5 0 0 0 0-7.8Z"/></g>
   <circle cx="180" cy="81" r="37" fill="var(--burgundy)"/>
   <path d="M180 60c-4 7-14 16-14 25a14 14 0 0 0 28 0c0-9-10-18-14-25Z" fill="var(--surface)"/>
   <path d="M172 84h5l2-4 3 9 2-5h5" stroke="var(--burgundy)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
   <circle cx="300" cy="112" r="27" fill="var(--surface)" stroke="var(--line)"/>
   <g transform="translate(288 100)" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="2.5"/></g>
   <circle cx="124" cy="150" r="3" fill="var(--sage)"/><circle cx="242" cy="40" r="3" fill="var(--sage)"/>
  </svg>
  <span>A COMMUNITY, CONNECTED.</span>
 </div>;
}

const content={
 donor:{eyebrow:'BECOME A DONOR',title:<>Be there for<br/>{' '}<em>your community.</em></>,description:'Set up your profile. Choose when you’re available and which requests you respond to.',panel:'Create your donor account',intro:'A few details today. A chance to help tomorrow.',label:'YOUR DONOR ACCOUNT',points:[['lock','Private from the start','Your name and number are shared only when you accept a request.'],['heart','Always your choice','Pause alerts or respond when you feel ready to help.']]},
 request:{eyebrow:'FIND A DONOR',title:<>A connection<br/>{' '}<em>closer to home.</em></>,description:'Request blood as an individual, a hospital or a blood bank. Reach willing donors within 10 km of your request location.',panel:'Find a willing donor',intro:'Tell us who is requesting and how many units are needed.',label:'BLOOD REQUEST',points:[['pin','Local, relevant requests','Matched by blood group within 10 km of your request location.'],['lock','A private connection','Your request stays off the public landing page.']]},
 signin:{eyebrow:'YOUR DONOR SPACE',title:<>Good to have<br/>{' '}<em>you back.</em></>,description:'Your community is here. Sign in to view matching requests and manage your availability.',panel:'Sign in to BloodLink',intro:'Enter the email and password you registered with.',label:'PRIVATE DONOR SIGN IN',points:[]},
 requester:{eyebrow:'YOUR REQUESTER SPACE',title:<>A little support.<br/>{' '}<em>When it matters.</em></>,description:'Create one account to request blood as an individual, hospital or blood bank, and keep track of every connection.',panel:'Create your requester account',intro:'Start with your account. Add the blood group, units and location when you create a request.',label:'PRIVATE REQUESTER ACCOUNT',points:[['check','Keep track in one place','See your requests, donor responses and confirmed donations.'],['lock','Your requests stay private','Only matching nearby donors receive alerts.']]},
};
const firstStepFields={donor:['name','email','phone','password','confirmPassword'],request:['requester_type','phone','hospital','blood','units_required']};

export default function PublicForms({kind,accountRole='donor',ready,busy,errors={},error,loadError,onSubmit,onNavigate}){
 const [location,setLocation]=useState(null),[locating,setLocating]=useState(false);
 const [step,setStep]=useState(0),[stepErrors,setStepErrors]=useState({}),[focusTarget,setFocusTarget]=useState(null);
 const formRef=useRef(null);
 const twoSteps=kind==='donor'||kind==='request';
 useEffect(()=>{setLocation(null);setLocating(false);setStep(0);setStepErrors({});setFocusTarget(null)},[kind]);
 function revealErrors(nextErrors){
  const name=Array.from(formRef.current?.elements||[]).find(input=>nextErrors[input.name]&&input.type!=='hidden')?.name||Object.keys(nextErrors)[0];
  if(!name)return;
  if(twoSteps)setStep(firstStepFields[kind].includes(name)?0:1);
  setFocusTarget(name);
 }
 useEffect(()=>{if(Object.keys(errors).length){setStepErrors({});revealErrors(errors)}},[errors,kind]);
 useEffect(()=>{
  if(!focusTarget)return;
  Array.from(formRef.current?.elements||[]).find(input=>input.name===focusTarget&&input.type!=='hidden')?.focus();
  setFocusTarget(null);
 },[step,focusTarget]);
 const requesterAuth=accountRole==='requester';
 const copy=kind==='signin'&&requesterAuth?{...content.signin,eyebrow:'YOUR REQUESTER SPACE',description:'Sign in to track your blood requests, coordinate with willing donors and confirm received donations.',label:'PRIVATE REQUESTER SIGN IN'}:content[kind];
 const signup=kind==='donor'||kind==='requester';
 const shownErrors={...errors,...stepErrors};
 const errorFor=name=>shownErrors[name];
 const stepError=Object.values(stepErrors).some(Boolean)?'Please check the highlighted fields before continuing.':'';
 const prefix='bl-'+kind+'-';
 function submit(event){
  if(twoSteps&&step===0){
   event.preventDefault();
   const data=Object.fromEntries(new FormData(event.currentTarget));
   const checked=validateFields(data,firstStepFields[kind].filter(name=>name!=='confirmPassword'));
   if(kind==='donor'&&data.password!==data.confirmPassword)checked.confirmPassword='Your passwords do not match.';
   setStepErrors(checked);
   if(Object.keys(checked).length){revealErrors(checked);return;}
   setStep(1);setFocusTarget(kind==='donor'?'blood':'city');return;
  }
  return onSubmit(event,signup?'auth/signup':kind==='signin'?'auth/signin':'requests');
 }
 function field(name,label,props={}){
  const {hint,full,...input}=props;
  return <Field key={name} id={prefix+name} label={label} hint={hint} error={errorFor(name)} full={full}>
   <input id={prefix+name} name={name} required aria-invalid={!!errorFor(name)} aria-describedby={describedBy(prefix+name,hint,errorFor(name))} {...input}/>
  </Field>;
 }
 const blood=<Field id={prefix+'blood'} label={kind==='request'?'Blood group required':'Blood group'} error={errorFor('blood')}>
  <select id={prefix+'blood'} name="blood" required defaultValue="" aria-invalid={!!errorFor('blood')} aria-describedby={describedBy(prefix+'blood',null,errorFor('blood'))}><option value="" disabled>Select blood group</option>{groups.map(group=><option key={group}>{group}</option>)}</select>
 </Field>;
 const phone=<Phone id={prefix+'phone'} label={kind==='request'?'Coordinator’s contact number':'Contact number'} error={errorFor('phone')}/>;
 return <section className={'bl-form-page bl-form-page--'+kind} aria-labelledby={prefix+'title'}>
  <button type="button" className="bl-form-back" onClick={()=>onNavigate(kind==='request'?'requester':'home')}><Icon name="back"/> {kind==='request'?'Back to your dashboard':'Back to home'}</button>
  <div className="bl-form-layout">
   <div className="bl-form-story">
    <div className="bl-form-eyebrow"><span/> {copy.eyebrow}</div>
    <h1 className="bl-form-heading" id={prefix+'title'}>{copy.title}</h1>
    <p className="bl-form-description">{copy.description}</p>
    <ConnectionIllustration/>
    {copy.points.length>0&&<ul className="bl-form-points">{copy.points.map(([icon,title,text])=><li key={title}><span className="bl-form-point-icon"><Icon name={icon}/></span><div><strong>{title}</strong><p>{text}</p></div></li>)}</ul>}
    {kind==='signin'?<div className="bl-form-security"><Icon name="lock"/><p>{requesterAuth?'A private space for your requests, donor connections and donation progress.':'A private space for your profile, your availability, and your next connection.'}</p></div>:<p className="bl-form-care-note">{kind==='request'||kind==='requester'?'Keep coordinating with your hospital. A donor response does not confirm blood availability.':'Blood centres assess donor eligibility and compatibility before a donation.'}</p>}
    {kind==='request'&&<a className="bl-form-resource" href="https://www.eraktkosh.mohfw.gov.in/BLDAHIMS/bloodbank/stockAvailability.cnt" target="_blank" rel="noreferrer">Check blood-bank stock on eRaktKosh <Icon name="arrow"/></a>}
   </div>
   <div className="bl-form-panel">
    <div className="bl-form-panel-top"><span className="bl-form-step-label">{copy.label}</span><span className="bl-form-panel-mark"><Icon name={kind==='signin'?'lock':kind==='request'?'pin':'heart'}/></span></div>
    <div className="bl-form-panel-heading"><h2>{copy.panel}</h2><p>{copy.intro}</p></div>
    {kind!=='request'&&<div className="bl-auth-choice" role="group" aria-label={signup?'Choose account type':'Choose sign-in workspace'}><button type="button" aria-pressed={!requesterAuth} disabled={busy} onClick={()=>onNavigate('donorAuth')}>I’m a donor</button><button type="button" aria-pressed={requesterAuth} disabled={busy} onClick={()=>onNavigate('requesterAuth')}>I need blood</button></div>}
    {twoSteps&&<ol className="bl-form-progress" aria-label="Form progress">{(kind==='donor'?['Account','Donor details']:['Requirement','Location']).map((label,index)=><li key={label} aria-current={step===index?'step':undefined}><span aria-hidden="true">{index+1}</span><span>{label}</span></li>)}</ol>}
    {!ready&&!error&&!loadError&&<LoadingState compact title="Getting things ready" message="Checking your secure connection…"/>}
    <form ref={formRef} className="bl-entry-form" noValidate onSubmit={submit} aria-busy={busy||locating} onReset={()=>{setLocation(null);setStep(0);setStepErrors({})}} onInput={event=>{const name=event.target.name;if(name&&shownErrors[name])setStepErrors(previous=>({...previous,[name]:''}));}}>
     {kind==='requester'&&<>
      <FormSection number="01" title="Your account details">
       {field('name','Your name',{autoComplete:'name',minLength:2,maxLength:100,placeholder:'Your full name',hint:'For a hospital or blood bank, use the coordinator’s name.',full:true})}
       {field('email','Email address',{type:'email',autoComplete:'email',autoCapitalize:'none',spellCheck:false,maxLength:254,placeholder:'you@example.com',full:true})}
      </FormSection>
      <FormSection number="02" title="Make your account secure">
       <Password id={prefix+'password'} label="Create password" name="password" autoComplete="new-password" minLength={6} hintId={prefix+'password-rules'} error={errorFor('password')}/>
       <Password id={prefix+'confirmPassword'} label="Confirm password" name="confirmPassword" autoComplete="new-password" minLength={6} error={errorFor('confirmPassword')}/>
       <p className="bl-form-hint bl-form-span-full" id={prefix+'password-rules'}>Use at least 6 characters and one special character, such as !, @ or #.</p>
      </FormSection>
     </>}
     {kind==='donor'&&<>
      <FormSection number="01" title="A little about you" hidden={step!==0}>
       {field('name','Full name',{autoComplete:'name',minLength:2,maxLength:100,placeholder:'Your full name',full:true})}
       {field('email','Email address',{type:'email',autoComplete:'email',autoCapitalize:'none',spellCheck:false,maxLength:254,placeholder:'you@example.com',hint:'You’ll use this to sign in.'})}
       {phone}
      </FormSection>
      <FormSection number="02" title="Make your account secure" hidden={step!==0}>
       <Password id={prefix+'password'} label="Create password" name="password" autoComplete="new-password" minLength={6} hintId={prefix+'password-rules'} error={errorFor('password')}/>
       <Password id={prefix+'confirmPassword'} label="Confirm password" name="confirmPassword" autoComplete="new-password" minLength={6} error={errorFor('confirmPassword')}/>
       <p className="bl-form-hint bl-form-span-full" id={prefix+'password-rules'}>Use at least 6 characters and one special character, such as !, @ or #.</p>
      </FormSection>
      <FormSection number="03" layout="location" title="Where you can help" description="Use the city and locality where you’re available to donate." hidden={step!==1}>
       {blood}
       {field('city','City',{autoComplete:'address-level2',minLength:2,maxLength:100,placeholder:'e.g. Pune'})}
       {field('locality','Locality',{minLength:2,maxLength:100,placeholder:'e.g. Kothrud'})}
      <div className="bl-form-span-full"><LocationPicker key={kind} id={prefix+'location'} value={location} onChange={setLocation} onBusyChange={setLocating} error={errorFor('location')} disabled={busy} description="Nearby donor alerts start after you add a location. You can also add it later in Settings."/></div>
      </FormSection>
      <div hidden={step!==1}><label className="bl-form-consent" htmlFor={prefix+'consent'}><input id={prefix+'consent'} type="checkbox" name="consent" required aria-invalid={!!errorFor('consent')} aria-describedby={errorFor('consent')?prefix+'consent-error':undefined}/><span>I agree to receive donor alerts. Share my name and number with a requester only after I accept.</span></label><FieldError id={prefix+'consent-error'} message={errorFor('consent')}/></div>
     </>}
     {kind==='request'&&<>
      <FormSection number="01" title="About this request" hidden={step!==0}>
       <Field id={prefix+'requester_type'} label="Requesting as" error={errorFor('requester_type')}>
        <select id={prefix+'requester_type'} name="requester_type" required defaultValue="individual" aria-invalid={!!errorFor('requester_type')} aria-describedby={describedBy(prefix+'requester_type',null,errorFor('requester_type'))}>{Object.entries(requesterTypes).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select>
       </Field>
       {phone}
       {field('hospital','Hospital / blood bank name',{minLength:2,maxLength:150,placeholder:'Facility where the blood is needed',hint:'For an individual, enter the hospital handling the request.',full:true})}
       {blood}
       {field('units_required','Units needed',{type:'number',inputMode:'numeric',min:1,max:2147483647,step:1,placeholder:'e.g. 2',hint:'For progress tracking, 1 requester-confirmed donation counts as 1 unit toward this target.'})}
      </FormSection>
      <FormSection number="02" title="Where is blood needed?" description="Enter the facility’s city and locality, then add the location for your nearby donor search." hidden={step!==1}>
       {field('city','City',{minLength:2,maxLength:100,placeholder:'e.g. Pune'})}
       {field('locality','Locality',{minLength:2,maxLength:100,placeholder:'e.g. Kothrud'})}
      <div className="bl-form-span-full"><LocationPicker key={kind} id={prefix+'location'} value={location} onChange={setLocation} onBusyChange={setLocating} error={errorFor('location')} required disabled={busy} description="Add a location as the search centre. Only matching donors within 10 km of this point will be notified."/></div>
      </FormSection>
     </>}
     {kind==='signin'&&<div className="bl-form-grid">
      {field('email','Email address',{type:'email',autoComplete:'username',autoCapitalize:'none',spellCheck:false,maxLength:254,placeholder:'you@example.com',full:true})}
      <Password id={prefix+'password'} label="Password" name="password" autoComplete="current-password" full error={errorFor('password')}/>
     </div>}
     {(error||stepError)&&<div className="bl-form-feedback" role="alert">{error||stepError}</div>}
     <div className={'bl-form-step-actions'+(twoSteps&&step===1?' bl-form-step-actions--with-back':'')}>
      {twoSteps&&step===1&&<button className="bl-form-step-back" type="button" disabled={busy||locating} onClick={()=>{setStep(0);setFocusTarget(firstStepFields[kind][0]);}}><Icon name="back"/> Back</button>}
      <button className="bl-form-submit" type="submit" disabled={busy||locating||!ready}><span>{twoSteps&&step===0?(kind==='donor'?'Continue to donor details':'Continue to location'):busy?(signup?'Creating your account…':kind==='signin'?'Signing you in…':'Finding your connection…'):(kind==='donor'?'Create donor account':kind==='requester'?'Create requester account':kind==='signin'?'Sign in':'Find matching donors')}</span><Icon name="arrow"/></button>
     </div>
     <div className="bl-form-submit-note"><Icon name={kind==='request'?'check':'lock'}/><span>{kind==='request'?'Please leave out patient names, diagnoses and medical documents.':requesterAuth?'Your requests and donor connections stay private.':kind==='signin'?'Your profile and donor activity stay private.':'Your contact details stay private until you accept.'}</span></div>
    </form>
    {kind==='request'&&<p className="bl-form-panel-care">Keep coordinating with your hospital. A donor response does not confirm blood availability.</p>}
    {kind!=='request'&&<p className="bl-form-alternate">{signup?'Already part of BloodLink?':'New to the community?'} <button type="button" className="bl-form-text-button" onClick={()=>onNavigate(signup?'signin':'signup')}>{signup?'Sign in':requesterAuth?'Create requester account':'Become a donor'} <span aria-hidden="true">↗</span></button>{kind==='signin'&&<small className="bl-auth-shared-note">Already have a BloodLink account? Use the same email and password to sign in.</small>}</p>}
    {kind==='request'&&<p className="bl-form-alternate">Your requests are saved to your account. <button type="button" className="bl-form-text-button" onClick={()=>onNavigate('requester')}>View your dashboard <span aria-hidden="true">↗</span></button></p>}
   </div>
  </div>
 </section>;
}

function FormSection({number,title,description,children,layout,hidden=false}){
 return <fieldset className={"bl-form-section"+(layout?" bl-form-section--"+layout:"")} hidden={hidden}><legend><span className="bl-form-section-number" aria-hidden="true">{number}</span> {title}</legend>{description&&<p className="bl-form-section-description">{description}</p>}<div className="bl-form-grid">{children}</div></fieldset>;
}
function describedBy(id,hint,error){return [hint?id+'-hint':null,error?id+'-error':null].filter(Boolean).join(' ')||undefined;}
function Field({id,label,hint,error,full,children}){
 return <div className={'bl-form-field'+(full?' bl-form-span-full':'')}><label className="bl-form-label" htmlFor={id}>{label}</label>{children}{hint&&<small className="bl-form-hint" id={id+'-hint'}>{hint}</small>}<FieldError id={id+'-error'} message={error}/></div>;
}
function FieldError({id,message}){return message?<small id={id} className="bl-form-field-error">{message}</small>:null;}
function Phone({id,label,error}){
 const [localError,setLocalError]=useState('');const hint='10 digits. No country code or spaces.';
 return <Field id={id} label={label} hint={hint} error={localError||error}>
  <input id={id} name="phone" type="tel" inputMode="numeric" autoComplete="tel-national" required minLength={10} maxLength={10} pattern="[0-9]{10}" placeholder="10-digit mobile number" aria-invalid={!!(localError||error)} aria-describedby={describedBy(id,hint,localError||error)} onChange={event=>setLocalError(event.target.value&&!/^[0-9]*$/.test(event.target.value)?'Use digits only, without spaces or a country code.':'')} onPaste={event=>{const input=event.currentTarget,paste=event.clipboardData.getData('text'),candidate=input.value.slice(0,input.selectionStart??0)+paste+input.value.slice(input.selectionEnd??input.value.length);if(!/^[0-9]{0,10}$/.test(candidate)){event.preventDefault();setLocalError('Enter exactly 10 digits, without a country code.');}}}/>
 </Field>;
}
function Password({id,label,name,autoComplete,minLength,hintId,error,full}){
 const [visible,show]=useState(false);
 return <Field id={id} label={label} error={error} full={full}><span className="bl-form-password"><input id={id} type={visible?'text':'password'} name={name} autoComplete={autoComplete} minLength={minLength} maxLength={128} required placeholder={name==='confirmPassword'?'Repeat your password':minLength?'Create a password':'Enter your password'} aria-invalid={!!error} aria-describedby={[hintId,describedBy(id,null,error)].filter(Boolean).join(' ')||undefined}/><button className="bl-form-password-toggle" type="button" aria-label={(visible?'Hide ':'Show ')+label.toLowerCase()} aria-pressed={visible} onClick={()=>show(!visible)}><Icon name={visible?'eyeOff':'eye'}/></button></span></Field>;
}
