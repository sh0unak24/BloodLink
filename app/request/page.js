import PublicSite from '../../components/PublicSite.jsx';
import {cookies} from 'next/headers';
import {redirect} from 'next/navigation';
import {authenticatedAccount} from '../../lib/auth.mjs';
import {db} from '../../lib/db.mjs';
export const dynamic='force-dynamic';
export const metadata={title:'New blood request | BloodLink',robots:{index:false,follow:false}};
export default async function Page(){const store=await cookies();const account=await authenticatedAccount({headers:new Headers({cookie:store.toString()})},await db());if(!account)redirect('/signin?role=requester&next=request');return <PublicSite initialView="request"/>}
