// A real install, update, failed update and uninstall, in its own folder with
// its own Scheduled Task. It changes the PC, so it runs only when asked:
//   $env:WINDOWS_INSTALL_TEST=1; node --test test/windows-install.test.mjs
import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {install, health, usesWsl} from '../scripts/windows/install.mjs';
import {taskState} from '../scripts/windows/task.mjs';

const ROOT=fileURLToPath(new URL('..',import.meta.url)),FIXTURE=fileURLToPath(new URL('./fake-claude.mjs',import.meta.url));
nodeTest('the WSL switch is found in either settings file',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-wsl-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  assert.equal(usesWsl(dir),false);
  fs.writeFileSync(path.join(dir,'config.toml'),'[desktop]\nrunCodexInWindowsSubsystemForLinux = false\n');assert.equal(usesWsl(dir),false);
  fs.writeFileSync(path.join(dir,'.codex-global-state.json'),'{"runCodexInWindowsSubsystemForLinux":true}');assert.equal(usesWsl(dir),true);
  fs.rmSync(path.join(dir,'.codex-global-state.json'));fs.writeFileSync(path.join(dir,'config.toml'),'[desktop]\nrunCodexInWindowsSubsystemForLinux = true\n');assert.equal(usesWsl(dir),true);
});
const test=process.platform==='win32'&&process.env.WINDOWS_INSTALL_TEST==='1'?nodeTest:nodeTest.skip;
test('install, update, a failed update and uninstall',{timeout:150000},async t=>{
  process.env.CLAUDE_BRIDGE_COPY_MODULES='1';
  // The home folder, not Temp: a name with a space and letters outside ASCII.
  const root=fs.mkdtempSync(path.join(os.homedir(),'.bridge install José '));const codex=path.join(root,'codex home'),runtime=path.join(root,'bridge');fs.mkdirSync(codex);
  const config=path.join(codex,'config.toml'),original='\ufeffmodel = "gpt-6"\r\n\r\n[t]\r\na = 1\r\n';fs.writeFileSync(config,original);
  const uninstall=()=>execFileSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(ROOT,'scripts/windows/uninstall.ps1'),'-Runtime',runtime,'-CodexHome',codex,'-DeleteData'],{encoding:'utf8',windowsHide:true});
  t.after(()=>{try{uninstall();}catch{}fs.rmSync(root,{recursive:true,force:true,maxRetries:30,retryDelay:100});});
  const run=(from=ROOT)=>install({root:from,runtime,codex,claude:FIXTURE});
  await assert.rejects(run(),/Open the ChatGPT app once/);
  fs.writeFileSync(path.join(codex,'models_cache.json'),'{"models":[]}');

  // Settings the picker cannot work with stop the install before it changes anything.
  for(const [text,reason] of [['openai_base_url = "http://127.0.0.1:9/v1"\n',/already sets openai_base_url/],['model_provider = "azure"\n',/uses the model provider azure/]]) {
    fs.writeFileSync(config,text);await assert.rejects(run(),reason);
    assert.deepEqual([fs.readFileSync(config,'utf8'),taskState(runtime),fs.existsSync(path.join(runtime,'launch.json'))],[text,'missing',false]);
  }
  // A config.toml that cannot be written takes the new service out again.
  fs.writeFileSync(config,original);fs.mkdirSync(config+'.bridge-tmp');
  await assert.rejects(run(),/so the bridge was removed again/);
  assert.deepEqual([fs.readFileSync(config,'utf8'),taskState(runtime),fs.existsSync(path.join(runtime,'launch.json'))],[original,'missing',false]);
  fs.rmdirSync(config+'.bridge-tmp');

  const first=await run();const token=fs.readFileSync(path.join(runtime,'token'),'utf8');const app=()=>JSON.parse(fs.readFileSync(path.join(runtime,'launch.json'),'utf8')).app;
  assert.deepEqual([first.updated,first.restart,taskState(runtime)],[false,true,'Running']);assert.ok((await health(first.port,token)).picker);
  assert.match(fs.readFileSync(config,'utf8'),new RegExp(`127\\.0\\.0\\.1:${first.port}/g/`));
  const withPicker=fs.readFileSync(config);
  const second=await run();assert.deepEqual([second.updated,second.restart,second.port],[true,false,first.port]);
  const good=app();

  // A release whose bridge cannot start: the version before keeps running.
  const broken=path.join(root,'broken');for(const name of ['src','scripts','node_modules','package.json','package-lock.json','claude-models.json'])fs.cpSync(path.join(ROOT,name),path.join(broken,name),{recursive:true});
  fs.writeFileSync(path.join(broken,'src/server.mjs'),"throw new Error('broken on purpose');\n");
  fs.writeFileSync(path.join(broken,'package.json'),fs.readFileSync(path.join(broken,'package.json'),'utf8').replace(/"version": "[^"]+"/,'"version": "9.9.9"'));
  await assert.rejects(run(broken),/Version 9\.9\.9 did not start, so .* is running again\.[\s\S]*broken on purpose/);
  assert.equal(app(),good);assert.ok(await health(first.port,token));assert.ok(fs.readFileSync(config).equals(withPicker));
  assert.ok(!fs.readdirSync(path.join(runtime,'releases')).some(x=>x.startsWith('9.9.9')));

  assert.match(uninstall(),/exactly as it was before the install[\s\S]*Removed the background service[\s\S]*Deleted the bridge folder/);
  assert.equal(fs.readFileSync(config,'utf8'),original);assert.equal(taskState(runtime),'missing');assert.equal(fs.existsSync(runtime),false);assert.equal(await health(first.port,token),null);
});
