import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ciConfiguration} from './ci-test.mjs';

const database='postgresql://bloodlink:ci-only@127.0.0.1:5432/bloodlink_ci';

test('CI refuses missing, remote or production database destinations before starting processes',()=>{
 for(const DATABASE_URL of [undefined,'not a URL',database.replace('127.0.0.1','example.com'),database.replace('bloodlink_ci','bloodlink'),database.replace('postgresql:','https:')]){
  assert.throws(()=>ciConfiguration({DATABASE_URL}),/disposable local|loopback PostgreSQL/);
 }
});
test('CI refuses connection-string overrides that could redirect fixture writes',()=>{
 for(const suffix of ['?host=example.com','?dbname=production','?database=production','?options=-c%20search_path=public','?sslmode=require','#production']){
  assert.throws(()=>ciConfiguration({DATABASE_URL:database+suffix}),/without connection overrides/);
 }
 assert.equal(ciConfiguration({DATABASE_URL:database+'?sslmode=disable'}).env.DATABASE_URL,database+'?sslmode=disable');
});
test('CI pins requests to its local server and disables email credentials and secure HTTP cookies',()=>{
 const config=ciConfiguration({DATABASE_URL:database,CI_PORT:'3107',TEST_URL:'https://example.com',RESEND_EMAIL_MODE:'live',RESEND_API_KEY:'re_fixture_only',COOKIE_SECURE:'true'});
 assert.equal(config.port,3107);assert.equal(config.url,'http://127.0.0.1:3107');
 assert.equal(config.env.TEST_URL,config.url);assert.equal(config.env.BLOODLINK_APP_URL,config.url);
 assert.equal(config.env.RESEND_EMAIL_MODE,'off');assert.equal(config.env.RESEND_API_KEY,'');assert.equal(config.env.RESEND_DONOR_ALERT_TEMPLATE_ID,'');assert.equal(config.env.COOKIE_SECURE,'false');
 for(const port of ['0','65536','-1','3.5','3000x',''])assert.throws(()=>ciConfiguration({DATABASE_URL:database,CI_PORT:port}),/CI_PORT/);
});
