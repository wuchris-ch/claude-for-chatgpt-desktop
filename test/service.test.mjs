// The service entry point: src/server.mjs run as a program, as launchd starts it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';

const ROOT=fileURLToPath(new URL('..',import.meta.url));
const FIXTURE=fileURLToPath(new URL('./fake-claude.mjs',import.meta.url));

test('the bridge starts from a path that goes through a symlink, answers, and stops on SIGTERM',{skip:process.platform==='win32'&&'symlinks and SIGTERM; windows-service.test.mjs covers Windows'},{timeout:20000},async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-service-test-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:30,retryDelay:100}));
 const runtime=path.join(dir,'runtime');fs.mkdirSync(runtime);fs.writeFileSync(path.join(runtime,'token'),'service-token\n');
 fs.symlinkSync(ROOT,path.join(dir,'app'));
 const child=spawn(process.execPath,[path.join(dir,'app','src/server.mjs')],{env:{...process.env,CLAUDE_BRIDGE_RUNTIME:runtime,CLAUDE_BRIDGE_PORT:'0',CLAUDE_BIN:FIXTURE},stdio:['ignore','pipe','pipe']});
 t.after(()=>child.kill('SIGKILL'));
 let out='',err='';child.stderr.on('data',d=>err+=d);
 const ready=new Promise((resolve,reject)=>{child.stdout.on('data',d=>{out+=d;const line=out.split('\n').find(x=>x.includes('"bridge_ready"'));if(line)resolve(JSON.parse(line));});child.once('exit',code=>reject(new Error('exited '+code+' '+err)));});
 const {url,version}=await ready;
 const health=await(await fetch(url+'/health',{headers:{Authorization:'Bearer service-token'}})).json();
 assert.equal(health.version,version);assert.equal(fs.readFileSync(path.join(runtime,'bridge.pid'),'utf8'),String(child.pid));
 const exited=once(child,'exit');child.kill('SIGTERM');assert.deepEqual(await exited,[0,null]);
});
