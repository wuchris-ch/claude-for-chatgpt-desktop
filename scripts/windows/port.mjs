// The bridge's local port. Windows can take a port away: Hyper-V and WSL
// reserve blocks of 100 that may change at every restart, and a program or
// another account's bridge can hold it.
import net from 'node:net';
import path from 'node:path';
import {readJson, readOr, writeAtomic} from './files.mjs';
import {pickerOn, pickerStatus} from './picker.mjs';

export const FIRST_PORT=19480;
const NEAR=20;
// The later ones are far apart, so that no reserved block covers them all.
const PORTS=[...Array.from({length:NEAR},(_,i)=>FIRST_PORT+i),19880,21480,23480,29480,33480,39480,43480];
const free=port=>new Promise(resolve=>{const s=net.createServer();s.once('error',()=>resolve(false));s.listen(port,'127.0.0.1',()=>s.close(()=>resolve(true)));});
export async function pickPort(preferred) {
  for(const port of new Set([preferred,...PORTS]))if(await free(port))return port;
  return null;
}

// After a few failed starts on a port that stays taken, the service moves the
// bridge and the app's setting to a free one. The app reads the setting when
// it starts, and after a restart of the PC the service usually comes first.
export const portTaken=error=>/\blisten (EADDRINUSE|EACCES)\b/.exec(error??'')?.[1]??null;
export async function movePort(runtime) {
  const file=path.join(runtime,'launch.json'),launch=readJson(file);
  const port=await pickPort(launch.port);
  if(!port||port===launch.port)return null;
  const codex=readJson(path.join(runtime,'picker.json'))?.codex_home;
  if(codex&&pickerStatus({codex}))pickerOn({codex,runtime,port,key:readOr(path.join(runtime,'gateway-key')).toString().trim()});
  writeAtomic(file,JSON.stringify({...launch,port},null,2));
  return port;
}
