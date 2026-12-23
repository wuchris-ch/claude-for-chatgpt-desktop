// How the bridge runs Claude Code on Windows. Node cannot send a gentle signal
// there: child.kill() ends the process at once, whatever signal it names.
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const env=process.env;
// The native installer, npm's global folder and WinGet's links. The native
// installer does not add its folder to PATH.
export const CLAUDE_FALLBACK_DIRS=[path.join(os.homedir(),'.local','bin'),env.APPDATA&&path.join(env.APPDATA,'npm'),env.LOCALAPPDATA&&path.join(env.LOCALAPPDATA,'Microsoft','WinGet','Links')].filter(Boolean);
const isFile=file=>{try{return fs.statSync(file).isFile();}catch{return false;}};

// npm installs claude.cmd, which Node cannot start without cmd.exe. The file
// only starts the program in the package beside it, so that is run instead.
export function shimTarget(file) {
  let text;try{text=fs.readFileSync(file,'utf8');}catch{return null;}
  const match=/"%(?:~dp0|dp0%)\\?([^"%]+\.(?:exe|[cm]?js))"\s+%\*/i.exec(text);
  const target=match&&path.join(path.dirname(file),match[1]);
  return target&&isFile(target)?target:null;
}
// WindowsApps is skipped: the Claude desktop app can put its own Claude.exe
// there, which is not Claude Code.
export function claudeIn(dir) {
  if(/[\\/]WindowsApps[\\/]?$/i.test(dir))return null;
  const exe=path.join(dir,'claude.exe');
  if(isFile(exe))return exe;
  return shimTarget(path.join(dir,'claude.cmd'));
}
// Windows reads variable names in any case.
export const envName=name=>name.toUpperCase();

// Claude Code can be installed, or move from npm to its own installer, while
// the bridge runs.
export function spawnClaude(bin,args,options) {
  if(!fs.existsSync(bin))bin=CLAUDE_FALLBACK_DIRS.filter(Boolean).map(claudeIn).find(Boolean)??bin;
  if(/\.cmd$/i.test(bin))bin=shimTarget(bin)??bin;
  const script=/\.[cm]?js$/i.test(bin);
  return spawn(script?process.execPath:bin,script?[bin,...args]:args,{...options,windowsHide:true});
}

function killTree(child) {
  if(child.exitCode!==null||child.signalCode!==null||!child.pid)return;
  const taskkill=path.join(env.SystemRoot??'C:\\Windows','System32','taskkill.exe');
  spawn(taskkill,['/PID',String(child.pid),'/T','/F'],{stdio:'ignore',windowsHide:true}).on('error',()=>child.kill());
}
// The first stop asks Claude Code to interrupt its turn, as the Agent SDK's
// interrupt() does, and closes its input: it saves the partial answer and
// exits. With Claude Code 2.1.356, a session ended by child.kill() had lost
// its partial answer when it was resumed, and an interrupted one had not. The
// callers stop a process again when it does not exit, which ends its tree.
const interrupted=new WeakSet();
export function stopClaude(child,signal) {
  if(signal!=='SIGKILL'&&!interrupted.has(child)&&child.stdin?.writable) {
    interrupted.add(child);
    child.stdin.end(JSON.stringify({type:'control_request',request_id:'bridge-stop',request:{subtype:'interrupt'}})+'\n');
    return true;
  }
  killTree(child);return true;
}

// Replacing a file fails for a moment while an antivirus scan, an indexer or a
// backup has it open.
export function replaceFile(from,to,waitMs=2000) {
  const until=Date.now()+waitMs;
  for(let pause=10;;pause=Math.min(pause*2,200)) {
    try{return fs.renameSync(from,to);}
    catch(error) {
      if(!['EPERM','EACCES','EBUSY'].includes(error.code)||Date.now()>=until)throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,pause);
    }
  }
}
// The installer cannot signal the bridge, so it asks over HTTP with the token.
export const localShutdown=true;
export const STOP_SIGNALS=['SIGINT','SIGBREAK','SIGHUP'];
export const separateWindow=false;
