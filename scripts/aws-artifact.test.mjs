import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {safeRelative,excludedPath,stageBuildSources,auditRuntime,traceWorker,unexpectedTraceWarnings,writeMetadata} from './package-aws.mjs';

async function fixture(run){const directory=await fs.mkdtemp(path.join(os.tmpdir(),'bloodlink-aws-test-'));try{return await run(directory);}finally{await fs.rm(directory,{recursive:true,force:true});}}
async function put(root,name,content='fixture'){await fs.mkdir(path.dirname(path.join(root,name)),{recursive:true});await fs.writeFile(path.join(root,name),content);}
async function minimalSource(root){
 for(const name of ['package.json','package-lock.json','next.config.mjs','app/page.js','components/Panel.jsx','lib/db.mjs','scripts/worker.mjs','deploy/aws/render-runtime.py','deploy/aws/bloodlink-worker.service.template'])await put(root,name);
}
async function minimalRuntime(root){
 for(const name of ['server.js','package.json','.next/BUILD_ID','.next/static/chunks/app.js','scripts/worker.mjs','lib/db.mjs','node_modules/pg/package.json','node_modules/resend/package.json','deploy/aws/render-runtime.py','deploy/aws/bloodlink-worker.service.template'])await put(root,name);
}

test('AWS runtime paths reject credentials, traversal, control characters and foreign path syntax',()=>{
 for(const name of ['server.js','.next/static/chunks/app.js','node_modules/next/dist/server/base-server.js','deploy/aws/render-runtime.py'])assert.equal(safeRelative(name),name);
 for(const name of ['../outside','/outside','a/../../outside','a//b','a/./b','a\\b','private\nname','.env','.env.local','.env.example','lib/.env.production','credentials','secrets/key.pem','.aws/config','.ssh/id_ed25519','.git/config'])assert.throws(()=>safeRelative(name));
 assert.equal(excludedPath('public/private.key'),true);
});

test('AWS build staging copies only build inputs and excludes local configuration, credentials and development fixtures',async()=>fixture(async directory=>{
 const source=path.join(directory,'source'),staged=path.join(directory,'staged');await minimalSource(source);
 await put(source,'.env.local','DATABASE_URL=private-do-not-copy');
 await put(source,'lib/.env.production','private-do-not-copy');
 await put(source,'public/private.pem','private-do-not-copy');
 await put(source,'app/page.test.mjs','test-only');
 await put(source,'node_modules/fake/index.js','untrusted cached dependency');
 await put(source,'public/logo.svg','<svg/>');
 await stageBuildSources(source,staged);
 for(const name of ['package.json','app/page.js','lib/db.mjs','public/logo.svg','scripts/worker.mjs','deploy/aws/render-runtime.py'])assert.ok(await fs.stat(path.join(staged,name)));
 for(const name of ['.env.local','lib/.env.production','public/private.pem','app/page.test.mjs','node_modules'])await assert.rejects(fs.access(path.join(staged,name)));
}));

test('AWS staging refuses symlinks escaping the source tree',async()=>fixture(async directory=>{
 const source=path.join(directory,'source'),staged=path.join(directory,'staged');await minimalSource(source);await put(directory,'outside.js','private');
 await fs.symlink(path.join(directory,'outside.js'),path.join(source,'app/escape.js'));
 await assert.rejects(()=>stageBuildSources(source,staged),/symlink escapes/);
}));

test('runtime audit refuses secret files, build traces, symlinks and non-Linux native modules',async()=>fixture(async directory=>{
 const runtime=path.join(directory,'runtime');await minimalRuntime(runtime);assert.ok((await auditRuntime(runtime)).files>0);
 for(const name of ['.env.local','.next/trace','.next/server/app/page.js.nft.json','node_modules/fake/binding.node']){
  await put(runtime,name,'not-a-Linux-native-binary');await assert.rejects(()=>auditRuntime(runtime));await fs.unlink(path.join(runtime,name));
 }
 await fs.symlink('server.js',path.join(runtime,'linked-server.js'));await assert.rejects(()=>auditRuntime(runtime),/regular files/);
}));

test('runtime audit refuses a release missing the separately installed worker service template',async()=>fixture(async directory=>{
 const runtime=path.join(directory,'runtime');await minimalRuntime(runtime);
 await fs.unlink(path.join(runtime,'deploy/aws/bloodlink-worker.service.template'));
 await assert.rejects(()=>auditRuntime(runtime),/Required runtime content is missing: deploy\/aws\/bloodlink-worker\.service\.template/);
}));

test('worker tracing includes the raw Resend/SQS SDKs and all required local modules',async()=>{
 const source=path.resolve(new URL('../',import.meta.url).pathname);
 const trace=await traceWorker(source);
 for(const name of ['scripts/worker.mjs','lib/db.mjs','lib/notification-outbox-schema.mjs','lib/sqs-outbox-publisher.mjs','lib/resend-email.mjs','node_modules/resend/dist/index.mjs','node_modules/resend/package.json','node_modules/pg/package.json','node_modules/@aws-sdk/client-sqs/package.json','node_modules/@smithy/node-http-handler/package.json'])assert.ok(trace.fileList.has(name),name+' must be included');
 assert.deepEqual(unexpectedTraceWarnings(trace.warnings),[]);
 assert.equal(unexpectedTraceWarnings([Error('Failed to resolve dependency "required-missing-module"')]).length,1);
});

test('worker tracing uses the sanitized source when assembly runs from a different checkout directory',async()=>fixture(async directory=>{
 const source=path.join(directory,'sanitized-source'),require=createRequire(import.meta.url);
 await put(source,'package.json','{"type":"module"}');
 await put(source,'scripts/worker.mjs',"import {marker} from '../lib/fixture.mjs'; export {marker};\n");
 await put(source,'lib/fixture.mjs','export const marker = "sanitized worker";\n');
 await fs.mkdir(path.join(source,'node_modules'),{recursive:true});
 await fs.symlink(path.dirname(require.resolve('next/package.json')),path.join(source,'node_modules/next'),'dir');
 assert.notEqual(await fs.realpath(source),await fs.realpath(process.cwd()));
 const trace=await traceWorker(source);
 assert.ok(trace.fileList.has('scripts/worker.mjs'));
 assert.ok(trace.fileList.has('lib/fixture.mjs'),'trace must follow the worker in the sanitized source, not the original checkout');
 assert.equal(trace.fileList.has('lib/db.mjs'),false,'original application worker must not be traced');
 for(const relative of trace.fileList)assert.equal(safeRelative(relative),relative,'trace results must remain relative to the sanitized source');
}));

test('unsafe artifact path diagnostics escape filenames without emitting configuration values',()=>{
 assert.throws(()=>safeRelative('../unsafe\nfile'),error=>error.message==='Unsafe artifact path: "../unsafe\\nfile"');
});

test('artifact metadata identifies the exact archive, commit, CPU and Node target without environment values',async()=>fixture(async directory=>{
 const sha='a'.repeat(40),archive=path.join(directory,'bloodlink-'+sha+'.tar.gz'),content=Buffer.from('fixed archive fixture');await fs.writeFile(archive,content);
 const metadata=await writeMetadata(archive,sha,'1700000000');
 assert.equal(metadata.gitCommit,sha);assert.equal(metadata.nodeMajor,22);assert.equal(metadata.architecture,'x64');assert.equal(metadata.operatingSystem,'Amazon Linux 2023');
 assert.equal(metadata.workerEnabledByDefault,true,'New releases describe automatic worker startup in the updated User Data.');
 assert.equal(metadata.sha256,createHash('sha256').update(content).digest('hex'));assert.equal(metadata.sourceDateEpoch,1700000000);
 assert.equal(await fs.readFile(archive+'.sha256','utf8'),metadata.sha256+'  '+path.basename(archive)+'\n');
 assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory,'bloodlink-'+sha+'.metadata.json'),'utf8')),metadata);
 assert.equal(Object.hasOwn(metadata,'environment'),false);
 await assert.rejects(()=>writeMetadata(archive,'not-a-full-commit','1700000000'));
}));
