'use client';
import Link from 'next/link';
export default function RequesterError({reset}){return <div className="rq-route-loading"><section className="rq-empty" role="alert"><h1>Let’s reconnect.</h1><p>We couldn’t open your requester dashboard. Please try again.</p><button type="button" className="rq-button rq-button-primary" onClick={reset}>Try again</button><Link className="rq-error-home" href="/">Back to home</Link></section></div>;}
