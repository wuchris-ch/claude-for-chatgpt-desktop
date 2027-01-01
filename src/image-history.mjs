import {digest, isResult, isCheckpoint} from './protocol.mjs';
import {jsonBytes} from './large-json.mjs';
import {listBytes, memo} from './history-memo.mjs';
import {imageParts, rawBytes, sentBytes, imagesThatFit} from './fit-images.mjs';

// Keep a stable window until a high-water mark is reached. Pruning in batches
// avoids rebuilding the native session after every subsequent screenshot.
const HIGH_BYTES=16*1024*1024, LOW_BYTES=8*1024*1024;
const HIGH_COUNT=200, LOW_COUNT=100;
// Claude Code sends at most about 25 MB and leaves out images past that.
const LIMIT=23.5*1024*1024;
// The whole request has its own window below the limit. Pasted screenshots are
// several MiB each and are not part of the tool window.
const HIGH_TOTAL=22*1024*1024, LOW_TOTAL=12*1024*1024;
const isImage=c=>c.type==='input_image'||c.type==='image';
// An image counts at the size Claude Code sends (see fit-images.mjs). Counted
// at the desktop's size, renders of 3 MiB each filled the window on almost
// every tool call on November 4, and each fill rebuilt the session.
// The size of each image in an item, as it arrived and as it is sent.
const imageSizes=memo(item=>imageParts(item).map(c=>({raw:rawBytes(c),bytes:sentBytes(c)})));
// How much smaller the input is once its images are compressed.
const compressed=input=>input.reduce((total,item)=>total+imageSizes(item).reduce((t,c)=>t+c.raw-c.bytes,0),0);
const isUserMessage=item=>item.type==='message'&&item.role==='user'&&Array.isArray(item.content);
// A turn ends with the model's final answer, or with a Stop, which the desktop
// notes as <turn_aborted>. Commentary and tool calls happen inside the turn.
const isTurnEnd=item=>item.type==='message'&&(item.role==='assistant'&&item.phase!=='commentary'||
  ['developer','system'].includes(item.role)&&JSON.stringify(item.content??'').includes('<turn_aborted'));
// A compaction keeps the user's earlier messages ahead of its checkpoint and
// drops the answers between them, so no turn in them reads as finished (see
// isCheckpoint).

export function boundToolImages(input, cutoff=0, userCutoff=0, overhead=0) {
  // Attachments since the model last finished a turn are the current request
  // and always stay, as does the newest tool image. Counting from its last tool
  // call instead dropped screenshots the user had just attached once Claude's
  // own screenshots in the same turn filled the window, and rebuilt the
  // session in the middle of the turn.
  let current=input.findLastIndex(isTurnEnd);
  // The messages a compaction kept are earlier turns, apart from the newest,
  // which a compaction in the middle of a turn keeps for that turn. Reading
  // them all as the current request kept 31 MiB of screenshots after a
  // compaction on November 4, and every request after it failed.
  const compaction=input.findLastIndex(isCheckpoint);
  if(compaction>current)current=Math.max(current,input.findLastIndex((item,position)=>position<compaction&&isUserMessage(item))-1);
  const images=[], userImages=[];
  input.forEach((item,position)=> {
    if(isResult(item)&&Array.isArray(item.output))for(const {bytes} of imageSizes(item))images.push({position,bytes});
    if(isUserMessage(item))for(const {bytes} of imageSizes(item))userImages.push({position,bytes});
  });
  // Attachments of earlier turns, and those of the current one apart from its
  // newest message that has any.
  const earlier=userImages.filter(x=>x.position<=current).length, newest=userImages.at(-1)?.position;
  const spare=Math.max(earlier,userImages.filter(x=>x.position<newest).length);
  const sum=list=>list.reduce((total,x)=>total+x.bytes,0);
  cutoff=Math.min(cutoff,images.length);userCutoff=Math.min(userCutoff,spare);
  let bytes=sum(images.slice(cutoff));
  if(bytes>HIGH_BYTES||images.length-cutoff>HIGH_COUNT) {
    while(cutoff<images.length-1&&(bytes>LOW_BYTES||images.length-cutoff>LOW_COUNT))bytes-=images[cutoff++].bytes;
  }
  let total=overhead+listBytes(input)-compressed(input)-sum(images.slice(0,cutoff))-sum(userImages.slice(0,userCutoff));
  if(total>HIGH_TOTAL) {
    // Past the request window, the oldest earlier image goes first, whether
    // a tool returned it or the user attached it.
    while(total>LOW_TOTAL) {
      const tool=cutoff<images.length-1?images[cutoff]:null, user=userCutoff<earlier?userImages[userCutoff]:null;
      if(user&&(!tool||user.position<tool.position))total-=userImages[userCutoff++].bytes;
      else if(tool)total-=images[cutoff++].bytes;
      else break;
    }
    // Several large batches of photos in one turn: the older ones give way,
    // rather than the request failing until the thread is compacted.
    if(total>LIMIT)while(total>LOW_TOTAL&&userCutoff<spare)total-=userImages[userCutoff++].bytes;
  }
  let index=0, userIndex=0;
  const bounded=input.map(item=> {
    if(isResult(item)&&Array.isArray(item.output)) {
      const output=item.output.map(c=> {
        if(!isImage(c)||index++>=cutoff)return c;
        return {type:'input_text',text:`[Earlier tool image ${digest(c).slice(0,12)} omitted from model context to bound screenshot history. Its accompanying text is retained; the original image remains in the desktop transcript. Request a fresh image if needed.]`};
      });
      // The same item while nothing is left out, so its size stays known.
      return output.every((c,i)=>c===item.output[i])?item:{...item,output};
    }
    if(isUserMessage(item)&&userIndex<userCutoff)return {...item,content:item.content.map(c=> {
      if(!isImage(c)||userIndex++>=userCutoff)return c;
      return {type:'input_text',text:`[Earlier attached image ${digest(c).slice(0,12)} omitted from model context to keep the request under the size limit. Its surrounding text is retained; the original remains in the desktop transcript.]`};
    })};
    return item;
  });
  return {input:bounded,cutoff,userCutoff};
}

export function assertModelInputFits(body) {
  if(jsonBytes({...body,input:[]})-2+listBytes(body.input)-compressed(body.input)<=LIMIT)return;
  const many=body.input.findLast(item=>isUserMessage(item)&&imageParts(item).length), fits=many&&imagesThatFit(many);
  throw Object.assign(new Error(fits
    ?`This message has ${imageParts(many).length} images, more than Claude can take in one message at full quality. About ${fits} like these fit. Send them in batches of up to ${fits}, one message at a time.`
    :'This is more than Claude can take in one request, even with earlier images left out. Send less text or fewer images in one message, or compact the chat.'),{statusCode:413,tooLarge:true});
}
