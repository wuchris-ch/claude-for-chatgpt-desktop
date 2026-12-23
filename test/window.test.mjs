import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {windowWatcher, bundleStamp, listProcesses, WINDOW_REOPEN_WINDOW_MS} from '../src/window.mjs';
// The separate Claude window is a Mac feature.
const test=process.platform==='win32'?nodeTest.skip:nodeTest;

const APP='/Applications/ChatGPT.app';
const EXE=APP+'/Contents/MacOS/ChatGPT';
const DATA='/Users/x/Library/Application Support/Claude for ChatGPT Desktop/user-data';
const WINDOW={command:EXE+' --user-data-dir='+DATA};
const ordinary=pid=>({pid,command:EXE});
const helper=pid=>({pid,command:APP+'/Contents/Frameworks/Codex Framework.framework/Helpers/browser_crashpad_handler'});

// A fake Mac: set procs and bundle, then tick; the clock moves 15 s per tick.
function rig({launch}={}) {
  const state={procs:[],bundle:'v1',time:0,launches:0,logs:[]};
  const watcher=windowWatcher({app:APP,userData:DATA,
    list:async()=>state.procs,stamp:()=>state.bundle,version:async()=>'26.1215.40051',now:()=>state.time,
    launch:launch??(async()=>{state.launches++;return 'Opened ChatGPT with Claude Opus 5.5.';}),
    log:(event,data)=>state.logs.push({event,...data})});
  state.tick=async()=>{await watcher.tick();state.time+=15000;};
  return state;
}

test('an app update that closes the window and restarts ordinary ChatGPT reopens the window once',async()=>{
  const s=rig();
  s.procs=[ordinary(75309),{pid:76829,...WINDOW},helper(11367)];await s.tick();await s.tick();
  // As on December 18 at 10:53 AM: both copies quit, the bundle is new, and the updater starts only the ordinary copy.
  s.bundle='v2';s.procs=[ordinary(54670),helper(11367)];await s.tick();
  assert.equal(s.launches,1);
  assert.deepEqual(s.logs.map(x=>x.event),['window_closed','window_reopened']);
  assert.equal(s.logs[0].reason,'app_update');assert.equal(s.logs[0].version,'26.1215.40051');
  await s.tick();await s.tick();
  assert.equal(s.launches,1);
});

test('the ordinary copy may come back a poll after the window closed',async()=>{
  const s=rig();
  s.procs=[ordinary(100),{pid:200,...WINDOW}];await s.tick();
  s.bundle='v2';s.procs=[];await s.tick();
  assert.equal(s.launches,0);
  s.procs=[ordinary(300)];await s.tick();
  assert.equal(s.launches,1);
});

test('an update started from the window while ordinary ChatGPT was not running reopens it',async()=>{
  const s=rig();
  s.procs=[{pid:200,...WINDOW}];await s.tick();
  s.bundle='v2';s.procs=[ordinary(300)];await s.tick();
  assert.equal(s.launches,1);
});

test('a window closed without an update stays closed',async()=>{
  const s=rig();
  s.procs=[ordinary(100),{pid:200,...WINDOW}];await s.tick();
  s.procs=[ordinary(100)];
  for(let i=0;i<=WINDOW_REOPEN_WINDOW_MS/15000+1;i++)await s.tick();
  assert.equal(s.launches,0);
  assert.deepEqual(s.logs,[{event:'window_closed',reason:'not_update'}]);
});

test('reopening ordinary ChatGPT by hand after quitting the window does not reopen it',async()=>{
  const s=rig();
  s.procs=[ordinary(100),{pid:200,...WINDOW}];await s.tick();
  s.procs=[];await s.tick();
  s.procs=[ordinary(300)];
  for(let i=0;i<=WINDOW_REOPEN_WINDOW_MS/15000+1;i++)await s.tick();
  assert.equal(s.launches,0);
});

test('an update installed on quit, with no restart, leaves the window closed',async()=>{
  const s=rig();
  s.procs=[{pid:200,...WINDOW}];await s.tick();
  s.bundle='v2';s.procs=[];
  for(let i=0;i<=WINDOW_REOPEN_WINDOW_MS/15000+1;i++)await s.tick();
  assert.equal(s.launches,0);
  assert.equal(s.logs.at(-1).reason,'app_update_without_restart');
});

test('a restart that comes after the three minutes does not reopen the window',async()=>{
  const s=rig();
  s.procs=[{pid:200,...WINDOW}];await s.tick();
  s.bundle='v2';s.procs=[];
  for(let i=0;i<=WINDOW_REOPEN_WINDOW_MS/15000+1;i++)await s.tick();
  s.procs=[ordinary(300)];await s.tick();
  assert.equal(s.launches,0);
});

test('a window the user opens again first is left alone',async()=>{
  const s=rig();
  s.procs=[ordinary(100),{pid:200,...WINDOW}];await s.tick();
  s.procs=[ordinary(100)];await s.tick();
  s.procs=[ordinary(100),{pid:201,...WINDOW}];await s.tick();
  s.bundle='v2';s.procs=[ordinary(300),{pid:201,...WINDOW}];await s.tick();
  assert.equal(s.launches,0);
});

test('a window that never ran is not opened, and other isolated copies do not count',async()=>{
  const s=rig();
  s.procs=[ordinary(100),{pid:150,command:EXE+' --user-data-dir=/tmp/other'}];await s.tick();
  s.bundle='v2';s.procs=[ordinary(300)];await s.tick();await s.tick();
  assert.equal(s.launches,0);
  const t=rig();
  t.procs=[{pid:200,...WINDOW},{pid:150,command:EXE+' --user-data-dir=/tmp/other'}];await t.tick();
  // A new copy with another profile is not the updater's restart.
  t.bundle='v2';t.procs=[{pid:151,command:EXE+' --user-data-dir=/tmp/other'}];
  for(let i=0;i<=WINDOW_REOPEN_WINDOW_MS/15000+1;i++)await t.tick();
  assert.equal(t.launches,0);
});

test('a launcher failure is logged and the watcher keeps going',async()=>{
  const s=rig({launch:async()=>{throw new Error('Bridge did not become healthy.');}});
  s.procs=[{pid:200,...WINDOW}];await s.tick();
  s.bundle='v2';s.procs=[ordinary(300)];await s.tick();
  assert.equal(s.logs.at(-1).event,'window_reopen_failed');
  assert.match(s.logs.at(-1).message,/healthy/);
  s.procs=[ordinary(300),{pid:400,...WINDOW}];await s.tick();
});

test('a failing process list is logged once until it recovers',async()=>{
  let fail=true;const logs=[];
  const w=windowWatcher({app:APP,userData:DATA,launch:async()=>'',list:async()=>{if(fail)throw new Error('ps failed');return [];},stamp:()=>'v1',log:(event,data)=>logs.push({event,...data})});
  await w.tick();await w.tick();
  fail=false;await w.tick();fail=true;await w.tick();
  assert.deepEqual(logs.map(x=>x.event),['window_watch_error','window_watch_error']);
});

test('the bundle stamp changes when Info.plist is replaced, and ps lists this process',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'window-'));
  fs.mkdirSync(path.join(dir,'Contents'));
  const plist=path.join(dir,'Contents/Info.plist');
  fs.writeFileSync(plist,'a');const first=bundleStamp(dir);
  fs.writeFileSync(plist+'.new','b');fs.renameSync(plist+'.new',plist);
  assert.notEqual(bundleStamp(dir),first);
  assert.equal(bundleStamp(path.join(dir,'missing')),null);
  fs.rmSync(dir,{recursive:true});
  const procs=await listProcesses();
  assert.ok(procs.some(p=>p.pid===process.pid&&p.command.includes('node')));
});
