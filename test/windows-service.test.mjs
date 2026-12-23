// The Windows background service: start.mjs, the supervisor and its bridge.
import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {pickerOn} from '../scripts/windows/picker.mjs';

const test=process.platform==='win32'?nodeTest:nodeTest.skip;
const ROOT=fileURLToPath(new URL('..',import.meta.url)),FIXTURE=fileURLToPath(new URL('./fake-claude.mjs',import.meta.url));
const freePort=async()=>{const s=net.createServer();s.listen(0,'127.0.0.1');await once(s,'listening');const {port}=s.address();s.close();await once(s,'close');return port<20000?freePort():port;};
const alive=pid=>{try{process.kill(pid,0);return true;}catch{return false;}};
async function until(check,ms=12000) {const end=Date.now()+ms;for(;;){const v=await check();if(v)return v;if(Date.now()>end)assert.fail('timed out: '+check);await new Promise(r=>setTimeout(r,100));}}

async function service(t,{claude=FIXTURE,env={}}={}) {
  const runtime=fs.mkdtempSync(path.join(os.tmpdir(),'claude bridge service '));const port=await freePort();const started=[];
  fs.writeFileSync(path.join(runtime,'token'),'service-token');fs.writeFileSync(path.join(runtime,'gateway-key'),'service-gateway-key');
  fs.writeFileSync(path.join(runtime,'launch.json'),JSON.stringify({app:ROOT,port,claude,auth:'claude_login'}));
  fs.copyFileSync(path.join(ROOT,'scripts/windows/start.mjs'),path.join(runtime,'start.mjs'));
  const start=()=>{const child=spawn(process.execPath,[path.join(runtime,'start.mjs')],{env:{...process.env,CLAUDE_BIN:'',CLAUDE_BRIDGE_GATEWAY_UPSTREAM:'http://127.0.0.1:9',...env},stdio:['ignore','ignore','pipe'],windowsHide:true});child.errors='';child.stderr.on('data',d=>child.errors+=d);started.push(child);return child;};
  const call=(url,options={})=>fetch(`http://127.0.0.1:${port}${url}`,{...options,headers:{Authorization:'Bearer service-token','Content-Type':'application/json',...options.headers}});
  const healthy=async()=>{try{return (await call('/health')).ok;}catch{return false;}};
  const pid=()=>Number(fs.readFileSync(path.join(runtime,'bridge.pid'),'utf8'));
  t.after(async()=>{try{await call('/shutdown',{method:'POST'});}catch{}for(const c of started)if(c.exitCode===null&&c.signalCode===null){const gone=once(c,'exit');setTimeout(()=>c.kill(),5000).unref();await gone;}fs.rmSync(runtime,{recursive:true,force:true,maxRetries:30,retryDelay:100});});
  return {runtime,port,start,call,healthy,pid};
}

test('the service restarts a killed bridge, runs once, and ends when the bridge is asked to stop',{timeout:60000},async t=>{
  const s=await service(t);const child=s.start();await until(s.healthy);
  const second=s.start();assert.deepEqual(await once(second,'exit'),[0,null]);
  const first=s.pid();process.kill(first);await until(async()=>s.pid()!==first&&await s.healthy());
  assert.equal(child.exitCode,null);
  // The key in the app's config.toml does not open the stop route.
  assert.equal((await s.call('/shutdown',{method:'POST',headers:{Authorization:'Bearer wrong'}})).status,401);
  assert.notEqual((await fetch(`http://127.0.0.1:${s.port}/g/service-gateway-key/shutdown`,{method:'POST'})).status,202);
  assert.ok(await s.healthy());
  const ended=once(child,'exit');assert.equal((await s.call('/shutdown',{method:'POST'})).status,202);assert.deepEqual(await ended,[0,null]);
  const log=fs.readFileSync(path.join(s.runtime,'logs/service.jsonl'),'utf8').trim().split('\n').map(x=>JSON.parse(x));
  assert.deepEqual(log.map(x=>[x.event,x.asked]),[['bridge_start',undefined],['bridge_exit',false],['bridge_start',undefined],['bridge_exit',true]]);
});
test('a bridge stops by itself when its service is killed, and the next service takes over',{timeout:60000},async t=>{
  const s=await service(t);const child=s.start();await until(s.healthy);const pid=s.pid();
  child.kill('SIGKILL');await until(()=>!alive(pid));
  s.start();await until(s.healthy);assert.notEqual(s.pid(),pid);
});
test('without Claude Code the bridge still runs for GPT, and a Claude chat says what is missing',{timeout:60000},async t=>{
  const s=await service(t,{claude:'C:\\gone\\claude.exe',env:{PATH:'',Path:'',USERPROFILE:os.tmpdir(),APPDATA:os.tmpdir(),LOCALAPPDATA:os.tmpdir()}});s.start();await until(s.healthy);
  const answer=await(await s.call('/v1/responses',{method:'POST',headers:{'thread-id':'missing-claude'},body:JSON.stringify({model:'claude-opus',stream:true,input:[{type:'message',role:'user',content:[{type:'input_text',text:'hi'}]}]})})).text();
  assert.match(answer,/Claude Code was not found/);assert.doesNotMatch(answer,/ENOENT/);assert.ok(await s.healthy());
});
test('a port that stays taken moves the bridge and the setting of the app to a free one',{timeout:60000},async t=>{
  const s=await service(t);const codex=path.join(s.runtime,'codex');fs.mkdirSync(codex);const config=path.join(codex,'config.toml');fs.writeFileSync(config,'a = 1\n');
  pickerOn({codex,runtime:s.runtime,port:s.port,key:'service-gateway-key'});
  const other=net.createServer(socket=>socket.destroy());other.listen(s.port,'127.0.0.1');await once(other,'listening');t.after(()=>other.close());
  const starter=path.join(s.runtime,'fast.mjs');fs.writeFileSync(starter,`import {runService} from ${JSON.stringify(String(pathToFileURL(path.join(ROOT,'scripts/windows/service.mjs'))))};await runService(${JSON.stringify(s.runtime)},{firstWait:20});process.exit(0);`);
  const child=spawn(process.execPath,[starter],{stdio:'ignore',windowsHide:true});const headers={Authorization:'Bearer service-token'};
  const port=()=>JSON.parse(fs.readFileSync(path.join(s.runtime,'launch.json'),'utf8')).port;
  try {
    await until(async()=>{if(port()===s.port)return false;try{return (await fetch(`http://127.0.0.1:${port()}/health`,{headers})).ok;}catch{return false;}},30000);
    assert.match(fs.readFileSync(config,'utf8'),new RegExp(`127\\.0\\.0\\.1:${port()}/g/service-gateway-key/`));
  } finally {
    const gone=once(child,'exit');try{await fetch(`http://127.0.0.1:${port()}/shutdown`,{method:'POST',headers});}catch{}setTimeout(()=>child.kill(),5000).unref();await gone;
  }
});
