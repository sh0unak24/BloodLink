import PublicSite from '../../components/PublicSite.jsx';
export const metadata={title:'Create your account | BloodLink'};
export default async function Page({searchParams}){const query=await searchParams;return <PublicSite initialView="donor" accountRole={query.role==='requester'?'requester':'donor'} afterAuth={query.next==='request'?'request':''}/>}
