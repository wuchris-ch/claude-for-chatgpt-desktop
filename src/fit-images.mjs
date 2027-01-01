import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {host} from './platform/index.mjs';

// Claude Code resizes each image to at most 2000 px a side and compresses it
// to a 500 KB budget before it sends a request (2.1.317: maxWidth 2000, byte
// budget 512000), so an image adds at most this much base64 to the request.
export const SENT_IMAGE_BYTES=Math.ceil(512000*4/3);
// Claude Code also keeps a request under about 25 MB. Past that it leaves
// images out without a word: on December 31, 2026, with 2.1.358, 53 of 90
// images reached the API, and the model still answered that it had 90.
// So a message whose images could pass this share of a request is prepared
// here, at the same 2000 px, and its real size is known before it is sent.
export const MESSAGE_IMAGE_BYTES=17*1024*1024;
const SIDE=2000;
// JPEG qualities, each with its usual size next to the first. Below the last
// one fine print suffers, so a message that still does not fit is refused with
// the number that does.
const PASSES=[[0.75,1],[0.65,0.74],[0.58,0.6],[0.5,0.46]];
const WORKERS=Math.max(1,Math.min(6,os.availableParallelism()-2)), CACHED=4;

const isImage=c=>c.type==='input_image'||c.type==='image';
export const imageParts=item=>(Array.isArray(item.output)?item.output:Array.isArray(item.content)?item.content:[]).filter(isImage);
export const rawBytes=c=>Buffer.byteLength(c.image_url??c.data??'');
// The prepared copy of an image. The item itself stays as the desktop sent it,
// since a thread's history is matched on it.
const fitted=new WeakMap();
export const fittedUrl=c=>fitted.get(c);
export const sentBytes=c=>Math.min(fitted.get(c)?.length??rawBytes(c),SENT_IMAGE_BYTES);

const bytesOf=c=>{const data=c.data??/^data:image\/[^;,]+;base64,([\s\S]+)$/.exec(c.image_url??'')?.[1];return data?Buffer.from(data,'base64'):null;};
async function prepare(parts,encode) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'claude-bridge-images-'));
  try {
    const jobs=parts.map((c,i)=>{const bytes=bytesOf(c);if(!bytes)return null;const from=path.join(dir,i+'.in');fs.writeFileSync(from,bytes,{mode:0o600});return {from,to:path.join(dir,i+'.jpg'),i};}).filter(Boolean);
    let first=null;
    for(const [n,[quality,share]] of PASSES.entries()) {
      if(first!==null&&n<PASSES.length-1&&first*share>MESSAGE_IMAGE_BYTES)continue;
      for(const job of jobs)fs.rmSync(job.to,{force:true});
      await Promise.all(Array.from({length:Math.min(WORKERS,jobs.length)},(_,k)=>encode(jobs.filter((_,i)=>i%WORKERS===k),{side:SIDE,quality}).catch(()=>{})));
      const sizes=parts.map(rawBytes);
      // An image the system cannot read, or that is smaller as it is, goes as it came.
      const made=jobs.filter(job=>{let size;try{size=fs.statSync(job.to).size;}catch{return false;}const sent=Math.ceil(size/3)*4+23;if(!size||sent>=sizes[job.i])return false;sizes[job.i]=sent;return true;});
      const total=sizes.reduce((sum,x)=>sum+Math.min(x,SENT_IMAGE_BYTES),0);
      first??=total;
      if(total<=MESSAGE_IMAGE_BYTES)return {quality,total,urls:new Map(made.map(job=>[job.i,'data:image/jpeg;base64,'+fs.readFileSync(job.to).toString('base64')]))};
      if(n===PASSES.length-1)return {total,fits:Math.floor(parts.length*MESSAGE_IMAGE_BYTES/total)};
    }
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
}

// Over HTTP each step of a turn brings the whole thread again as new objects.
const cached=new Map();
const keyOf=parts=>{const hash=createHash('sha256');for(const c of parts)hash.update(c.image_url??c.data??'').update('\n');return hash.digest('hex');};
const refused=new WeakMap();
// How many images like these fit in one message, for one that was refused.
export const imagesThatFit=item=>refused.get(item)??null;

export async function fitImages(input,{encode=host.encodeImages,log=()=>{}}={}) {
  for(const item of input) {
    const parts=imageParts(item);
    if(parts.length<2||refused.has(item)||parts.some(c=>fitted.has(c)))continue;
    const before=parts.reduce((sum,c)=>sum+Math.min(rawBytes(c),SENT_IMAGE_BYTES),0);
    if(before<=MESSAGE_IMAGE_BYTES)continue;
    const key=keyOf(parts);let result=cached.get(key);
    if(!result) {
      const start=Date.now();
      result=await prepare(parts,encode);
      log('images_fitted',{images:parts.length,bytes:result.total,...(result.urls?{quality:result.quality}:{fits:result.fits}),ms:Date.now()-start});
    }
    cached.delete(key);cached.set(key,result);
    while(cached.size>CACHED)cached.delete(cached.keys().next().value);
    if(result.urls)for(const [i,url] of result.urls)fitted.set(parts[i],url);
    else refused.set(item,result.fits);
  }
}
