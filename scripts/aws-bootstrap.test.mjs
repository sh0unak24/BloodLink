import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
test('offline AWS bootstrap validates secret rendering, safe extraction and rollback',()=>{
 const result=spawnSync('python3',['-B','deploy/aws/test_runtime_config.py'],{cwd:root,encoding:'utf8',timeout:30000,env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'}});
 assert.ifError(result.error);
 assert.equal(result.status,0,result.stdout+result.stderr);
});
