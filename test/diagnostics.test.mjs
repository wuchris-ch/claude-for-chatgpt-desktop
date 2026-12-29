import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {retryCause,resultProblem} from '../src/diagnostics.mjs';

const text=(...parts)=>parts.map(text=>({type:'input_text',text}));
test('a failed tool result is told apart by its first words, and nothing of it is kept',()=>{
 for(const [output,kind] of [
  [text('Script completed\nWall time 0.1 seconds\nOutput:\n','Error: only something a command printed'),null],
  [text('Script failed\nWall time 0.0 seconds\nOutput:\n','Script error:\nexec cell 12 not found'),'cell_not_found'],
  [text('Script failed\nWall time 0.0 seconds\nOutput:\n','Script error:\nwrite_stdin failed: Unknown process id 7'),'command_gone'],
  [text('Script failed\nWall time 0.1 seconds\nOutput:\n','Script error:\napply_patch verification failed: Failed to find expected lines'),'patch'],
  [text('Script failed\nWall time 0.1 seconds\nOutput:\n','Script error:\nSyntaxError: Unexpected token'),'script'],
  ['Script running with cell ID g1:2\nWall time 10 seconds\n',null],
  ['cell belongs to a stale code-mode host generation','stale_cell'],
  ['unsupported call: claude_bridge_checkpoint','unsupported'],
  ['aborted by user after 9.4s','aborted'],
  [text('Wall time: 0.5 seconds\nOutput:\n','Error: Playwright selector deadline exceeded'),'tool'],
  [text('Wall time: 0.5 seconds\nOutput:\nTimed out waiting for tab 3 to navigate'),'tool'],
  [text('Wall time: 0.5 seconds\nOutput:\n','Browser Use encountered an error interacting with this webpage'),'tool'],
  [text('Wall time: 0.5 seconds\nOutput:\n','No errors found'),null],
  [[{type:'input_image',image_url:'data:x'}],null],['',null],[null,null],[undefined,null],[{odd:1},null],
 ])assert.equal(resultProblem([output]),kind,JSON.stringify(output));
 assert.equal(resultProblem([[],'aborted by user after 1s']),'aborted');
});
test('only the start of a long result is looked at',()=>{
 const long='Script completed\n'+'x'.repeat(5e6)+'\nScript failed';
 const began=performance.now();for(let i=0;i<1000;i++)assert.equal(resultProblem([long]),null);
 assert.ok(performance.now()-began<200);
});
const retry=(session,attempt=1,delay=598.4)=>({session_id:session,attempt,retry_delay_ms:delay});
const entry=(code,attempt=1,delay=598,more={})=>JSON.stringify({type:'system',subtype:'api_error',error:{message:'Connection error.',formatted:'private words',connection:code&&{code,message:'private'},isNetworkDown:false,...more},retryInMs:delay,retryAttempt:attempt});
test('the cause of a lost connection comes from the end of the transcript of that session',async t=>{
 const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cause-'))),cwd=path.join(home,'empty work.space');fs.mkdirSync(cwd);
 t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
 const dir=path.join(home,'projects',cwd.replace(/[^a-zA-Z0-9]/g,'-'));fs.mkdirSync(dir,{recursive:true});
 const file=name=>path.join(dir,name+'.jsonl'),ask=(msg,waits=[1])=>retryCause(msg,cwd,{home,waits});
 fs.writeFileSync(file('a'),'{"type":"user","message":"'+'y'.repeat(200000)+'"}\n'+entry('ECONNRESET')+'\n'+entry('ENOTFOUND',2,60000,{isNetworkDown:true})+'\nnot json "subtype":"api_error"\n');
 assert.deepEqual(await ask(retry('a')),{cause:'ECONNRESET'});
 assert.deepEqual(await ask(retry('a',2,60000)),{cause:'ENOTFOUND',network_down:true});
 // Another retry's line is not taken for this one, and neither is a missing file.
 assert.deepEqual(await ask(retry('a',3,60000)),{});
 assert.deepEqual(await ask(retry('none')),{});assert.deepEqual(await ask(retry('../a')),{});assert.deepEqual(await ask({attempt:1}),{});
 fs.writeFileSync(file('b'),entry('has spaces and words')+'\n');assert.deepEqual(await ask(retry('b')),{});
 fs.writeFileSync(file('c'),entry(null)+'\n');assert.deepEqual(await ask(retry('c')),{});
 // The folder can be reached through another name.
 const other=path.join(home,'link');fs.symlinkSync(cwd,other,'junction');
 assert.deepEqual(await retryCause(retry('a'),other,{home,waits:[1]}),{cause:'ECONNRESET'});
 // The transcript can be a moment behind.
 setTimeout(()=>fs.writeFileSync(file('late'),entry('StreamSuspended')+'\n'),40);
 assert.deepEqual(await ask(retry('late'),[5,150]),{cause:'StreamSuspended'});
});
