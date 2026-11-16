import {db,disconnect} from '../lib/db.mjs';
try{const p=await db();const r=await p.query('SELECT current_database() AS database');console.log('Database connected; BloodLink schema is ready. Database:',r.rows[0].database);}catch(e){console.error('Database connection failed:',e.code||e.name);process.exitCode=1;}finally{await disconnect();}
