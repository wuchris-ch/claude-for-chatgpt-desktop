// The app's updater quits every running copy of ChatGPT and starts only the
// ordinary one again, so the isolated window stays closed after an update
// until the launcher opens it. The watcher runs the launcher when the window
// closes while the app bundle changes and a new ordinary copy starts, which is
// what an update does. A window closed any other way stays closed.
import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';

export const WINDOW_POLL_MS=15000;
// How long after the window closes the update's signs may still appear.
export const WINDOW_REOPEN_WINDOW_MS=180000;

export function listProcesses() {
  return new Promise((resolve,reject)=>execFile('/bin/ps',['-axww','-o','pid=,command='],{maxBuffer:16*1024*1024,timeout:10000},(error,stdout)=>{
    if(error)return reject(error);
    resolve(stdout.split('\n').map(line=>line.trim().match(/^(\d+)\s+(.*)$/)).filter(Boolean).map(m=>({pid:Number(m[1]),command:m[2]})));
  }));
}

// The updater replaces the whole bundle, so Info.plist gets a new inode.
export function bundleStamp(app) {
  try {const s=fs.statSync(path.join(app,'Contents/Info.plist'));return s.ino+':'+s.mtimeMs;}
  catch {return null;}
}

export function bundleVersion(app) {
  return new Promise(resolve=>execFile('/usr/bin/plutil',['-extract','CFBundleShortVersionString','raw','-o','-',path.join(app,'Contents/Info.plist')],{timeout:5000},(error,stdout)=>resolve(error?null:stdout.trim()||null)));
}

export function runLauncher(script) {
  const env={...process.env,PATH:'/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin:'+(process.env.PATH??'')};
  return new Promise((resolve,reject)=>execFile('python3',[script],{env,timeout:120000},(error,stdout,stderr)=>{
    if(error)return reject(new Error(((stderr||'').trim()||error.message).slice(-300)));
    resolve(stdout.trim());
  }));
}

export function windowWatcher({app,userData,launch,log=()=>{},list=listProcesses,stamp=()=>bundleStamp(app),version=()=>bundleVersion(app),now=Date.now}) {
  const exe=path.join(app,'Contents/MacOS/ChatGPT');
  const isWindow=command=>command===exe+' --user-data-dir='+userData;
  const isOrdinary=command=>(command===exe||command.startsWith(exe+' '))&&!command.includes('--user-data-dir');
  // seen: the window while it runs, with the bundle stamp from then. closed:
  // the window just closed, waiting for the update's signs.
  let seen=null,closed=null,ordinary=null,busy=false,lastError=null;
  async function reopen(from) {
    const started=now();
    const to=await version();
    log('window_closed',{reason:'app_update',...(to?{version:to}:{}),closed_ms:started-from});
    try {
      const output=await launch();
      log('window_reopened',{ms:now()-started,...(output?{output:String(output).slice(0,160)}:{})});
    } catch(error) {log('window_reopen_failed',{message:String(error.message).slice(0,300)});}
  }
  async function tick() {
    if(busy)return;busy=true;
    try {
      const procs=await list();lastError=null;
      const win=procs.find(p=>isWindow(p.command));
      const current=new Set(procs.filter(p=>isOrdinary(p.command)).map(p=>p.pid));
      if(win) {
        if(seen?.pid!==win.pid)seen={pid:win.pid,stamp:stamp()};
        closed=null;
      } else {
        if(seen){closed={at:now(),stamp:seen.stamp,ordinary:ordinary??new Set()};seen=null;}
        if(closed) {
          const s=stamp();
          const updated=s!==null&&s!==closed.stamp;
          const relaunched=[...current].some(pid=>!closed.ordinary.has(pid));
          if(updated&&relaunched){const at=closed.at;closed=null;await reopen(at);}
          else if(now()-closed.at>WINDOW_REOPEN_WINDOW_MS){log('window_closed',{reason:updated?'app_update_without_restart':'not_update'});closed=null;}
        }
      }
      ordinary=current;
    } catch(error) {
      if(error.message!==lastError)log('window_watch_error',{message:String(error.message).slice(0,300)});
      lastError=error.message;
    } finally {busy=false;}
  }
  return {tick};
}
