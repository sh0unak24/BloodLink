'use client';
export default function DashboardError({reset}){return <main className="workspace-loading"><h1>Your dashboard is temporarily unavailable.</h1><p>Please check your connection and try again.</p><button className="workspace-retry" onClick={reset}>Try again</button></main>}
