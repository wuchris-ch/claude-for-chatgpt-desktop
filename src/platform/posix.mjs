// How the bridge runs Claude Code on macOS: signals, and files whose modes
// keep other users out.
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CLAUDE_FALLBACK_DIRS=[path.join(os.homedir(),'.local/bin'),'/opt/homebrew/bin','/usr/local/bin'];
export function claudeIn(dir) {
  const file=path.join(dir,'claude');
  try{fs.accessSync(file,fs.constants.X_OK);if(fs.statSync(file).isFile())return file;}catch{}
  return null;
}
export const envName=name=>name;
export const spawnClaude=(bin,args,options)=>spawn(bin,args,options);
export const stopClaude=(child,signal)=>child.kill(signal);
export const replaceFile=(from,to)=>fs.renameSync(from,to);
export const localShutdown=false;
export const STOP_SIGNALS=['SIGINT','SIGTERM'];
// The separate Claude window, which src/window.mjs reopens, is a Mac feature.
export const separateWindow=true;
