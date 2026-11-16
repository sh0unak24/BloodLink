'use client';
import {createContext} from 'react';
export const InitialAccountContext=createContext(null);
export default function AccountProvider({account,children}){return <InitialAccountContext.Provider value={account}>{children}</InitialAccountContext.Provider>}
