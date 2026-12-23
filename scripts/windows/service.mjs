// The background service on Windows. A Scheduled Task runs start.mjs from the
// bridge's folder, which calls runService here. It keeps one bridge running,
// restarts it after a crash and writes its logs.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {findClaude} from '../../src/platform/find-claude.mjs';
import {powershell} from './files.mjs';
import {movePort, portTaken} from './port.mjs';

const LOG_LIMIT=20*1024*1024;
// Failed starts before the bridge moves to another port. A reserved port stays
// reserved, while a program may let go of one.
const MOVE_AFTER={EACCES:2,EADDRINUSE:5};
const FIRST_WAIT_MS=1000,LONGEST_WAIT_MS=60000,STEADY_MS=60000;
const pipe=(runtime,name)=>'\\\\.\\pipe\\claude-for-chatgpt-desktop-'+name+'-'+createHash('sha256').update(path.resolve(runtime).toLowerCase()).digest('hex').slice(0,16);

// A named pipe as a lock: Windows closes it when its process ends, however it
// ends. Returns a function that releases it, or null when it is taken.
export function takeLock(runtime,name) {
  return new Promise((resolve,reject)=>{
    const server=net.createServer(socket=>socket.destroy());
    server.once('error',error=>['EADDRINUSE','EACCES'].includes(error.code)?resolve(null):reject(error));
    server.listen(pipe(runtime,name),()=>resolve(()=>new Promise(done=>server.close(done))));
  });
}

export function serviceEnv(runtime,launch,env=process.env) {
  let claude=launch.claude;
  if(!claude||!fs.existsSync(claude)) {
    // Without Claude Code the bridge still has to run, because GPT goes
    // through it too. A Claude chat then says that Claude Code is missing.
    try{claude=findClaude({...env,CLAUDE_BIN:undefined,PATH:env.PATH??env.Path});}catch{claude=path.join(os.homedir(),'.local','bin','claude.exe');}
  }
  const out={...env,CLAUDE_BRIDGE_RUNTIME:runtime,CLAUDE_BRIDGE_PORT:String(launch.port),CLAUDE_BRIDGE_AUTH:launch.auth??'claude_login',CLAUDE_BRIDGE_WEB_SEARCH:launch.web_search?'1':'0',CLAUDE_BIN:claude};
  if(launch.models_file)out.CLAUDE_BRIDGE_MODELS=launch.models_file;
  delete out.ANTHROPIC_API_KEY;
  if(out.CLAUDE_BRIDGE_AUTH==='api_key')out.ANTHROPIC_API_KEY=fs.readFileSync(path.join(runtime,'anthropic-api-key'),'utf8').trim();
  return out;
}

export function appendLog(file,data,limit=LOG_LIMIT) {
  try {
    if(fs.existsSync(file)&&fs.statSync(file).size+data.length>limit)fs.renameSync(file,file+'.1');
  } catch {}
  try{fs.appendFileSync(file,data);}catch{}
}

// Claude Code processes that a bridge left when it was killed. Two of them on
// one session would write over each other. Only children of that bridge that
// started after it count, since Windows reuses process ids.
export function stopLeftovers(pid,since) {
  try {
    powershell(`Get-CimInstance Win32_Process -Filter "ParentProcessId=$env:BRIDGE_PID" | Where-Object { $_.Name -ne 'conhost.exe' -and $_.CreationDate.ToUniversalTime() -ge [DateTimeOffset]::FromUnixTimeMilliseconds([long]$env:BRIDGE_SINCE).UtcDateTime } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
      {BRIDGE_PID:String(pid),BRIDGE_SINCE:String(since)});
  } catch {}
}

export async function runService(runtime,{firstWait=FIRST_WAIT_MS}={}) {
  const release=await takeLock(runtime,'service');
  if(!release)return;
  const logs=path.join(runtime,'logs');fs.mkdirSync(logs,{recursive:true});
  const note=(event,data={})=>appendLog(path.join(logs,'service.jsonl'),JSON.stringify({time:new Date().toISOString(),event,...data})+'\n');
  let child=null,stopping=false,wake=()=>{};
  // Sign-out and a closed console give a few seconds. The bridge stops when
  // the channel to it closes.
  const stop=()=>{stopping=true;wake();if(child?.connected)child.disconnect();};
  for(const signal of ['SIGINT','SIGBREAK','SIGHUP'])process.on(signal,stop);
  let wait=firstWait,blocked=0;
  while(!stopping) {
    const started=Date.now();
    let end;
    try {
      const launch=JSON.parse(fs.readFileSync(path.join(runtime,'launch.json'),'utf8'));
      const server=fileURLToPath(new URL('../../src/server.mjs',import.meta.url));
      child=spawn(process.execPath,[server],{cwd:runtime,env:serviceEnv(runtime,launch),windowsHide:true,stdio:['ignore','pipe','pipe','ipc']});
      note('bridge_start',{pid:child.pid});
      child.stdout.on('data',data=>appendLog(path.join(logs,'bridge.jsonl'),data));
      let last='';child.stderr.on('data',data=>{last=(last+data).slice(-2000);appendLog(path.join(logs,'bridge.stderr.log'),data);});
      end=await new Promise(resolve=>{
        child.once('error',error=>resolve({code:null,error:error.message}));
        child.once('close',(code,signal)=>resolve({code,signal,...(code?{error:last.split(/\r?\n/).find(line=>/^\S*Error\b/.test(line))??last.trim().slice(-300)}:{})}));
      });
    } catch(error){end={code:null,error:error.message};}
    const ran=Date.now()-started;
    note('bridge_exit',{pid:child?.pid,ran_ms:ran,asked:stopping||end.code===0,...end});
    if(end.code!==0&&child?.pid)stopLeftovers(child.pid,started);
    child=null;
    // The bridge exits with 0 only when it was asked to stop.
    if(stopping||end.code===0)break;
    if(ran>=STEADY_MS)wait=firstWait;
    const taken=portTaken(end.error);blocked=taken?blocked+1:0;
    if(taken&&blocked>=MOVE_AFTER[taken]) {
      // An installer at work picks the port itself.
      const free=await takeLock(runtime,'install');
      if(free)try{const port=await movePort(runtime);if(port){note('port_moved',{port,reason:taken});blocked=0;wait=firstWait;}}catch(error){note('port_move_failed',{error:error.message});}finally{await free();}
    }
    await new Promise(resolve=>{const timer=setTimeout(resolve,wait);wake=()=>{clearTimeout(timer);resolve();};});
    wait=Math.min(wait*2,LONGEST_WAIT_MS);
  }
  await release();
}
