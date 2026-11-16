import PublicSite from '../../components/PublicSite.jsx';
export const metadata={title:'Sign in | BloodLink'};
export default async function Page({searchParams}){const query=await searchParams;return <PublicSite initialView="signin" accountRole={query.role==='requester'?'requester':'donor'} afterAuth={query.next==='request'?'request':''}/>}
