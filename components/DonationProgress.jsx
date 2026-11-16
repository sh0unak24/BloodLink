export default function DonationProgress({required,completed,remaining,compact=false}){
 const target=Number(required);
 const hasTarget=required!=null&&required!==''&&Number.isSafeInteger(target)&&target>0;
 if(!hasTarget)return <div className="bl-donation-progress bl-donation-progress-unknown"><p>Donation target not specified</p></div>;
 if(completed===null)return <div className="bl-donation-progress bl-donation-progress-unknown"><p>Live progress is available for matching requests within 10 km of your saved location.</p></div>;
 const parsedCompleted=Number(completed);
 const confirmed=Number.isSafeInteger(parsedCompleted)&&parsedCompleted>=0?parsedCompleted:0;
 const parsedRemaining=Number(remaining);
 const needed=remaining!=null&&remaining!==''&&Number.isSafeInteger(parsedRemaining)&&parsedRemaining>=0?parsedRemaining:Math.max(0,target-confirmed);
 const fulfilled=needed===0;
 return <div className={'bl-donation-progress'+(compact?' bl-donation-progress-compact':'')+(fulfilled?' bl-donation-progress-complete':'')}>
  <div className="bl-donation-progress-counts"><strong>{confirmed} of {target} donations confirmed</strong><span>{fulfilled?'Donation target reached':`${needed} ${needed===1?'donation':'donations'} still needed`}</span></div>
  <div className="bl-donation-progress-track" role="progressbar" aria-label="Confirmed donations" aria-valuemin={0} aria-valuemax={target} aria-valuenow={Math.min(target,confirmed)} aria-valuetext={`${confirmed} of ${target} donations confirmed; ${needed} still needed`}><span aria-hidden="true" style={{width:`${Math.min(100,Math.max(0,confirmed/target*100))}%`}}/></div>
  <p className="bl-donation-progress-note">For this request, 1 confirmed donation counts as 1 unit.</p>
  {!compact&&<p className="bl-donation-progress-note">The requester confirms receipt. A blood centre handles collection and screening.</p>}
 </div>;
}
