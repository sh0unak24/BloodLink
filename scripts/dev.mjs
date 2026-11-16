import {spawn} from 'node:child_process';
const children=[spawn(process.execPath,['node_modules/next/dist/bin/next','dev','--hostname','127.0.0.1',...process.argv.slice(2)],{stdio:'inherit',env:{...process.env,WATCHPACK_POLLING:'true'}}),spawn(process.execPath,['--env-file=.env.local','scripts/worker.mjs'],{stdio:'inherit'})];
function stop(){for(const c of children)c.kill('SIGTERM');}
process.on('SIGINT',()=>{stop();process.exit(0)});process.on('SIGTERM',()=>{stop();process.exit(0)});for(const c of children)c.on('exit',()=>{stop();process.exit(0)});
