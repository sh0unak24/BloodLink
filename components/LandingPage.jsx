'use client';

import {useRef} from 'react';
import useLandingMotion from '../lib/useLandingMotion.js';

const steps=[
 {number:'01',label:'A LITTLE WILLINGNESS',title:'It starts with you.',text:'Your blood group. Your locality. Your willingness to help. Create a donor profile and choose when you are available.',note:'A small first step. A place in your community.',symbol:'♡'},
 {number:'02',label:'A LOCAL CONNECTION',title:'The right request finds you.',text:'When a request matches your blood group within 10 km of your saved location, an in-app alert brings it to your private donor space.',note:'A relevant request, without a public directory.',symbol:'⌾'},
 {number:'03',label:'ALWAYS YOUR CHOICE',title:'You choose to reach out.',text:'Accept when you can help. Only then are your name and contact number shared with the requester to arrange a blood-centre visit.',note:'Consent comes before every introduction.',symbol:'↗'}
];

function ConnectionRoute(){
 return <svg viewBox="0 0 360 470" fill="none" preserveAspectRatio="none" aria-hidden="true"><path d="M77 78 C77 165 281 141 281 235 S77 314 77 402"/></svg>;
}

export default function LandingPage({counts,ready,onNavigate}){
 const root=useRef(null);
 useLandingMotion(root);
 return <div className="landing-story" ref={root}>
  <section className="story-hero" aria-labelledby="story-title">
   <div className="story-hero-copy">
    <div className="story-eyebrow story-reveal"><span/> PEOPLE HELPING PEOPLE</div>
    <h1 id="story-title" className="story-reveal" data-reveal-order="1"><span>A small act.</span><span>An extraordinary</span><em>connection.</em></h1>
    <p className="story-hero-description story-reveal" data-reveal-order="2">When someone needs a blood donor, the right connection matters. Be there for your community, one request at a time.</p>
    <div className="story-actions story-reveal" data-reveal-order="3"><button className="primary" onClick={()=>onNavigate('donor')}>I want to donate <span aria-hidden="true">↗</span></button><button className="outline" onClick={()=>onNavigate('request')}>I’m looking for a donor <span aria-hidden="true">→</span></button></div>
    <div className="story-trust story-reveal" data-reveal-order="4"><span>◈ Consent first</span><span>⌾ Local connections</span><span>♡ Voluntary giving</span></div>
   </div>
   <div className="story-orbit-wrap">
    <div className="story-orbit" aria-hidden="true">
     <div className="story-orbit-grid"/>
     <span className="story-art-label">DIFFERENT PEOPLE. ONE SHARED PURPOSE.</span>
     <div className="story-orbit-ring story-ring-outer"/><div className="story-orbit-ring story-ring-middle"/><div className="story-orbit-ring story-ring-inner"/>
     <svg className="story-orbit-lines" viewBox="0 0 500 500" fill="none"><path d="M105 120 Q245 190 395 160 M100 335 Q250 245 385 360 M105 120 Q215 240 385 360 M100 335 Q225 290 395 160"/></svg>
     <div className="story-heart-disc"><span>♥</span><i/></div>
     <div className="story-blood-card story-blood-a">A<sup>+</sup></div><div className="story-blood-card story-blood-o">O<sup>−</sup></div><div className="story-blood-card story-blood-b">B<sup>+</sup></div><div className="story-blood-card story-blood-ab">AB<sup>+</sup></div>
     <div className="story-orbit-caption"><span>✦</span> A community, connected.</div>
    </div>
    <span className="story-art-index" aria-hidden="true">01 / THE POSSIBILITY OF A CONNECTION</span>
   </div>
   <a className="story-scroll-cue" href="#connection-story"><span className="story-scroll-track" aria-hidden="true"><i/></span><span>EVERY CONNECTION HAS A BEGINNING</span><span aria-hidden="true">↓</span></a>
  </section>

  <section className="story-community" aria-label="Community activity">
   <div className="story-community-intro story-reveal"><span className="story-eyebrow">GROWING TOGETHER</span><h2>Every connection<br/>starts with someone.</h2></div>
   {[[counts?.donors,'Available donors'],[counts?.requests,'Open requests'],[counts?.connections,'Accepted connections']].map(([value,label],index)=><div className="story-metric story-reveal" data-reveal-order={index+1} key={label}><strong>{ready?String(value??0).padStart(2,'0'):'—'}<span aria-hidden="true">↗</span></strong><span>{label}</span></div>)}
  </section>

  <section id="connection-story" className="story-journey" aria-labelledby="story-journey-title">
   <div className="story-journey-heading story-reveal"><div><div className="story-eyebrow">A CONNECTION, ONE STEP AT A TIME</div><h2 id="story-journey-title">A little willingness.<br/><em>A meaningful connection.</em></h2></div><p>No grand gestures.<br/>Just people showing up for people.</p></div>
   <div className="story-journey-grid">
    <div className="story-map" aria-hidden="true">
     <div className="story-map-topline"><span>THE PATH BETWEEN US</span><span>01 — 03</span></div>
     <div className="story-map-stage">
      <div className="story-map-grid"/>
      <div className="story-map-route story-map-route-base"><ConnectionRoute/></div><div className="story-map-route story-map-route-fill"><ConnectionRoute/></div>
      <div className="story-map-node story-map-node-one"><span>♡</span><small>A WILLING DONOR</small></div>
      <div className="story-map-node story-map-node-two"><span>⌾</span><small>A LOCAL REQUEST</small></div>
      <div className="story-map-node story-map-node-three"><span>↗</span><small>A PERSONAL CHOICE</small></div>
      <span className="story-map-aside">Closer than<br/>you think.</span>
     </div>
     <div className="story-map-foot"><span className="story-map-live-dot"/> Built around people. Designed with care.</div>
    </div>
    <div className="story-beats">
     {steps.map((step,index)=><article className="story-beat" data-story-step={index} key={step.number}>
      <div className="story-beat-inner story-reveal"><div className="story-beat-label"><span className="story-beat-number">{step.number}</span><span>{step.label}</span><span className="story-beat-symbol" aria-hidden="true">{step.symbol}</span></div><h3>{step.title}</h3><p>{step.text}</p><div className="story-beat-note"><span aria-hidden="true">—</span> {step.note}</div></div>
     </article>)}
    </div>
   </div>
  </section>

  <section className="story-privacy story-reveal" aria-labelledby="story-privacy-title">
   <div className="story-privacy-seal" aria-hidden="true"><span>◈</span><i>YOUR CHOICE<br/>AT EVERY STEP</i></div>
   <div className="story-privacy-copy"><div className="story-eyebrow">GENEROUS BY NATURE. PRIVATE BY DESIGN.</div><h2 id="story-privacy-title">Your generosity.<br/><em>Your choice. Your privacy.</em></h2><p>No public donor directory. No public patient requests. Contact details are shared with the requester only when a donor accepts.</p><button className="story-privacy-button" onClick={()=>onNavigate('donor')}>Be someone’s next connection <span aria-hidden="true">↗</span></button></div>
   <span className="story-privacy-line" aria-hidden="true"/>
  </section>
  <p className="story-care-note"><span aria-hidden="true">♡</span> BloodLink connects willing people. Blood centres assess donor eligibility and compatibility.</p>
 </div>;
}
