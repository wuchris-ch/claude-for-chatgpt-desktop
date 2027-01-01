// How the bridge runs Claude Code on Windows. Node cannot send a gentle signal
// there: child.kill() ends the process at once, whatever signal it names.
import {execFile, spawn} from 'node:child_process';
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
// Writes each image as a JPEG of at most side px, turned upright by its
// orientation tag, which most phone photos need.
const ENCODE=`$ProgressPreference='SilentlyContinue';Add-Type -AssemblyName System.Drawing
$codec=[Drawing.Imaging.ImageCodecInfo]::GetImageEncoders()|Where-Object{$_.MimeType -eq 'image/jpeg'}
$options=New-Object Drawing.Imaging.EncoderParameters 1
$options.Param[0]=New-Object Drawing.Imaging.EncoderParameter ([Drawing.Imaging.Encoder]::Quality),([long]$env:BRIDGE_QUALITY)
$turns=@{2='RotateNoneFlipX';3='Rotate180FlipNone';4='Rotate180FlipX';5='Rotate90FlipX';6='Rotate90FlipNone';7='Rotate270FlipX';8='Rotate270FlipNone'}
foreach($file in (ConvertFrom-Json $env:BRIDGE_IMAGES)){
  $image=$null;$canvas=$null;$draw=$null
  try{
    $image=[Drawing.Image]::FromFile($file.from)
    if($image.PropertyIdList -contains 274){$turn=$turns[[int]$image.GetPropertyItem(274).Value[0]];if($turn){$image.RotateFlip($turn)}}
    $scale=[Math]::Min(1.0,[double]$env:BRIDGE_SIDE/[Math]::Max($image.Width,$image.Height))
    $w=[int][Math]::Max(1,[Math]::Round($image.Width*$scale));$h=[int][Math]::Max(1,[Math]::Round($image.Height*$scale))
    $canvas=New-Object Drawing.Bitmap $w,$h,([Drawing.Imaging.PixelFormat]::Format24bppRgb)
    $draw=[Drawing.Graphics]::FromImage($canvas);$draw.Clear([Drawing.Color]::White)
    $draw.InterpolationMode='HighQualityBicubic';$draw.PixelOffsetMode='HighQuality'
    $draw.DrawImage($image,(New-Object Drawing.Rectangle 0,0,$w,$h))
    $canvas.Save($file.to,$codec,$options)
  }catch{}finally{foreach($x in $draw,$canvas,$image){if($x){$x.Dispose()}}}
}`;
export const encodeImages=(files,{side,quality})=>new Promise((resolve,reject)=>execFile(path.join(env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand',Buffer.from(ENCODE,'utf16le').toString('base64')],
  {windowsHide:true,timeout:120000,env:{...env,BRIDGE_IMAGES:JSON.stringify(files.map(({from,to})=>({from,to}))),BRIDGE_SIDE:String(side),BRIDGE_QUALITY:String(Math.round(quality*100))}},error=>error?reject(error):resolve()));
// The installer cannot signal the bridge, so it asks over HTTP with the token.
export const localShutdown=true;
export const STOP_SIGNALS=['SIGINT','SIGBREAK','SIGHUP'];
export const separateWindow=false;
