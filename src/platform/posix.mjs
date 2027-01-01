// How the bridge runs Claude Code on macOS: signals, and files whose modes
// keep other users out.
import {execFile, spawn} from 'node:child_process';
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
// Writes each image as a JPEG of at most side px. ImageIO turns a photo upright
// by its orientation tag, which most phone photos need, and never enlarges one.
const ENCODE=`ObjC.import('Foundation');ObjC.import('ImageIO');
function run(argv) {
  const side=Number(argv[0]), quality=Number(argv[1]), url=file=>$.NSURL.fileURLWithPath($(file));
  for(let i=2;i+1<argv.length;i+=2)try {
    const source=$.CGImageSourceCreateWithURL(url(argv[i]),$());
    const image=$.CGImageSourceCreateThumbnailAtIndex(source,0,$({kCGImageSourceCreateThumbnailFromImageAlways:true,kCGImageSourceCreateThumbnailWithTransform:true,kCGImageSourceThumbnailMaxPixelSize:side}));
    const out=$.CGImageDestinationCreateWithURL(url(argv[i+1]),$('public.jpeg'),1,$());
    $.CGImageDestinationAddImage(out,image,$({kCGImageDestinationLossyCompressionQuality:quality}));
    $.CGImageDestinationFinalize(out);
  } catch {}
}`;
export const encodeImages=(files,{side,quality})=>new Promise((resolve,reject)=>execFile('/usr/bin/osascript',['-l','JavaScript','-e',ENCODE,String(side),String(quality),...files.flatMap(f=>[f.from,f.to])],{timeout:60000},error=>error?reject(error):resolve()));
export const localShutdown=false;
export const STOP_SIGNALS=['SIGINT','SIGTERM'];
// The separate Claude window, which src/window.mjs reopens, is a Mac feature.
export const separateWindow=true;
