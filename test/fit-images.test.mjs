import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {deflateSync, crc32} from 'node:zlib';
import {fitImages, fittedUrl, MESSAGE_IMAGE_BYTES} from '../src/fit-images.mjs';
import {boundToolImages, assertModelInputFits} from '../src/image-history.mjs';
import {contentBlocks, userInput, historyFingerprint} from '../src/protocol.mjs';
import {keep} from '../src/history-memo.mjs';
import {host} from '../src/platform/index.mjs';

const MiB=1024*1024;
let n=0;
const photo=mib=>({type:'input_image',image_url:'data:image/jpeg;base64,'+String(n++).padStart(8,'0')+'A'.repeat(Math.round(mib*MiB/4)*4)});
const message=(count,mib=0.8)=>({type:'message',role:'user',content:[{type:'input_text',text:'my room'},...Array.from({length:count},()=>photo(mib))]});
// Stands in for the system's converter: each image comes out at size(quality) bytes.
const encoder=size=>{const calls=[];return Object.assign(async(files,{side,quality})=>{calls.push({files:files.length,side,quality});for(const f of files)fs.writeFileSync(f.to,Buffer.alloc(size(quality),7));},{calls});};
const PHOTO=q=>Math.round({0.75:447550,0.65:327179,0.58:265000,0.5:200000}[q]);

test('a message of 48 photos is prepared at full size and the best quality that fits',async()=>{
 const input=[message(48)],encode=encoder(PHOTO),logs=[];
 const before=historyFingerprint(input),original=input[0].content[1].image_url;
 assert.throws(()=>assertModelInputFits({input}),/more than Claude can take/);
 await fitImages(input,{encode,log:(event,x)=>logs.push({event,...x})});
 assert.ok(encode.calls.every(c=>c.side===2000));
 assert.equal(logs[0].event,'images_fitted');assert.equal(logs[0].images,48);assert.equal(logs[0].quality,0.58);
 // 0.65 is known not to fit from the first pass, so it is not tried.
 assert.deepEqual([...new Set(encode.calls.map(c=>c.quality))],[0.75,0.58]);
 const sent=userInput(input).filter(c=>c.type==='image');
 assert.equal(sent.length,48);assert.ok(sent.reduce((t,c)=>t+c.source.data.length,0)<=MESSAGE_IMAGE_BYTES);
 // The thread's history still reads the photos as the desktop sent them.
 assert.equal(input[0].content[1].image_url,original);assert.equal(historyFingerprint(input),before);
 assert.equal(contentBlocks(input[0].content)[1].source.data.length,original.length-23);
 const bounded=boundToolImages(input);assert.equal(bounded.input[0],input[0]);assertModelInputFits({input:bounded.input});
 // The same thread in a later request is not prepared again.
 const again=[structuredClone(input[0])],count=encode.calls.length;
 await fitImages(again,{encode});assert.equal(encode.calls.length,count);assert.equal(fittedUrl(again[0].content[1]),fittedUrl(input[0].content[1]));
});

test('fewer photos, and photos the converter cannot read, go as they came',async()=>{
 const few=[message(20)],encode=encoder(PHOTO);await fitImages(few,{encode});
 assert.equal(encode.calls.length,0);assert.equal(fittedUrl(few[0].content[1]),undefined);
 const broken=[message(30,0.55)];await fitImages(broken,{encode:async()=>{throw new Error('no converter');}});
 assert.equal(fittedUrl(broken[0].content[1]),undefined);assertModelInputFits({input:broken});
});

test('too many photos for one message are refused with the number that fits',async()=>{
 const input=[message(120)];await fitImages(input,{encode:encoder(PHOTO)});
 const bounded=boundToolImages(input);
 assert.throws(()=>assertModelInputFits({input:bounded.input}),error=>error.statusCode===413&&/^This message has 120 images.*About 66 like these fit\. Send them in batches of up to 66/.test(error.message));
 // The refused message stays in the thread. The next batch goes through.
 const next=[...input,message(60)];await fitImages(next,{encode:encoder(PHOTO)});
 const after=boundToolImages(next);assertModelInputFits({input:after.input});
 assert.equal(after.input[1],next[1]);assert.equal(after.userCutoff,120);assert.equal(after.input[0].content[0].text,'my room');
});

test('several batches in one turn: the newest stays whole, and the window holds while Claude works',async()=>{
 const input=[message(48),message(48)];keep(input);await fitImages(input,{encode:encoder(PHOTO)});
 let bounded=boundToolImages(input),moves=0;
 assert.equal(bounded.input[1],input[1]);assert.ok(bounded.userCutoff>0&&bounded.userCutoff<=48);assertModelInputFits({input:bounded.input});
 for(let i=0;i<60;i++) {
  input.push({type:'function_call_output',call_id:'s'+i,output:[{type:'input_text',text:'page '+i},photo(0.15)]});keep(input);
  const now=boundToolImages(input,bounded.cutoff,bounded.userCutoff);
  if(now.cutoff!==bounded.cutoff||now.userCutoff!==bounded.userCutoff)moves++;
  bounded=now;assert.equal(now.input[1],input[1]);assertModelInputFits({input:now.input});
 }
 assert.ok(moves<=3,'moved '+moves+' times');
});

function png(width,height) {
 const chunk=(type,data)=>{const body=Buffer.concat([Buffer.from(type),data]),out=Buffer.alloc(8+body.length);out.writeUInt32BE(data.length);body.copy(out,4);out.writeUInt32BE(crc32(body),4+body.length);return out;};
 const head=Buffer.alloc(13);head.writeUInt32BE(width);head.writeUInt32BE(height,4);head[8]=8;head[9]=2;
 // The left half is red and the right half blue.
 const row=Buffer.alloc(1+width*3);for(let x=0;x<width;x++)row[1+x*3+(x<width/2?0:2)]=255;
 return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',head),chunk('IDAT',deflateSync(Buffer.concat(Array(height).fill(row)))),chunk('IEND',Buffer.alloc(0))]);
}
const sizeOf=b=>{for(let i=2;i<b.length;){const k=b[i+1];if(k>=0xc0&&k<=0xc3)return [b.readUInt16BE(i+7),b.readUInt16BE(i+5)];i+=2+b.readUInt16BE(i+2);}};
test('the system converter keeps small images at their size, scales large ones and turns photos upright',{skip:!['darwin','win32'].includes(process.platform)},async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fit-images-test- '));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const at=name=>path.join(dir,name);
 fs.writeFileSync(at('small.in'),png(300,200));fs.writeFileSync(at('large.in'),png(2400,1200));fs.writeFileSync(at('bad.in'),'not an image');
 await host.encodeImages(['bad','small','large'].map(x=>({from:at(x+'.in'),to:at(x+'.jpg')})),{side:2000,quality:0.75});
 const small=fs.readFileSync(at('small.jpg'));assert.deepEqual(sizeOf(small),[300,200]);
 assert.deepEqual(sizeOf(fs.readFileSync(at('large.jpg'))),[2000,1000]);
 // A phone stores a portrait photo sideways with orientation 6.
 const exif=Buffer.from('ffe1002245786966000049492a00080000000100120103000100000006000000'+'00000000','hex');
 fs.writeFileSync(at('phone.in'),Buffer.concat([small.subarray(0,2),exif,small.subarray(2)]));
 await host.encodeImages([{from:at('phone.in'),to:at('phone.jpg')}],{side:2000,quality:0.75});
 assert.deepEqual(sizeOf(fs.readFileSync(at('phone.jpg'))),[200,300]);
});
