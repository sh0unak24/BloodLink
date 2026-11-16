import {cookies} from 'next/headers';
import AccountProvider from '../../components/AccountProvider.jsx';
import {redirect} from 'next/navigation';
import {db} from '../../lib/db.mjs';
import {authenticatedAccount} from '../../lib/auth.mjs';
export const dynamic='force-dynamic';
export const metadata={title:'Donor dashboard | BloodLink',robots:{index:false,follow:false}};
export default async function DashboardLayout({children}){
 const cookieStore=await cookies();
 const req={headers:new Headers({cookie:cookieStore.toString()})};
 const account=await authenticatedAccount(req,await db());
 if(!account)redirect('/signin');
 if(account.role==='requester')redirect('/requester');
 return <AccountProvider account={account}>{children}</AccountProvider>;
}
