// Files and permissions for the Windows installer.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {replaceFile} from '../../src/platform/windows.mjs';

const system32=path.join(process.env.SystemRoot??'C:\\Windows','System32');
export const sha=data=>createHash('sha256').update(data).digest('hex');
export const readOr=(file,fallback=null)=>{try{return fs.readFileSync(file);}catch(error){if(error.code==='ENOENT')return fallback;throw error;}};
export const readJson=(file,fallback=null)=>{const data=readOr(file);return data?JSON.parse(data.toString()):fallback;};

// The script goes in as an argument and values as environment variables, so a
// path with quotes, spaces or other scripts' letters needs no escaping.
export function powershell(script,values={}) {
  const prefix="$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.Encoding]::UTF8;";
  return execFileSync(path.join(system32,'WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand',Buffer.from(prefix+script,'utf16le').toString('base64')],
    {encoding:'utf8',windowsHide:true,env:{...process.env,...values},stdio:['ignore','pipe','pipe'],maxBuffer:16*1024*1024}).trim();
}

// Text that is not valid UTF-8 would change when written back.
export function decodeConfig(data) {
  const text=data.toString('utf8');
  if(!Buffer.from(text,'utf8').equals(data))throw new Error('Your config.toml is not valid UTF-8 text, so nothing was changed.');
  return text;
}
// Written beside the file and moved over it, so it is never half written. A
// link, as in a dotfiles folder, stays and its target is replaced.
export function writeAtomic(file,data) {
  let target=file;try{target=fs.realpathSync(file);}catch(error){if(error.code!=='ENOENT')throw error;}
  const temporary=target+'.bridge-tmp';
  fs.writeFileSync(temporary,data);
  try{replaceFile(temporary,target);}catch(error){fs.rmSync(temporary,{force:true});throw error;}
}

// Only this Windows account can open the folder and what is put in it.
// Inheritance is cut because the ChatGPT app gives its sandbox accounts access
// to folders in the user's profile.
export function makePrivate(dir) {
  fs.mkdirSync(dir,{recursive:true});
  const result=powershell(`
$me=[Security.Principal.WindowsIdentity]::GetCurrent().User
$acl=New-Object Security.AccessControl.DirectorySecurity
$acl.SetOwner($me)
$acl.SetAccessRuleProtection($true,$false)
$acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($me,'FullControl','ContainerInherit,ObjectInherit','None','Allow')))
[IO.Directory]::SetAccessControl($env:BRIDGE_DIR,$acl)
'ok'`,{BRIDGE_DIR:dir});
  if(result!=='ok'||!isPrivate(dir))throw new Error('Windows did not limit '+dir+' to your account. Nothing secret was written there.');
}
// Reads the permissions back: every entry must be this account.
export function isPrivate(target) {
  return powershell(`
$me=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$acl=if([IO.Directory]::Exists($env:BRIDGE_PATH)){[IO.Directory]::GetAccessControl($env:BRIDGE_PATH)}else{[IO.File]::GetAccessControl($env:BRIDGE_PATH)}
$rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
if($rules.Count -and -not @($rules|Where-Object{$_.IdentityReference.Value -ne $me}).Count){'private'}else{'shared'}`,{BRIDGE_PATH:target})==='private';
}
