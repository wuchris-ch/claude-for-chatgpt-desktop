// Installs or updates the bridge on Windows. install.ps1 downloads this
// release and runs it; from a clone: node scripts/windows/install.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync, spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {findClaude} from '../../src/platform/find-claude.mjs';
import {isPrivate, makePrivate, readJson, readOr, writeAtomic} from './files.mjs';
import {pickerCheck, pickerOn, pickerStatus} from './picker.mjs';
import {FIRST_PORT, pickPort} from './port.mjs';
import {takeLock} from './service.mjs';
import {defaultRuntime, endProcesses, pauseTask, registerTask, removeTask, startTask, taskName, taskState} from './task.mjs';

const ROOT=fileURLToPath(new URL('../..',import.meta.url));
const KEEP=['src','scripts','claude-models.json','package.json','package-lock.json','LICENSE','README.md'];
const BUSY_WAIT_MS=20000,START_WAIT_MS=30000,STOP_WAIT_MS=15000;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const until=async(check,ms,step=250)=>{const end=Date.now()+ms;for(;;){const value=await check();if(value)return value;if(Date.now()>end)return null;await sleep(step);}};
const say=text=>console.log('==> '+text);
export class Stop extends Error {}

export async function health(port,token) {
  try{const r=await fetch(`http://127.0.0.1:${port}/health`,{headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(2000)});return r.ok?await r.json():null;}catch{return null;}
}
const secret=(file,bytes)=>{if(!readOr(file)?.toString().trim())fs.writeFileSync(file,randomBytes(bytes).toString('base64url'));return fs.readFileSync(file,'utf8').trim();};

// The app can run its agent inside WSL, where 127.0.0.1 and the config folder
// are other ones. The setting is a switch in the app.
export function usesWsl(codex) {
  return ['config.toml','.codex-global-state.json'].some(name=>/\brunCodexInWindowsSubsystemForLinux"?\s*[:=]\s*true\b/.test(readOr(path.join(codex,name))?.toString()??''));
}
function signedIn(claude) {
  const r=spawnSync(claude,['auth','status','--json'],{encoding:'utf8',windowsHide:true,timeout:30000});
  try{return JSON.parse(r.stdout).loggedIn!==false;}catch{return true;}
}
function npm(cwd) {
  const cli=path.join(path.dirname(process.execPath),'node_modules','npm','bin','npm-cli.js');
  const args=['ci','--omit=dev','--ignore-scripts','--no-audit','--no-fund','--loglevel=error'];
  try {
    if(fs.existsSync(cli))execFileSync(process.execPath,[cli,...args],{cwd,windowsHide:true,stdio:['ignore','ignore','pipe']});
    // Fixed text, so running npm.cmd through the shell is safe.
    else execFileSync('npm '+args.join(' '),{cwd,shell:true,windowsHide:true,stdio:['ignore','ignore','pipe']});
  } catch(error) {throw new Stop('npm could not download the two packages the bridge uses. Check the internet connection and run this again.\n'+(error.stderr?.toString().trim().slice(-600)??error.message));}
}
export function stage(root,releases,version) {
  const app=path.join(releases,version+'-'+new Date().toISOString().replace(/\D/g,'').slice(0,14));
  fs.mkdirSync(app,{recursive:true});
  for(const name of KEEP)if(fs.existsSync(path.join(root,name)))fs.cpSync(path.join(root,name),path.join(app,name),{recursive:true,filter:from=>path.basename(from)!=='__pycache__'});
  const modules=path.join(root,'node_modules');
  if(process.env.CLAUDE_BRIDGE_COPY_MODULES==='1'&&fs.existsSync(modules))fs.cpSync(modules,path.join(app,'node_modules'),{recursive:true});
  else npm(app);
  return app;
}

// Each release has its own copy of node.exe. The service then goes on when
// Node.js is updated, removed or switched by a version manager, and it never
// holds the PC's own node.exe open.
function ownNode(app) {
  const node=path.join(app,'node.exe');
  try {
    fs.copyFileSync(process.execPath,node);
    if(spawnSync(node,['-p','1+1'],{encoding:'utf8',windowsHide:true,timeout:30000}).stdout?.trim()==='2')return node;
  } catch {}
  // Some builds of Node.js need files beside them.
  fs.rmSync(node,{force:true});
  return fs.realpathSync(process.execPath);
}

// Asks the bridge to stop, which lets Claude Code save its chats, and ends it
// only if it does not. The task is paused first so nothing starts it again.
export async function stopBridge(runtime,port,token) {
  pauseTask(runtime);
  try{await fetch(`http://127.0.0.1:${port}/shutdown`,{method:'POST',headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(3000)});}catch{}
  const stopped=async()=>{if(await health(port,token))return false;const release=await takeLock(runtime,'service');await release?.();return !!release;};
  if(await until(stopped,STOP_WAIT_MS))return;
  endProcesses(runtime);
  if(!await until(stopped,5000))throw new Stop('The running bridge could not be stopped. Restart the PC and run this again. Nothing was changed.');
}
// The bridge's exits since a time, from the service's log.
const failures=(runtime,since)=>(readOr(path.join(runtime,'logs','service.jsonl'))?.toString().trim().split('\n')??[]).slice(-20)
  .map(line=>{try{return JSON.parse(line);}catch{return {};}}).filter(x=>x.event==='bridge_exit'&&!x.asked&&x.time>=since);
async function startBridge(runtime,port,token,version) {
  const since=new Date().toISOString();
  startTask(runtime);
  // One exit can be bad luck. After two the bridge will not start.
  const state=await until(async()=>{const h=await health(port,token);if(h&&(!version||h.version===version))return h;return failures(runtime,since).length>1?'failed':null;},START_WAIT_MS);
  if(!state||state==='failed')throw new Error(failures(runtime,since).at(-1)?.error||'The bridge did not answer.');
  return state;
}

export async function install({root=ROOT,runtime=defaultRuntime(),codex=process.env.CODEX_HOME||path.join(os.homedir(),'.codex'),env=process.env,claude}={}) {
  if(process.platform!=='win32')throw new Stop('This installer is for Windows. On a Mac, use install.sh.');
  if(Number(process.versions.node.split('.')[0])<24)throw new Stop('Node.js 24 or later is needed.');
  if(!fs.existsSync(path.join(codex,'models_cache.json')))throw new Stop('Open the ChatGPT app once and sign in, then run this again.');
  if(usesWsl(codex))throw new Stop('ChatGPT is set to run its agent inside WSL, which this bridge does not support. In the app\'s settings, switch the agent back to Windows, restart the app, then run this again.');
  const version=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8')).version;
  const launchFile=path.join(runtime,'launch.json'),before=readOr(launchFile),previous=before?JSON.parse(before.toString()):null;
  const auth=env.CLAUDE_BRIDGE_INSTALL_AUTH==='api-key'?'api_key':env.CLAUDE_BRIDGE_INSTALL_AUTH==='claude-login'?'claude_login':previous?.auth??'claude_login';
  if(!claude)try{claude=findClaude();}catch{throw new Stop('Claude Code is not installed. Install it with: irm https://claude.ai/install.ps1 | iex\nThen run claude once to sign in, and run this again.');}
  try{pickerCheck({codex});}catch(error){throw new Stop(error.message);}
  if(auth==='claude_login'&&!signedIn(claude))throw new Stop('Claude Code is not signed in. Run claude once and sign in, then run this again.');

  makePrivate(runtime);
  const release=await takeLock(runtime,'install');
  if(!release)throw new Stop('Another install is running.');
  let app=null;
  try {
    for(const name of ['sessions','logs','backups','releases'])fs.mkdirSync(path.join(runtime,name),{recursive:true});
    const token=secret(path.join(runtime,'token'),48),key=secret(path.join(runtime,'gateway-key'),32);
    const keyFile=path.join(runtime,'anthropic-api-key');
    if(auth==='api_key'&&env.ANTHROPIC_API_KEY)fs.writeFileSync(keyFile,env.ANTHROPIC_API_KEY.trim());
    if(auth==='api_key'&&!fs.existsSync(keyFile))throw new Stop('API key mode needs ANTHROPIC_API_KEY set the first time.');
    for(const file of ['token','gateway-key',...(auth==='api_key'?['anthropic-api-key']:[])])if(!isPrivate(path.join(runtime,file)))throw new Stop('Windows did not limit '+file+' to your account.');

    const oldPort=previous?.port??FIRST_PORT;
    const idle=async()=>{const h=await health(oldPort,token);return !h||!(h.active_sessions||h.active_relays);};
    say(`Preparing ${version}`);
    app=stage(root,path.join(runtime,'releases'),version);
    if(!await idle()){say('Waiting for a reply to finish');if(!await until(idle,BUSY_WAIT_MS))throw new Stop('A Claude or GPT reply is still running. Run this again once it finishes. Nothing was changed.');}

    say(previous?'Updating the background service':'Installing the background service');
    await stopBridge(runtime,oldPort,token);
    const port=await pickPort(oldPort),node=ownNode(app);
    if(!port)throw new Stop('No free port was found for the bridge. Restart the PC and run this again.');
    const launch={...previous,app,previous:previous?.app??null,version,node,claude,port,auth,web_search:previous?.web_search??false,models_file:env.CLAUDE_BRIDGE_MODELS||previous?.models_file||null,task:taskName(runtime)};
    try {
      for(const name of ['start.mjs','uninstall.ps1'])writeAtomic(path.join(runtime,name),fs.readFileSync(path.join(app,'scripts','windows',name)));
      writeAtomic(launchFile,JSON.stringify(launch,null,2));
      registerTask(runtime,node);
      await startBridge(runtime,port,token,version);
    } catch(error) {
      await stopBridge(runtime,port,token).catch(()=>{});
      if(!previous?.app||!fs.existsSync(previous.app)){removeTask(runtime);fs.rmSync(launchFile,{force:true});throw new Stop('The bridge did not start, so it was removed again. ChatGPT was not changed.\n'+error.message);}
      writeAtomic(launchFile,before);
      registerTask(runtime,previous.node);
      await startBridge(runtime,previous.port,token,null).catch(()=>{throw new Stop('The new version did not start, and neither did the old one. Run uninstall.ps1 to point ChatGPT back at OpenAI.\n'+error.message);});
      throw new Stop(`Version ${version} did not start, so ${previous.version??'the version before'} is running again.\n`+error.message);
    }
    const wasOn=pickerStatus({codex});
    let picker;
    try{picker=pickerOn({codex,runtime,port,key});}
    catch(error) {
      // GPT needs the bridge only while the setting is on.
      if(wasOn||previous)throw new Stop('The bridge is running, but its setting could not be added to config.toml. Run this again.\n'+error.message);
      await stopBridge(runtime,port,token).catch(()=>{});
      removeTask(runtime);fs.rmSync(launchFile,{force:true});
      throw new Stop('The setting could not be added to config.toml, so the bridge was removed again.\n'+error.message);
    }
    for(const name of fs.readdirSync(path.join(runtime,'releases'))) {
      const old=path.join(runtime,'releases',name);
      if(old!==app&&old!==previous?.app)try{fs.rmSync(old,{recursive:true,force:true,maxRetries:3});}catch{}
    }
    app=null;
    return {version,port,updated:!!previous,restart:picker.changed||!wasOn};
  } finally {
    // A release that was never switched to.
    if(app&&readJson(launchFile)?.app!==app)try{fs.rmSync(app,{recursive:true,force:true,maxRetries:5,retryDelay:200});}catch{}
    await release();
  }
}

if(process.argv[1]&&path.resolve(process.argv[1]).toLowerCase()===fileURLToPath(import.meta.url).toLowerCase()) {
  try {
    const result=await install({runtime:process.env.CLAUDE_BRIDGE_RUNTIME||undefined});
    say(`${result.updated?'Updated to':'Installed'} ${result.version}. It runs in the background and starts when you sign in.`);
    // install.ps1 offers to restart ChatGPT after this code.
    process.exit(result.restart?10:0);
  } catch(error) {
    console.error('Error: '+(error instanceof Stop?error.message:error.stack));
    process.exit(1);
  }
}
