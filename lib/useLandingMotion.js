'use client';

import {useEffect} from 'react';

const clamp=value=>Math.min(1,Math.max(0,value));

// Progressive enhancement: native scrolling, no per-frame React renders.
export default function useLandingMotion(rootRef){
 useEffect(()=>{
  const root=rootRef.current;
  if(!root)return;
  const preference=window.matchMedia('(prefers-reduced-motion: reduce)');
  const hero=root.querySelector('.story-hero');
  const journey=root.querySelector('.story-journey');
  const mapStage=root.querySelector('.story-map-stage');
  const secondNode=root.querySelector('.story-map-node-two');
  const beats=[...root.querySelectorAll('[data-story-step]')];
  const reveals=[...root.querySelectorAll('.story-reveal')];
  let observer,resizeObserver,frame=0,enabled=false,bounds;

  function measure(){
   const y=window.scrollY;
   const rect=element=>{const box=element.getBoundingClientRect();return {top:box.top+y,height:box.height};};
   // The fill is clipped vertically; the second node's anchor is the first thread's endpoint.
   const stageHeight=mapStage?.getBoundingClientRect().height||0;
   const firstThreadEnd=secondNode&&stageHeight>0?clamp(parseFloat(window.getComputedStyle(secondNode).top)/stageHeight):1;
   bounds={height:window.innerHeight,hero:hero?rect(hero):null,journey:journey?rect(journey):null,beats:beats.map(rect),firstThreadEnd};
  }
  function render(){
   frame=0;
   if(!enabled||!bounds)return;
   const y=window.scrollY,focus=y+bounds.height*.5;
   const heroProgress=bounds.hero?clamp((y-bounds.hero.top)/Math.max(1,bounds.hero.height*.9)):0;
   let progress=0,active=0;
   if(bounds.beats.length){
    const centers=bounds.beats.map(beat=>beat.top+beat.height*.5);
    progress=clamp((focus-centers[0])/Math.max(1,centers.at(-1)-centers[0]));
    for(let i=1;i<centers.length;i++)if(focus>=(centers[i-1]+centers[i])*.5)active=i;
   }
   root.style.setProperty('--hero-progress',heroProgress.toFixed(4));
   root.style.setProperty('--journey-progress',progress.toFixed(4));
   const firstThreadComplete=String(progress>=bounds.firstThreadEnd);
   if(root.dataset.firstThreadComplete!==firstThreadComplete)root.dataset.firstThreadComplete=firstThreadComplete;
   const step=String(active);
   if(root.dataset.activeStep!==step)root.dataset.activeStep=step;
  }
  function schedule(){if(enabled&&!frame)frame=window.requestAnimationFrame(render);}
  function resize(){if(enabled){measure();schedule();}}
  function showFocused(event){const reveal=event.target.closest?.('.story-reveal');if(reveal&&root.contains(reveal)){reveal.classList.add('is-in-view');observer?.unobserve(reveal);}}
  function stop(){
   enabled=false;
   if(frame)window.cancelAnimationFrame(frame);
   frame=0;observer?.disconnect();resizeObserver?.disconnect();
   window.removeEventListener('scroll',schedule);
   window.removeEventListener('resize',resize);
   window.removeEventListener('pageshow',resize);
   root.removeEventListener('focusin',showFocused);
   delete root.dataset.motion;delete root.dataset.activeStep;delete root.dataset.firstThreadComplete;
   root.style.removeProperty('--hero-progress');root.style.removeProperty('--journey-progress');
  }
  function start(){
   stop();
   if(preference.matches)return;
   enabled=true;
   try{
    measure();
    if('IntersectionObserver' in window){
     observer=new IntersectionObserver(entries=>{for(const entry of entries){if(entry.isIntersecting){entry.target.classList.add('is-in-view');observer.unobserve(entry.target);}}},{threshold:.12,rootMargin:'0px 0px -7% 0px'});
     // Content already on screen stays visible when hydration enables motion.
     for(const reveal of reveals){const rect=reveal.getBoundingClientRect();if(rect.top<window.innerHeight&&rect.bottom>0)reveal.classList.add('is-in-view');else observer.observe(reveal);}
    }else reveals.forEach(reveal=>reveal.classList.add('is-in-view'));
    render();
    root.dataset.motion='ready';
    window.addEventListener('scroll',schedule,{passive:true});
    window.addEventListener('resize',resize,{passive:true});
    window.addEventListener('pageshow',resize);
    root.addEventListener('focusin',showFocused);
    if('ResizeObserver' in window){resizeObserver=new ResizeObserver(resize);resizeObserver.observe(root);}
   }catch{stop();}
  }
  start();
  preference.addEventListener('change',start);
  return()=>{stop();preference.removeEventListener('change',start);};
 },[rootRef]);
}
