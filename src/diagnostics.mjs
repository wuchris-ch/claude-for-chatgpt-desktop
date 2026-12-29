import {realpathSync} from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// What the log says about a problem, by its kind and never by its content.

// Claude Code 2.1.354 reports every lost connection as "unknown" on its output
// and writes the cause to its transcript at the same moment: ECONNRESET,
// ENOTFOUND, or StreamSuspended when the computer slept. The last lines of the
// transcript are read only after such a retry.
const TAIL=65536,WAITS=[200,1300];
const transcript=(session,cwd,home)=>path.join(home,'projects',cwd.replace(/[^a-zA-Z0-9]/g,'-'),`${session}.jsonl`);
async function readCause(file,msg) {
  const open=await fs.open(file);
  try {
    const {size}=await open.stat(),length=Math.min(size,TAIL),{buffer}=await open.read(Buffer.alloc(length),0,length,size-length);
    for(const line of buffer.toString('utf8').split('\n').reverse()) {
      if(!line.includes('"subtype":"api_error"'))continue;
      let entry;try{entry=JSON.parse(line);}catch{continue;}
      if(entry.retryAttempt!==msg.attempt||Math.round(entry.retryInMs)!==Math.round(msg.retry_delay_ms))continue;
      const code=entry.error?.connection?.code;
      return typeof code==='string'&&/^[\w.-]{1,60}$/.test(code)?{cause:code,...(entry.error.isNetworkDown?{network_down:true}:{})}:{};
    }
    return null;
  } finally {await open.close();}
}
export async function retryCause(msg,cwd,{home=process.env.CLAUDE_CONFIG_DIR||path.join(os.homedir(),'.claude'),waits=WAITS}={}) {
  if(typeof msg.session_id!=='string'||!/^[\w-]+$/.test(msg.session_id))return {};
  // The two ways to resolve a folder differ on a short Windows name like RUNNER~1.
  const places=new Set([cwd]);for(const resolve of [realpathSync,fs.realpath])try{places.add(await resolve(cwd));}catch{}
  for(const ms of waits) {
    await new Promise(resolve=>setTimeout(resolve,ms).unref());
    for(const place of places) {
      const found=await readCause(transcript(msg.session_id,place,home),msg).catch(()=>null);
      if(found)return found;
    }
  }
  return {};
}

// The desktop marks no result as failed. These are the openings of its failed
// results in 15,000 calls from December 24 to 28, 2026. A shell command that
// ran and returned an error code counts as a call that worked.
const HEAD=400;
const KINDS=[
  ['cell_not_found',/^Script failed\n[^]*?exec cell \S+ not found/],
  ['command_gone',/^Script failed\n[^]*?Unknown process id/],
  ['patch',/^Script failed\n[^]*?apply_patch verification failed/],
  ['script',/^Script failed\b/],
  ['stale_cell',/^cell belongs to a stale/],
  ['unsupported',/^unsupported call: /],
  ['aborted',/^aborted by user\b/],
  ['tool',/^Wall time: [^\n]*\n(?:\n*Output:\n+)?(?:ERR )?(?:\w*Error\b|tool call error:|Computer Use server error|Browser Use encountered an error|js execution timed out|Timed out )/],
];
export function resultProblem(outputs) {
  let head='';
  for(const output of outputs) {
    for(const part of typeof output==='string'?[{text:output}]:Array.isArray(output)?output:[]) {
      if(typeof part?.text==='string')head+=part.text.slice(0,HEAD-head.length)+'\n';
      if(head.length>=HEAD)break;
    }
    if(head)break;
  }
  return KINDS.find(([,pattern])=>pattern.test(head))?.[0]??null;
}
