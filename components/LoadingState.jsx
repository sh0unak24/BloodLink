// Shared by public forms and the private workspace. No artificial delay.
export default function LoadingState({title='A little moment of care.',message='Getting things ready for you…',compact=false,skeleton=false,className=''}){
 return <div className={`bl-loading ${compact?'bl-loading-compact':'bl-loading-card'} ${className}`} role="status" aria-live="polite" aria-atomic="true">
  <div className="bl-loading-mark" aria-hidden="true">
   <span className="bl-loading-orbit"/>
   <svg className="bl-loading-drop" viewBox="0 0 48 58" fill="none">
    <path d="M24 3C20 11 6 24 6 36a18 18 0 0 0 36 0C42 24 28 11 24 3Z" fill="currentColor"/>
    <path d="M12 35h7l3-6 4 13 3-7h7" stroke="var(--beige)" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round"/>
   </svg>
  </div>
  <div className="bl-loading-copy">
   {!compact&&<span className="bl-loading-eyebrow" aria-hidden="true">BLOODLINK · CONNECTING WITH CARE</span>}
   {compact?<span className="bl-loading-label">{title}</span>:<h2>{title}</h2>}
   {message&&<p>{message}</p>}
  </div>
  {!compact&&<div className="bl-loading-progress" aria-hidden="true"><span/></div>}
  {skeleton&&!compact&&<div className="bl-loading-skeleton" aria-hidden="true"><span/><span/><span/></div>}
 </div>;
}
