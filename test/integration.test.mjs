import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {zstdCompressSync} from 'node:zlib';
import {startBridge,pruneResponseCache,pruneToolSets,evictIdleSessions,findClaude} from '../src/server.mjs';
import {openCheckpoint,sealCheckpoint} from '../src/protocol.mjs';
import {parseModels} from '../src/models.mjs';
const MODEL='claude-opus';
const fixture=fileURLToPath(new URL('./fake-claude.mjs',import.meta.url));fs.chmodSync(fixture,0o755);
const tools=[{type:'custom',name:'exec',description:'test'}];
const request=(text,id='user1')=>({model:MODEL,stream:true,tools,instructions:'fixture',input:[{type:'message',id,role:'user',content:[{type:'input_text',text}]}]});
const events=text=>text.split('\n').filter(x=>x.startsWith('data: ')).map(x=>JSON.parse(x.slice(6)));
const output=text=>events(text).findLast(x=>x.type==='response.completed')?.response.output;
async function setup(t,options={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'claude-bridge-test-'));const logs=[];
 const b=await startBridge({stateDir:dir,token:'fixture-secret',port:0,claude:fixture,log:(event,data)=>logs.push({event,...data}),...options});
 t.after(async()=>{await b.close();fs.rmSync(dir,{recursive:true,force:true,maxRetries:30,retryDelay:100});});
 const post=(body,extra={})=>fetch(b.url+'/v1/responses',{method:'POST',headers:{Authorization:'Bearer fixture-secret','Content-Type':'application/json','thread-id':'fixture',...extra.headers},body:JSON.stringify(body),...extra});
 return {b,dir,logs,post};
}
test('native MCP tool cycle, images, and duplicate HTTP response replay',async t=>{
 const {post,dir}=await setup(t);const first=request('invoke-tool');
 const a=await(await post(first)).text();const call=output(a)[0];
 assert.equal(call.type,'custom_tool_call');assert.equal(call.input,'text("hello");\ntext(42);');
 assert.equal(await(await post(first)).text(),a);
 const second={...first,input:[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:[{type:'input_text',text:'42'},{type:'input_image',image_url:'data:image/png;base64,YQ=='}]}]};
 const result=await(await post(second)).text();assert.match(JSON.stringify(output(result)),/image/);assert.match(JSON.stringify(output(result)),/YQ==/);
 assert.equal(fs.readFileSync(path.join(dir,'fake-starts'),'utf8').trim().split('\n').length,1);
 assert.equal(await(await post(second)).text(),result);
 const cached=fs.readdirSync(path.join(dir,'response-cache'));
 assert.ok(cached.every(x=>x.endsWith('.sealed')));
 assert.ok(cached.every(x=>!fs.readFileSync(path.join(dir,'response-cache',x),'utf8').includes('RESULT')));
});
test('aborting a stream cancels inference and the next turn recovers from desktop history',async t=>{
 const {post,logs}=await setup(t);const abort=new AbortController();
 const res=await post(request('slow-response'),{signal:abort.signal});const reader=res.body.getReader();
 let got='';while(!got.includes('waiting')){const {value}=await reader.read();got+=new TextDecoder().decode(value);}
 abort.abort();
 for(let i=0;i<40&&!logs.some(x=>x.event==='claude_exit');i++)await new Promise(r=>setTimeout(r,25));
 const next=await(await post(request('continue after interruption','user2'))).text();
 assert.ok(output(next));assert.ok(logs.some(x=>x.event==='interrupted_turn_recovery'));
});
test('a WebSocket attempt on the window provider gets 404, so the app falls back to HTTP',async t=>{
 const {b}=await setup(t);const {port}=new URL(b.url);
 const socket=net.connect(Number(port),'127.0.0.1');t.after(()=>socket.destroy());
 let data='';socket.on('data',d=>data+=d);await new Promise(r=>socket.once('connect',r));
 socket.write('GET /v1/responses HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer fixture-secret\r\n\r\n');
 for(let i=0;i<100&&!data.includes('\r\n');i++)await new Promise(r=>setTimeout(r,10));
 assert.match(data,/^HTTP\/1\.1 404/);
});
test('a Claude process that keeps running after its turn is stopped, so the next turn does not wait forever',async t=>{
 const {post,logs}=await setup(t,{exitGraceMs:300});
 const first=request('linger-after-turn');
 const a=output(await(await post(first)).text());assert.ok(a);
 for(let i=0;i<200&&!logs.some(x=>x.event==='claude_exit');i++)await new Promise(r=>setTimeout(r,10));
 assert.ok(logs.some(x=>x.event==='claude_exit_overdue'));
 assert.ok(output(await(await post({...first,input:[...first.input,...a,...request('next','user2').input]})).text()));
});
test('an unreadable session record is set aside and the thread is imported again',async t=>{
 const {post,dir,logs}=await setup(t);const first=request('hello');
 const a=output(await(await post(first)).text());
 for(let i=0;i<200&&!logs.some(x=>x.event==='claude_exit');i++)await new Promise(r=>setTimeout(r,10));
 const record=fs.readdirSync(dir).find(x=>/^[0-9a-f]{64}\.json$/.test(x));
 fs.writeFileSync(path.join(dir,record),'{"claudeId":');
 const {post:again,logs:after}=await setup(t,{stateDir:dir});
 assert.ok(output(await(await again({...first,input:[...first.input,...a,...request('still there?','user2').input]})).text()));
 assert.ok(after.some(x=>x.event==='session_record_unreadable'));
 assert.ok(fs.existsSync(path.join(dir,record+'.unreadable')));
});
test('wrong model, missing authentication, and browser origins are rejected',async t=>{
 const {b,post}=await setup(t);
 assert.equal((await fetch(b.url+'/health')).status,401);
 assert.equal((await fetch(b.url+'/health',{headers:{Authorization:'Bearer fixture-secret',Origin:'https://example.com'}})).status,403);
 assert.equal((await post({...request('x'),model:'some-other-model'})).status,400);
});
test('an idle keep-alive connection stays open past Node\'s default timeout, so a reused socket is not reset',async t=>{
 const {b}=await setup(t);const {port}=new URL(b.url);
 const socket=net.connect(Number(port),'127.0.0.1');t.after(()=>socket.destroy());
 let data='',closed=false;socket.on('data',d=>data+=d);socket.on('close',()=>closed=true);
 const ask=()=>socket.write('GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer fixture-secret\r\nConnection: keep-alive\r\n\r\n');
 await new Promise(r=>socket.once('connect',r));ask();
 for(let i=0;i<40&&!data.includes('"status":"ok"');i++)await new Promise(r=>setTimeout(r,25));
 await new Promise(r=>setTimeout(r,6500));
 assert.equal(closed,false);data='';ask();
 for(let i=0;i<40&&!data.includes('"status":"ok"');i++)await new Promise(r=>setTimeout(r,25));
 assert.match(data,/"status":"ok"/);
});
test('authenticated desktop zstd requests use a separate bridge header',async t=>{
 const {b}=await setup(t);const res=await fetch(b.url+'/v1/responses',{method:'POST',headers:{'X-Claude-Bridge-Key':'fixture-secret',Authorization:'Bearer desktop-token-not-forwarded','Content-Type':'application/json','Content-Encoding':'zstd','thread-id':'compressed'},body:zstdCompressSync(Buffer.from(JSON.stringify(request('compressed input'))))});
 assert.match(JSON.stringify(output(await res.text())),/compressed input/);
});
test('non-JSON desktop requests name their endpoint instead of failing as bad JSON',async t=>{
 const {b,logs}=await setup(t);
 const res=await fetch(b.url+'/v1/audio/transcriptions',{method:'POST',headers:{Authorization:'Bearer fixture-secret','Content-Type':'multipart/form-data; boundary=x'},body:'--x\r\nContent-Disposition: form-data; name="file"\r\n\r\nabc\r\n--x--'});
 assert.equal(res.status,404);assert.match((await res.json()).error.message,/\/v1\/audio\/transcriptions/);
 assert.deepEqual(logs.find(x=>x.event==='unsupported_body'),{event:'unsupported_body',path:'/v1/audio/transcriptions',content_type:'multipart/form-data',bytes:62});
});
test('helper agents receive agent_message tasks and follow-ups as input',async t=>{
 const {post,logs}=await setup(t);
 const task=(id,text,author='/root',recipient='/root/task_b')=>({type:'agent_message',id,author,recipient,content:[{type:'input_text',text:'Message Type: NEW_TASK\nTask name: '+recipient+'\nSender: '+author+'\nPayload:\n'},{type:'encrypted_content',encrypted_content:text}]});
 const first={model:MODEL,stream:true,tools,instructions:'fixture',input:[{type:'message',id:'env',role:'user',content:[{type:'input_text',text:'<environment_context/>'}]},task('amsg_1','echo-input first task')]};
 const a=await(await post(first)).text();
 const reply=output(a);assert.match(reply[0].content[0].text,/<agent_message author=\\"\/root\\" recipient=\\"\/root\/task_b\\">/);assert.match(reply[0].content[0].text,/echo-input first task/);
 const second={...first,input:[...first.input,...reply,task('amsg_2','echo-input follow-up')]};
 const b=await(await post(second)).text();
 const text=output(b)[0].content[0].text;assert.match(text,/follow-up/);assert.doesNotMatch(text,/first task/);
 assert.ok(!logs.some(x=>x.event==='request_error'));
});
test('encrypted compaction checkpoints survive restarts and reject tampering',()=>{
 const checkpoint=sealCheckpoint('Remember amber pine 742','secret');
 assert.equal(openCheckpoint(checkpoint,'secret'),'Remember amber pine 742');
 assert.throws(()=>openCheckpoint(checkpoint,'different-secret'));
 assert.throws(()=>openCheckpoint(checkpoint.slice(0,-5)+'aaaaa','secret'));
});
test('edited messages, undo, and regeneration rebuild from authoritative history',async t=>{
 const {post,logs}=await setup(t);
 const first=request('original message');const a=output(await(await post(first)).text());
 const second={...first,input:[...first.input,...a,...request('next message','user2').input]};
 await(await post(second)).text();
 assert.equal(logs.filter(x=>x.event==='claude_start').at(-1).resume,true);
 const edited=request('edited message');
 const result=await(await post(edited)).text();assert.match(JSON.stringify(output(result)),/edited message/);
 assert.equal(logs.filter(x=>x.event==='claude_start').at(-1).resume,false);
 // A different desktop turn with the same body means regenerate, not a retry.
 await(await post(edited,{headers:{Authorization:'Bearer fixture-secret','Content-Type':'application/json','thread-id':'fixture','x-codex-turn-metadata':JSON.stringify({turn_id:'regenerated'})}})).text();
 assert.equal(logs.filter(x=>x.event==='claude_start').at(-1).resume,false);
 const undone={...first,input:[...first.input,...a,...request('different branch','user3').input]};
 const undoResult=await(await post(undone)).text();assert.match(JSON.stringify(output(undoResult)),/different branch/);
 assert.equal(logs.filter(x=>x.event==='claude_start').at(-1).resume,false);
 assert.equal(logs.filter(x=>x.event==='history_branch_rebuilt').length,3);
});
test('HTTP tool requests arriving before native stdout are matched once',async t=>{
 const {post,logs}=await setup(t);const first=request('racing-tool');
 const call=output(await(await post(first)).text())[0];
 const second={...first,input:[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'race resolved'}]};
 const final=output(await(await post(second)).text());
 assert.match(JSON.stringify(final),/race resolved/);assert.equal(logs.some(x=>x.event==='error'),false);
});
test('malformed continuation fails without poisoning subsequent requests',async t=>{
 const {post}=await setup(t);const first=request('invoke-tool');
 const call=output(await(await post(first)).text())[0];
 await(await post({...first,input:[...first.input,call]})).text();
 const retry=request('recovered','user2');
 assert.ok(output(await(await post(retry)).text()));
});
test('response cache removes expired and legacy plaintext files',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-cache-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:30,retryDelay:100}));
 for(const name of ['old.sealed','current.sealed','legacy.sse'])fs.writeFileSync(path.join(dir,name),'fixture');
 fs.utimesSync(path.join(dir,'old.sealed'),new Date(0),new Date(0));
 pruneResponseCache(dir);
 assert.deepEqual(fs.readdirSync(dir),['current.sealed']);
});

const resumed=final=>{const text=final.find(x=>x.type==='message').content[0].text;assert.match(text,/^RESUMED /);return JSON.parse(text.slice(8));};
// The stored record of the first native session started in a test.
const record=(dir,logs)=>JSON.parse(fs.readFileSync(path.join(dir,fs.readdirSync(dir).find(x=>x.startsWith(logs.find(e=>e.event==='claude_start').session)&&x.endsWith('.json'))),'utf8'));
async function stopWhileStreaming(post,body,logs) {
 const abort=new AbortController();const reader=(await post(body,{signal:abort.signal})).body.getReader();let got='';
 while(!got.includes('waiting')){const {value}=await reader.read();got+=new TextDecoder().decode(value);}
 abort.abort();await waitUntil(()=>logs.some(x=>x.event==='claude_exit'));
}
async function waitUntil(predicate) {
 for(let i=0;i<200;i++){if(predicate())return;await new Promise(r=>setTimeout(r,10));}
 assert.fail('Timed out waiting for fixture condition');
}
test('native tool timeout is recovered without losing a retry or rerunning an observed tool',async t=>{
 const {post,logs,b}=await setup(t);const first=request('timeout-tool');
 const call=output(await(await post(first)).text())[0];
 await waitUntil(()=>logs.some(x=>x.event==='error'));
 const next={...first,input:[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'already executed: 323'}]};
 const final=output(await(await post(next)).text());
 assert.match(JSON.stringify(final),/already executed: 323/);
 assert.equal(logs.filter(x=>x.event==='tool_call').length,1);
 assert.ok(logs.some(x=>x.event==='interrupted_turn_recovery'));
 await waitUntil(()=>[...b.sessions.values()].every(s=>!s.child));
});
test('immediate continuation after Stop waits for the cancelled process to close',async t=>{
 const {post,b,logs,dir}=await setup(t);const first=request('stop-after-tool');
 const call=output(await(await post(first)).text())[0];
 const history=[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'323'}];
 const abort=new AbortController();const res=await post({...first,input:history},{signal:abort.signal});
 const reader=res.body.getReader();let chunks='';
 while(!chunks.includes('waiting after tool')){const {value}=await reader.read();chunks+=new TextDecoder().decode(value);}
 abort.abort();
 await waitUntil(()=>[...b.sessions.values()][0].stopping);
 assert.ok([...b.sessions.values()][0].child,'Fixture must still be exiting when continuation starts');
 const final=output(await(await post({...first,input:[...history,...request('continue now','user2').input]})).text());
 const report=resumed(final);
 assert.match(report.request,/turn_stopped.*continue now/);
 // The result Claude already received is not sent again.
 assert.doesNotMatch(report.request,/323/);
 assert.equal(report.resume,record(dir,logs).claudeId);
 assert.ok(logs.some(x=>x.event==='stopped_turn_resumed'));assert.equal(logs.some(x=>x.event==='interrupted_turn_recovery'),false);
 assert.equal(logs.filter(x=>x.event==='claude_start').length,2);
});
test('a new user message can abandon a tool cycle that has no result',async t=>{
 const {post,logs,dir}=await setup(t);const first=request('invoke-tool');
 const a=output(await(await post(first)).text());
 const next={...first,input:[...first.input,...a,...request('That tool was stopped. Answer this new message.','u2').input]};
 const report=resumed(output(await(await post(next)).text()));
 assert.match(report.request,/turn_stopped.*already reached the host.*Answer this new message/);assert.doesNotMatch(report.request,/invoke-tool/);
 assert.equal(report.resume,record(dir,logs).claudeId);
 assert.ok(logs.some(x=>x.event==='cancel'&&x.reason==='tool_cycle_interrupted'));
 assert.ok(logs.some(x=>x.event==='stopped_turn_resumed'&&x.items===1));
 assert.equal(logs.filter(x=>x.event==='tool_call').length,1);
});
test('a message the desktop resends after cancelling a streaming response reaches the session as a mid-turn message',async t=>{
 const {post,logs,dir}=await setup(t);const first=request('slow-response');
 await stopWhileStreaming(post,first,logs);
 const report=resumed(output(await(await post({...first,input:[...first.input,...request('keep both?','user2').input]})).text()));
 assert.match(report.request,/turn_stopped>The desktop restarted your response to deliver the message below.*The user did not stop you.*keep both\?.*The user sent this while you were working/);
 assert.doesNotMatch(report.request,/stopped before it finished|current_time|slow-response/);
 assert.equal(report.resume,record(dir,logs).claudeId);
 assert.ok(logs.some(x=>x.event==='stopped_turn_resumed'&&x.steer===true));
});
test('Stop during a response resumes the native session with only what came after',async t=>{
 const {post,logs,dir}=await setup(t);const first=request('slow-response');
 await stopWhileStreaming(post,first,logs);
 const note={type:'message',role:'developer',content:[{type:'input_text',text:'<turn_aborted>The user interrupted the previous turn.</turn_aborted>'}]};
 const report=resumed(output(await(await post({...first,input:[...first.input,note,...request('continue after stop','user2').input]})).text()));
 assert.match(report.request,/turn_stopped.*stopped before it finished.*developer_message.*turn_aborted.*continue after stop/);
 assert.match(report.request,/continue after stop.*current_time>It is .*Your last reply ended less than a minute ago\./);
 assert.doesNotMatch(report.request,/slow-response|Continue the task|reached the host/);
 assert.equal(report.resume,record(dir,logs).claudeId);
 assert.ok(logs.some(x=>x.event==='stopped_turn_resumed'&&x.items===2));
});
test('a turn cut off by a bridge restart resumes when the desktop retries it',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'claude-bridge-test-'));const logs=[];let b;
 t.after(async()=>{await b?.close();fs.rmSync(dir,{recursive:true,force:true,maxRetries:30,retryDelay:100});});
 const start=()=>startBridge({stateDir:dir,token:'fixture-secret',port:0,claude:fixture,log:(event,data)=>logs.push({event,...data})});
 const poster=b=>(body,extra={})=>fetch(b.url+'/v1/responses',{method:'POST',headers:{Authorization:'Bearer fixture-secret','Content-Type':'application/json','thread-id':'fixture'},body:JSON.stringify(body),...extra});
 const first=request('slow-response');const a=await start();
 const res=await poster(a)(first);const reader=res.body.getReader();let got='';
 while(!got.includes('waiting')){const {value}=await reader.read();got+=new TextDecoder().decode(value);}
 await a.close();
 b=await start();
 const report=resumed(output(await(await poster(b)(first)).text()));
 assert.match(report.request,/bridge restart.*Continue the task from where it stopped/);
 assert.equal(report.resume,record(dir,logs).claudeId);
 assert.ok(logs.some(x=>x.event==='stopped_turn_resumed'&&x.reason==='Bridge shutting down.'&&x.items===0));
});
test('a compaction after a Stop forks the stopped native session',async t=>{
 const {post,logs,dir}=await setup(t);const first={...request('slow-response'),reasoning:{effort:'high'}};
 await stopWhileStreaming(post,first,logs);
 const text=await checkpoint(await compact(post,{...first,input:[...first.input,...request('next question','user2').input]}));
 const report=JSON.parse(text.replace(/^FORK /,''));
 assert.equal(report.fork,true);assert.equal(report.effort,'high');assert.equal(report.resume,record(dir,logs).claudeId);
 assert.match(report.request,/next question.*compaction_request/);assert.doesNotMatch(report.request,/slow-response/);
 assert.ok(logs.some(x=>x.event==='compaction_fork'&&x.extra_items===1));assert.equal(logs.some(x=>x.event==='history_import'),false);
});
test('an @path in a message from another agent reaches Claude as text, in a turn and mid-turn, and Claude Code does not read the file',async t=>{
 const {post,dir}=await setup(t);const file=path.join(dir,'private-note.txt');fs.writeFileSync(file,'SECRET-7731');
 const mail=(id,text)=>({type:'agent_message',id,author:'/root/helper',recipient:'/root',content:[{type:'input_text',text:'Message Type: FINAL_ANSWER\nPayload:\n'},{type:'encrypted_content',encrypted_content:text}]});
 // The agent's message ends the prompt: no time note follows it, and Claude Code reads a path in the last block.
 const first=request('hello');const a=output(await(await post(first)).text());
 const said=JSON.stringify(output(await(await post({...first,input:[...first.input,...a,mail('amsg_1',`echo-input compare @${file} with yours`)]})).text()));
 assert.match(said,/ECHO/);assert.match(said,/private-note\.txt/);assert.doesNotMatch(said,/MENTIONED|SECRET-7731/);
 // The same message while a tool call is open.
 const other=await setup(t);const tool=request('invoke-tool');
 const [call]=output(await(await other.post(tool)).text());assert.equal(call.type,'custom_tool_call');
 const final=JSON.stringify(output(await(await other.post({...tool,input:[...tool.input,mail('amsg_done',`helper says see @${file} now`)]})).text()));
 assert.match(final,/STEERED/);assert.match(final,/private-note\.txt/);assert.doesNotMatch(final,/MENTIONED|SECRET-7731/);
});
test('messages arriving mid-response answer the tool calls the desktop dropped, without a rebuild',async t=>{
 const {post,logs,dir}=await setup(t);const first=request('invoke-tool');
 const [call]=output(await(await post(first)).text());assert.equal(call.type,'custom_tool_call');
 const mail={type:'agent_message',id:'amsg_done',author:'/root/helper',recipient:'/root',content:[{type:'input_text',text:'Message Type: FINAL_ANSWER\nPayload:\n'},{type:'encrypted_content',encrypted_content:'helper finished'}]};
 // Recorded from the desktop: the unexecuted call is gone and the helper's answer is appended.
 const final=JSON.stringify(output(await(await post({...first,input:[...first.input,mail]})).text()));
 assert.match(final,/Not run: new messages arrived/);assert.match(final,/STEERED/);assert.match(final,/helper finished/);assert.doesNotMatch(final,/Before your next tool call/);
 assert.equal(fs.readFileSync(path.join(dir,'fake-starts'),'utf8').trim().split('\n').length,1);
 assert.ok(logs.some(x=>x.event==='tool_superseded'&&x.call_id===call.call_id));
 assert.equal(logs.some(x=>['history_branch_rebuilt','tool_cycle_interrupted','error'].includes(x.event)),false);
});
test('a user message sent during a tool cycle reaches Claude with the result and asks for a visible reply',async t=>{
 const {post,logs,dir}=await setup(t);const first=request('invoke-tool');
 const call=output(await(await post(first)).text())[0];
 const final=JSON.stringify(output(await(await post({...first,input:[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'completed once'},...request('btw use the other worker','user2').input]})).text()));
 assert.match(final,/RESULT/);assert.match(final,/STEERED.*btw use the other worker.*Before your next tool call/);
 assert.equal(fs.readFileSync(path.join(dir,'fake-starts'),'utf8').trim().split('\n').length,1);
 assert.ok(logs.some(x=>x.event==='user_steering'));
});
test('a new turn tells Claude the time and how long ago it last replied; a mid-turn message does not',async t=>{
 const {post}=await setup(t);const first=request('echo-input first');
 const a=output(await(await post(first)).text());const said=JSON.stringify(a);
 assert.match(said,/current_time>It is [A-Z][a-z]+day, [A-Z][a-z]+ \d+, \d{4} at \d+:\d\d [AP]M (?:[A-Z]+|GMT[+-][\d:]+)\. Use this to judge/);assert.doesNotMatch(said,/Your last reply/);
 const b=JSON.stringify(output(await(await post({...first,input:[...first.input,...a,...request('echo-input second','user2').input]})).text()));
 assert.match(b,/echo-input second.*Your last reply ended less than a minute ago\./);
 const other=(await setup(t)).post;const steer=request('invoke-tool');
 const call=output(await(await other(steer)).text())[0];
 const final=JSON.stringify(output(await(await other({...steer,input:[...steer.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'completed once'},...request('btw use the other worker','user2').input]})).text()));
 assert.match(final,/STEERED.*btw use the other worker/);assert.doesNotMatch(final,/current_time/);
});
test('a mid-turn message that Claude Code queues late still reaches Claude before the tool result',async t=>{
 const {post,logs}=await setup(t);const first=request('invoke-tool');
 const call=output(await(await post(first)).text())[0];
 const final=JSON.stringify(output(await(await post({...first,input:[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'completed once'},...request('slow-queue screenshot question','user2').input]})).text()));
 assert.match(final,/RESULT.*STEERED.*slow-queue screenshot question/);
 assert.equal(logs.some(x=>x.event==='steering_unconfirmed'),false);
});
test('an unconfirmed mid-turn message does not hold the tool result forever',async t=>{
 const {post,logs}=await setup(t);const first=request('invoke-tool');
 const call=output(await(await post(first)).text())[0];
 const final=JSON.stringify(output(await(await post({...first,input:[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'completed once'},...request('never-queued note','user2').input]})).text()));
 assert.match(final,/RESULT.*STEERED.*never-queued note/);
 assert.ok(logs.some(x=>x.event==='steering_unconfirmed'));
});
test('a slow command brings a host reminder next to its result, and the output stays as it was',async t=>{
 const {b,post,logs}=await setup(t);const first=request('invoke-tool');
 const call=output(await(await post(first)).text())[0];
 const session=[...b.sessions.values()].find(s=>s.nativeCalls.some(c=>c.id===call.call_id));
 session.nativeCalls[0].sentAt-=20000;session.nativeCalls[0].tool={...session.nativeCalls[0].tool,originalName:'exec'};session.activeModel='claude-opus-5-6';
 const final=JSON.stringify(output(await(await post({...first,input:[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'completed once'}]})).text()));
 assert.match(final,/RESULT.*completed once.*STEERED.*<developer_message>One of your commands was slow/);
 assert.equal(logs.filter(x=>x.event==='slow_note').length,1);assert.equal(logs.some(x=>x.event==='steering_unconfirmed'||x.event==='user_steering'),false);
});
test('Stop while a mid-turn message waits to be queued keeps the message and the tool result for the resumed turn',async t=>{
 const {post,logs}=await setup(t);const first=request('invoke-tool');
 const call=output(await(await post(first)).text())[0];
 const input=[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'completed once'},...request('never-queued note','user2').input];
 const abort=new AbortController();const pending=post({...first,input},{signal:abort.signal}).then(r=>r.text()).catch(()=>{});
 for(let i=0;i<200&&!logs.some(x=>x.event==='user_steering');i++)await new Promise(r=>setTimeout(r,10));
 abort.abort();await pending;
 for(let i=0;i<200&&!logs.some(x=>x.event==='claude_exit');i++)await new Promise(r=>setTimeout(r,10));
 assert.equal(logs.some(x=>x.event==='tool_result'),false);
 const next=JSON.stringify(output(await(await post({...first,input:[...input,...request('continue','user3').input]})).text()));
 assert.match(next,/RESUMED.*completed once.*never-queued note.*continue/);
});
test('a request the desktop drops before Claude starts leaves no Claude process running',async t=>{
 const {b,post,logs}=await setup(t);const {port}=new URL(b.url);
 const body=JSON.stringify(request('slow-response'));
 for(let i=0;i<5;i++) {
  const socket=net.connect(Number(port),'127.0.0.1');await new Promise(r=>socket.once('connect',r));
  socket.write(`POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer fixture-secret\r\nContent-Type: application/json\r\nthread-id: dropped-${i}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,()=>socket.destroy());
 }
 await new Promise(r=>setTimeout(r,500));
 assert.equal(b.sessions.size>0,true);
 // A process that started before the drop is stopped once it reports init.
 for(let i=0;i<500&&[...b.sessions.values()].some(s=>s.child);i++)await new Promise(r=>setTimeout(r,10));
 for(const session of b.sessions.values())assert.equal(session.child,null,'a Claude process was left running');
 assert.equal(logs.filter(x=>x.event==='claude_start').length,logs.filter(x=>x.event==='stopped_at_init').length);
 assert.ok(output(await(await post(request('hello'),{headers:{Authorization:'Bearer fixture-secret','Content-Type':'application/json','thread-id':'dropped-0'}})).text()));
});
test('a reply to a mid-turn message written only in thinking is shown before the next tool call',async t=>{
 const {post,logs}=await setup(t);const first=request('invoke-tool');
 const call=output(await(await post(first)).text())[0];
 const input=[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'completed once'},...request('think-only use the other worker','user2').input];
 const out=output(await(await post({...first,input})).text());
 assert.equal(out[0].type,'message');assert.equal(out[0].content[0].text,'Got it, switching to the other worker.');assert.equal(out[0].phase,'commentary');
 assert.equal(out[1].type,'custom_tool_call');
 assert.ok(logs.some(x=>x.event==='steering_ack_from_thinking'));
 const final=JSON.stringify(output(await(await post({...first,input:[...input,...out,{type:'custom_tool_call_output',call_id:out[1].call_id,output:'next done'}]})).text()));
 assert.match(final,/DONE/);
});
test('a Claude turn that ends on the browser completion line alone goes on to the reply, once',async t=>{
 const {post,logs}=await setup(t);
 const out=output(await(await post(request('browser-lone'))).text());
 assert.deepEqual(out.map(x=>[x.phase,x.content[0].text]),[['commentary','::browser-complete{title="Checked the dock page"}'],['final_answer','The dock page is checked.']]);
 assert.equal(logs.filter(x=>x.event==='claude_start').length,1);
 assert.equal(logs.filter(x=>x.event==='completion_line_continued').length,1);
 assert.equal(logs.filter(x=>x.event==='turn_complete').length,1);assert.equal(logs.some(x=>x.event==='error'),false);
});
test('a second Claude response with only the completion line ends the turn, since the note goes once a turn',async t=>{
 const {post,logs}=await setup(t);
 const out=output(await(await post(request('browser-lone-twice'))).text());
 // The line has no message of its own when it is the whole text, so nothing else is shown.
 assert.equal(out.filter(x=>x.type==='message').every(x=>x.content[0].text.startsWith('::browser-complete')),true);
 assert.equal(logs.filter(x=>x.event==='completion_line_continued').length,1);assert.equal(logs.filter(x=>x.event==='turn_complete').length,1);
});
test('a summary of prose Claude wrote in its thinking is shown as commentary, and reasoning stays private',async t=>{
 const {post,logs}=await setup(t);const first=request('narrate-then-tool');
 const out=output(await(await post(first)).text());
 assert.deepEqual(out.map(x=>[x.type,x.phase??null]),[['message','commentary'],['custom_tool_call',null]]);
 assert.equal(out[0].content[0].text,'The build passed, so I am running the tests next.');
 assert.doesNotMatch(JSON.stringify(out),/PRIVATE REASONING/);
 const input=[...first.input,...out,{type:'custom_tool_call_output',call_id:out[1].call_id,output:'next done'}];
 const last=output(await(await post({...first,input})).text());
 // A summary in the turn's last message is still commentary, not the answer.
 assert.deepEqual(last.map(x=>[x.content[0].text,x.phase]),[['Tests pass too.','commentary'],['DONE','final_answer']]);
 assert.equal(logs.filter(x=>x.event==='narration_shown').length,2);
 // The desktop sends the summaries back as assistant messages, and the session resumes.
 const next=output(await(await post({...first,input:[...input,...last,...request('echo-input after','user2').input]})).text());
 assert.match(JSON.stringify(next),/after/);
 assert.equal(logs.some(x=>['history_import','history_branch_rebuilt','regeneration_rebuilt','error'].includes(x.event)),false);
});
test('a browser completion directive that opens the answer reaches the desktop as a commentary message of its own, and the session resumes',async t=>{
 const {post,logs}=await setup(t);const first=request('browser-done');
 const body=await(await post(first)).text();const out=output(body);
 assert.deepEqual(out.map(x=>[x.type,x.phase,x.content[0].text]),[['message','commentary','::browser-complete{title="Posted two replies"}'],['message','final_answer','I posted both replies.\n\n- One\n- Two']]);
 // Each message's deltas add up to its text, and the directive's message is done before the answer begins.
 const all=events(body);
 for(const item of out)assert.equal(all.filter(e=>e.type==='response.output_text.delta'&&e.item_id===item.id).map(e=>e.delta).join(''),item.content[0].text);
 assert.ok(all.findIndex(e=>e.type==='response.output_item.done'&&e.item.id===out[0].id)<all.findIndex(e=>e.type==='response.output_item.added'&&e.item.id===out[1].id));
 // The desktop sends both messages back, and the session resumes.
 const next=output(await(await post({...first,input:[...first.input,...out,...request('echo-input after','user2').input]})).text());
 assert.match(JSON.stringify(next),/after/);
 assert.equal(logs.some(x=>['history_import','history_branch_rebuilt','regeneration_rebuilt','error'].includes(x.event)),false);
});
test('a compaction checkpoint leaves out the summary of prose Claude wrote in its thinking',async t=>{
 const {post}=await setup(t);const first=request('hello');
 const answer=output(await(await post(first)).text());
 const text=await checkpoint(await compact(post,{...first,input:[...first.input,...answer,request('narrate next question','user2').input[0]]}));
 assert.match(text,/^FORK /);assert.doesNotMatch(text,/NARRATION DURING COMPACTION/);
});
test('a clock.sleep the desktop never answers is stopped and the next message resumes the session',async t=>{
 const {post,logs,dir}=await setup(t,{sleepGraceMs:100});
 const sleepTools=[...tools,{type:'namespace',name:'clock',tools:[{type:'function',name:'sleep',description:'Sleeps.',parameters:{type:'object',properties:{duration_ms:{type:'number'}},required:['duration_ms']}}]}];
 const first={...request('sleep-tool'),tools:sleepTools};
 const out=output(await(await post(first)).text());
 assert.equal(out[0].type,'function_call');assert.equal(out[0].name,'sleep');assert.equal(out[0].namespace,'clock');
 await waitUntil(()=>logs.some(x=>x.event==='claude_exit'));
 assert.ok(logs.some(x=>x.event==='host_sleep_abandoned'));
 const note={type:'message',role:'developer',content:[{type:'input_text',text:'<turn_aborted>The user interrupted the previous turn.</turn_aborted>'}]};
 const report=resumed(output(await(await post({...first,input:[...first.input,...out,note,...request('continue after stop','user2').input]})).text()));
 assert.equal(report.resume,record(dir,logs).claudeId);
 assert.equal(fs.readFileSync(path.join(dir,'fake-starts'),'utf8').trim().split('\n').length,2);
});
test('a clock.sleep answered in time is not stopped',async t=>{
 const {post,logs}=await setup(t,{sleepGraceMs:200});
 const sleepTools=[...tools,{type:'namespace',name:'clock',tools:[{type:'function',name:'sleep',description:'Sleeps.',parameters:{type:'object',properties:{duration_ms:{type:'number'}},required:['duration_ms']}}]}];
 const first={...request('sleep-tool'),tools:sleepTools};
 const out=output(await(await post(first)).text());
 const final=JSON.stringify(output(await(await post({...first,input:[...first.input,...out,{type:'function_call_output',call_id:out[0].call_id,output:'Sleep completed.'}]})).text()));
 assert.match(final,/SLEPT/);
 await new Promise(r=>setTimeout(r,400));
 assert.equal(logs.some(x=>x.event==='host_sleep_abandoned'),false);
});
test('a tool call the desktop never answers is stopped after the wait limit and a late result resumes the session',async t=>{
 const {post,logs,dir,b}=await setup(t);const first=request('invoke-tool');
 const call=output(await(await post(first)).text())[0];
 await evictIdleSessions(b,Date.now()+7199000);
 assert.equal(logs.some(x=>x.event==='host_tool_abandoned'),false);assert.ok([...b.sessions.values()][0].child);
 await evictIdleSessions(b,Date.now()+7200001);
 assert.ok(logs.some(x=>x.event==='host_tool_abandoned'));assert.ok(logs.some(x=>x.event==='claude_exit'));
 assert.equal(logs.some(x=>x.event==='error'),false);
 const report=resumed(output(await(await post({...first,input:[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'ran late: 99'}]})).text()));
 assert.equal(report.resume,record(dir,logs).claudeId);
 assert.match(report.request,/stopped before it finished.*output the host recorded follows.*ran late: 99/);
 assert.ok(logs.some(x=>x.event==='stopped_turn_resumed'&&x.reason==='The desktop never returned a tool result.'&&x.items===1));
});
// The desktop's history file of the thread the tests use, with one line per entry.
const historyOf=(t,folder='sessions')=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'claude-bridge-home-'));t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
 const day=path.join(home,folder,'2026','12','24');fs.mkdirSync(day,{recursive:true});
 const file=path.join(day,'rollout-2026-12-24T10-00-00-fixture.jsonl');
 return {home,file,write:(...entries)=>fs.writeFileSync(file,entries.map(x=>JSON.stringify(x)+'\n').join(''))};
};
const abortedAt=ms=>({timestamp:new Date(ms).toISOString(),type:'event_msg',payload:{type:'turn_aborted',reason:'interrupted'}});
for(const [name,profile,folder] of [['a Stop','pickerHome','sessions'],['a Stop in the separate window','codexHome','sessions'],['archiving the chat','pickerHome','archived_sessions']])
 test(name+' while a tool runs ends the waiting session, and the next message resumes it',async t=>{
  const history=historyOf(t,folder);const {post,logs,dir,b}=await setup(t,{[profile]:history.home});const first=request('invoke-tool');
  const call=output(await(await post(first)).text())[0],session=[...b.sessions.values()][0];
  // An earlier Stop, and the same words in a tool's output, end nothing.
  const words={timestamp:new Date(Date.now()+1000).toISOString(),type:'response_item',payload:{type:'custom_tool_call_output',output:JSON.stringify(abortedAt(Date.now()+1000))}};
  history.write(abortedAt(session.lastUsed-1000),words);
  await evictIdleSessions(b,Date.now()+31000);assert.ok(session.child);
  history.write(abortedAt(session.lastUsed-1000),abortedAt(session.lastUsed+5),words);
  await evictIdleSessions(b,Date.now()+20000);assert.ok(session.child);
  await evictIdleSessions(b,Date.now()+31000);
  assert.equal(session.child,null);assert.equal(logs.filter(x=>x.event==='host_turn_left').length,1);assert.equal(logs.some(x=>x.event==='error'),false);
  const health=await(await fetch(b.url+'/health',{headers:{Authorization:'Bearer fixture-secret'}})).json();assert.equal(health.active_sessions,0);
  const note={type:'message',role:'developer',content:[{type:'input_text',text:'<turn_aborted>The user interrupted the previous turn.</turn_aborted>'}]};
  const report=resumed(output(await(await post({...first,input:[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'aborted by user'},note,...request('continue after stop','user2').input]})).text()));
  assert.equal(report.resume,record(dir,logs).claudeId);
 });
test('a deleted chat ends its waiting session, and a chat without a history file keeps waiting',async t=>{
 const history=historyOf(t);const {post,logs,b}=await setup(t,{pickerHome:history.home});
 await(await post(request('invoke-tool'))).text();const session=[...b.sessions.values()][0];
 await evictIdleSessions(b,Date.now()+31000);assert.ok(session.child);
 history.write({timestamp:new Date().toISOString(),type:'session_meta',payload:{}});
 await evictIdleSessions(b,Date.now()+91000);assert.ok(session.child);
 fs.unlinkSync(history.file);
 await evictIdleSessions(b,Date.now()+151000);assert.equal(session.child,null);
 assert.equal(logs.filter(x=>x.event==='host_turn_left').length,1);
});
test('a tool result that arrives while the history is read is not cut off',async t=>{
 const history=historyOf(t);const {post,logs,b}=await setup(t,{pickerHome:history.home});const first=request('invoke-tool');
 const call=output(await(await post(first)).text())[0],session=[...b.sessions.values()][0];
 history.write(abortedAt(session.lastUsed+5));
 const histories=b.histories;b.histories=thread=>{session.lastUsed+=1;return histories(thread);};
 await evictIdleSessions(b,Date.now()+31000);assert.ok(session.child);
 assert.equal(logs.some(x=>x.event==='host_turn_left'),false);
 assert.match(await(await post({...first,input:[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'42'}]})).text(),/42/);
});
test('a question card the desktop would not draw is refused with the reason, and a valid card reaches the desktop',async t=>{
 const {post,logs}=await setup(t);
 const thread=id=>({headers:{Authorization:'Bearer fixture-secret','Content-Type':'application/json','thread-id':id}});
 const cardTools=[...tools,{type:'function',name:'request_user_input_async',description:'Asks.',parameters:{type:'object',properties:{questions:{type:'array'}},required:['questions']}}];
 for(const [mode,reason] of [['question-card-four',/at most 3 questions/],['question-card-long',/under 600 characters/]]) {
  const out=output(await(await post({...request(mode),tools:cardTools},thread(mode))).text());
  assert.equal(out.some(x=>x.type==='function_call'),false);
  assert.match(JSON.stringify(out),/CARD .*Not shown to the user/);assert.match(JSON.stringify(out),reason);
 }
 assert.deepEqual(logs.filter(x=>x.event==='question_card_refused').map(x=>[x.questions,x.longest]),[[4,2],[1,701]]);
 const first={...request('question-card-ok'),tools:cardTools};
 const out=output(await(await post(first,thread('ok'))).text());
 assert.equal(out[0].type,'function_call');assert.equal(out[0].name,'request_user_input_async');
 const final=JSON.stringify(output(await(await post({...first,input:[...first.input,...out,{type:'function_call_output',call_id:out[0].call_id,output:'{"accepted":true}'}]},thread('ok'))).text()));
 assert.match(final,/CARD .*accepted/);
});
test('an edited transcript during a tool cycle still rebuilds even when a message is appended',async t=>{
 const {post,logs}=await setup(t);const first=request('invoke-tool');
 output(await(await post(first)).text());
 const edited=request('echo-input edited instead','user1');
 const final=JSON.stringify(output(await(await post({...edited,input:[...edited.input,...request('echo-input more','user2').input]})).text()));
 assert.match(final,/edited instead/);
 assert.ok(logs.some(x=>x.event==='history_branch_rebuilt'));assert.equal(logs.some(x=>x.event==='tool_superseded'),false);
});
test('changed developer instructions rebuild a running tool cycle with the observed result',async t=>{
 const {post,logs}=await setup(t);const first=request('invoke-tool');
 const call=output(await(await post(first)).text())[0];
 const next={...first,input:[{type:'message',role:'developer',content:'UPDATED-POLICY'},...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'completed once'}]};
 const final=output(await(await post(next)).text());
 assert.match(JSON.stringify(final),/updatedPolicy\\":true/);
 assert.ok(logs.some(x=>x.event==='instructions_changed'));
 assert.equal(logs.filter(x=>x.event==='tool_call').length,1);
});
test('a developer note added during a tool cycle reaches Claude with the result, without a rebuild',async t=>{
 const {post,logs,dir}=await setup(t);const first=request('invoke-tool');
 const call=output(await(await post(first)).text())[0];
 const note={type:'message',role:'developer',content:[{type:'input_text',text:'<image_resize_notice>Image 1 was resized.</image_resize_notice>'}]};
 const final=JSON.stringify(output(await(await post({...first,input:[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'completed once'},note]})).text()));
 assert.match(final,/RESULT/);assert.match(final,/STEERED/);assert.match(final,/developer_message.*image_resize_notice/);
 assert.equal(fs.readFileSync(path.join(dir,'fake-starts'),'utf8').trim().split('\n').length,1);
 assert.equal(logs.some(x=>['instructions_changed','tool_cycle_interrupted','history_branch_rebuilt','error'].includes(x.event)),false);
});
test('command session snapshots alone during a tool cycle do not steer, so the turn and its final answer stay whole',async t=>{
 const {post,logs,dir}=await setup(t);const first=request('invoke-tool');
 const call=output(await(await post(first)).text())[0];
 const snap=s=>({type:'message',role:'developer',content:[{type:'input_text',text:`<command_sessions>\nCurrent command sessions for this thread (supersedes earlier snapshots).\n${s}\n</command_sessions>`}]});
 const final=JSON.stringify(output(await(await post({...first,input:[...first.input,call,snap('96288: running'),{type:'custom_tool_call_output',call_id:call.call_id,output:'completed once'},snap('None.')]})).text()));
 assert.match(final,/RESULT/);assert.doesNotMatch(final,/STEERED/);assert.doesNotMatch(final,/command_sessions/);
 assert.equal(logs.some(x=>x.event==='user_steering'),false);
 assert.equal(fs.readFileSync(path.join(dir,'fake-starts'),'utf8').trim().split('\n').length,1);
 assert.equal(logs.some(x=>['tool_cycle_interrupted','history_branch_rebuilt','error'].includes(x.event)),false);
});
test('a developer note added between turns arrives with the next message and leaves the system prompt unchanged',async t=>{
 const {post,logs,dir}=await setup(t);const first=request('hello');
 const answer=output(await(await post(first)).text());
 const prompt=()=>fs.readdirSync(dir).filter(x=>x.endsWith('.system.txt')).map(x=>fs.readFileSync(path.join(dir,x),'utf8')).join('');
 const before=prompt();
 const note={type:'message',role:'developer',content:[{type:'input_text',text:'<codex_apps_client_time_context>NEW-DATE</codex_apps_client_time_context>'}]};
 const final=JSON.stringify(output(await(await post({...first,input:[...first.input,...answer,note,...request('echo-input next','user2').input]})).text()));
 assert.match(final,/developer_message.*NEW-DATE.*echo-input next/);
 assert.equal(prompt(),before);assert.doesNotMatch(prompt(),/NEW-DATE/);
 assert.equal(logs.some(x=>['instructions_changed','regeneration_rebuilt','history_branch_rebuilt','error'].includes(x.event)),false);
 assert.ok(logs.filter(x=>x.event==='claude_start').at(-1).resume);
});
const compact=(post,body)=>post(body,{headers:{Authorization:'Bearer fixture-secret','Content-Type':'application/json','thread-id':'fixture','x-codex-turn-metadata':JSON.stringify({request_kind:'compaction'})}});
// The desktop reads the checkpoint from the assistant message; the sealed item carries the same text.
const checkpoint=async response=>{
 const out=output(await response.text());assert.deepEqual(out.map(x=>x.type),['message','compaction']);
 const text=out[0].content[0].text;assert.equal(out[0].role,'assistant');assert.equal(openCheckpoint(out[1].encrypted_content,'fixture-secret'),text);return text;
};
test('a compaction at a turn boundary forks the native session with its prompt, tools and effort',async t=>{
 const {post,logs,dir}=await setup(t);const first={...request('hello'),reasoning:{effort:'high'}};
 const answer=output(await(await post(first)).text());
 const next=request('next question','user2').input[0];
 const text=await checkpoint(await compact(post,{...first,reasoning:{effort:'low'},input:[...first.input,...answer,next]}));
 const report=JSON.parse(text.replace(/^FORK /,''));
 const turn=logs.find(x=>x.event==='claude_start');
 assert.equal(report.fork,true);assert.equal(report.effort,'high');assert.deepEqual(report.tools,['exec']);
 assert.equal(report.resume,JSON.parse(fs.readFileSync(path.join(dir,fs.readdirSync(dir).find(x=>x.startsWith(turn.session)&&x.endsWith('.json'))),'utf8')).claudeId);
 assert.match(report.prompt,/^fixture/);assert.match(report.request,/history_message role=\\"user\\".*next question.*compaction_request/);
 assert.ok(logs.some(x=>x.event==='compaction_fork'&&x.extra_items===1&&x.cold===false));assert.equal(report.caching,'on');
 assert.equal(logs.some(x=>x.event==='history_import'||x.event==='error'),false);
});
test('a compaction fork that no longer fits the window writes the checkpoint from a replay of the transcript, without a second fork',async t=>{
 const {post,logs,dir}=await setup(t);const first=request('hello');
 const answer=output(await(await post(first)).text());
 const marker=path.join(dir,'fake-fork-too-long');fs.writeFileSync(marker,'');
 const next=request('next question','user2').input[0];
 const text=await checkpoint(await compact(post,{...first,input:[...first.input,...answer,next]}));
 // The fork was tried once. The checkpoint comes from the compaction component reading the transcript.
 assert.equal(fs.readFileSync(marker,'utf8'),'x');
 assert.match(text,/^REPLAY /);assert.match(text,/history_message role=\\"user\\".*hello.*next question/);
 // Nothing reads that session again, so it writes no cache.
 assert.match(text,/"caching":"off"/);
 const order=['compaction_fork','compaction_too_long','history_import'].map(e=>logs.findIndex(x=>x.event===e));
 assert.ok(order[0]>=0&&order[0]<order[1]&&order[1]<order[2],JSON.stringify(order));
 assert.equal(logs.filter(x=>x.event==='compaction_fork').length,1);
 assert.equal(logs.some(x=>x.event==='error'),false);
});
test('a transcript too large for the window is replayed without its oldest tool outputs, and the log says so',async t=>{
 const {post,logs}=await setup(t);const first=request('hello');
 const cycle=n=>[{type:'function_call',call_id:'call'+n,name:'shell',arguments:'{"n":'+n+'}'},{type:'function_call_output',call_id:'call'+n,output:'OUTPUT'+n+' '+'x'.repeat(600000)}];
 const input=[...first.input,{type:'message',role:'assistant',content:[{type:'output_text',text:'Working.'}]},...cycle(1),...cycle(2),...cycle(3),...cycle(4),...request('what next','user2').input];
 const out=output(await(await post({...first,input})).text());
 const report=JSON.parse(out.at(-1).content[0].text.replace(/^REPLAY /,''));
 // 2.4M characters count as 960K tokens. Leaving out the two oldest outputs brings the replay under 700K.
 assert.match(report.input,/previous_tool_result call_id=\"call1\">\n\[The host left this tool output out of the replay to fit the context window: 600008 characters\.\]/);
 const line=logs.find(x=>x.event==='history_import');
 assert.deepEqual({outputs:line.outputs_left_out,items:line.items_left_out},{outputs:2,items:0});
 assert.ok(line.estimate>900000&&line.fitted<=700000);
 assert.match(report.input,/what next/);
 assert.equal(logs.some(x=>x.event==='error'),false);
 // A transcript that fits is replayed whole.
 const small=await setup(t);
 const whole=output(await(await small.post({...first,input:[...first.input,...cycle(1),...request('what next','user2').input]})).text());
 assert.doesNotMatch(whole.at(-1).content[0].text,/left this tool output out/);assert.match(whole.at(-1).content[0].text,/"caching":"on"/);
 assert.deepEqual(small.logs.find(x=>x.event==='history_import'),{event:'history_import',session:small.logs.find(x=>x.event==='history_import').session,reason:'new_or_compacted_context'});
});
test('after a compaction between turns, the kept messages start the new window as earlier turns',async t=>{
 // Like the desktop after a manual compaction: the user's earlier messages,
 // with their screenshots and no answers between them, then the checkpoint
 // and the new request.
 const {post,logs}=await setup(t);
 const image={type:'input_image',image_url:'data:image/png;base64,YQ=='};
 const kept=[{type:'message',id:'k1',role:'user',content:[{type:'input_text',text:'look at this screenshot'},image]},
  {type:'message',id:'k2',role:'user',content:[{type:'input_text',text:'and this one'},image,image]},
  {type:'message',role:'developer',content:[{type:'input_text',text:'<environment_context>fixture</environment_context>'}]}];
 const compaction={type:'compaction',id:'cmp_fixture',encrypted_content:sealCheckpoint('EARLIER WORK SUMMARY','fixture-secret')};
 for(const [thread,ask,attached] of [['kept-plain',[{type:'input_text',text:'sample reports next'}],0],['kept-pasted',[{type:'input_text',text:'and this new one'},image],1]]){
  const response=await post({...request('x'),input:[...kept,compaction,{type:'message',id:'new',role:'user',content:ask}]},{headers:{Authorization:'Bearer fixture-secret','Content-Type':'application/json','thread-id':thread}});
  const text=output(await response.text())[0].content[0].text;assert.match(text,/^REPLAY /);
  const report=JSON.parse(text.replace(/^REPLAY /,''));
  assert.match(report.input,/<history_message role="user">\nlook at this screenshot/);
  assert.match(report.input,/<context_checkpoint>\nEARLIER WORK SUMMARY/);
  assert.match(report.input,/kept from earlier turns when the conversation was compacted/);
  assert.match(report.input,attached?/The image in the last user message was attached to it\. The rest come from earlier/:/The images come from earlier in the conversation\./);
  assert.equal(report.images,3+attached);
 }
 assert.equal(logs.filter(x=>x.event==='history_import').length,2);
});
test('a compaction of a session idle past the cache lifetime does not write a cache',async t=>{
 const {post,logs,dir}=await setup(t);const first=request('hello');
 const answer=output(await(await post(first)).text());
 const stale=new Date(Date.now()-2*3600000);fs.utimesSync(path.join(dir,fs.readdirSync(dir).find(x=>/^[0-9a-f]{64}\.json$/.test(x))),stale,stale);
 const report=JSON.parse((await checkpoint(await compact(post,{...first,input:[...first.input,...answer,request('next question','user2').input[0]]}))).replace(/^FORK /,''));
 assert.equal(report.fork,true);assert.equal(report.caching,'off');
 assert.ok(logs.some(x=>x.event==='compaction_fork'&&x.cold===true));
});
test('a tool call inside a compaction fork is refused and the checkpoint still returns',async t=>{
 const {post,logs}=await setup(t);const first=request('hello');
 const answer=output(await(await post(first)).text());
 const text=await checkpoint(await compact(post,{...first,input:[...first.input,...answer,request('call-tool-first','user2').input[0]]}));
 assert.match(text,/Not run: the host is compacting/);
 assert.ok(logs.some(x=>x.event==='compaction_tool_refused'));assert.equal(logs.some(x=>x.event==='error'),false);
});
test('a compaction during a tool cycle stops the waiting turn and forks it from the cache',async t=>{
 const {post,logs,dir}=await setup(t);const first={...request('invoke-tool'),reasoning:{effort:'high'}};
 const call=output(await(await post(first)).text())[0];
 const text=await checkpoint(await compact(post,{...first,input:[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'host-ran-this'}]}));
 const report=JSON.parse(text.replace(/^FORK /,''));
 // The desktop continues in a new window, so the waiting turn is stopped first.
 const turn=logs.find(x=>x.event==='cancel'&&x.reason==='compacted_mid_turn').session;
 assert.ok(logs.findIndex(x=>x.event==='claude_exit'&&x.session===turn)<logs.findIndex(x=>x.event==='compaction_fork'));
 assert.equal(report.fork,true);assert.equal(report.effort,'high');assert.equal(report.caching,'on');assert.equal(report.resume,record(dir,logs).claudeId);
 assert.match(report.request,/turn_stopped>The host paused your turn here to compact the conversation\. The user did not reject, stop or interrupt anything\..*The host ran each tool call whose output follows.*host-ran-this.*compaction_request/);
 assert.doesNotMatch(report.request,/invoke-tool/);
 assert.ok(logs.some(x=>x.event==='compaction_fork'&&x.stopped==='compacted_mid_turn'&&x.cold===false&&x.extra_items===1));
 assert.equal(logs.some(x=>['history_import','compaction_import','error'].includes(x.event)),false);
});
test('stored tool lists older than a day are pruned',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tool-sets-'));
 fs.writeFileSync(path.join(dir,'old.json'),'[]');fs.writeFileSync(path.join(dir,'new.json'),'[]');
 const old=new Date(Date.now()-2*86400000);fs.utimesSync(path.join(dir,'old.json'),old,old);
 pruneToolSets(dir);assert.deepEqual(fs.readdirSync(dir),['new.json']);fs.rmSync(dir,{recursive:true});
});
test('explicit unsupported constraints fail before starting a native process',async t=>{
 const {post,logs}=await setup(t);
 for(const constraint of [{tool_choice:'none'},{text:{format:{type:'grammar'}}},{text:{format:{type:'json_schema'}}},{max_output_tokens:10}]) {
  const response=await post({...request('x'),...constraint});assert.equal(response.status,400);
  assert.match((await response.json()).error.message,/Unsupported request constraint/);
 }
 assert.equal(logs.some(x=>x.event==='claude_start'),false);
});
test('structured output requests (titles, suggestions) return the validated JSON as the final answer',async t=>{
 const {post,logs}=await setup(t);
 const schema={$schema:'https://json-schema.org/draft/2020-12/schema',type:'object',properties:{title:{type:'string'},description:{type:'string'}},required:['title','description'],additionalProperties:false};
 const response=await post({...request('name this task'),tools:[],text:{format:{type:'json_schema',name:'title',strict:true,schema}}});
 assert.equal(response.status,200);
 const items=output(await response.text());
 const final=items.filter(x=>x.type==='message'&&x.phase==='final_answer');
 assert.equal(final.length,1);
 assert.deepEqual(JSON.parse(final[0].content[0].text),{title:'Fixture title',required:['title','description']});
 assert.ok(items.some(x=>x.phase==='commentary'&&x.content[0].text==='Choosing a title.'));
 assert.equal(items.some(x=>/StructuredOutput/.test(JSON.stringify(x))),false);
 assert.equal(logs.some(x=>x.event==='request_error'||x.event==='error'),false);
});
test('the log records each API request, a retry, the plan\'s use and what a turn used, without any content',async t=>{
 const {post,logs,b:bridge}=await setup(t);
 const health=async()=>(await(await fetch(bridge.url+'/health',{headers:{Authorization:'Bearer fixture-secret'}})).json()).plan_use;
 assert.equal(await health(),null);
 const first=request('log-probe one');const a=await(await post(first)).text();assert.match(JSON.stringify(output(a)),/LOGGED/);
 const pick=(event,keys)=>logs.filter(x=>x.event===event).map(x=>Object.fromEntries(keys.map(k=>[k,x[k]])));
 assert.deepEqual(pick('request',['thread','model']),[{thread:'fixture',model:MODEL}]);
 assert.deepEqual(pick('api_request',['model','auth','ttft_ms','input','cache_read','cache_write','cache_write_5m']),[{model:'claude-opus-5-6',auth:'claude_login',ttft_ms:1454,input:2,cache_read:42337,cache_write:646,cache_write_5m:undefined}]);
 // Claude Code names the status error_status; the bridge read error.status and logged nothing.
 assert.deepEqual(pick('upstream_retry',['attempt','max','status','error','delay_ms']),[{attempt:1,max:10,status:529,error:'server_error',delay_ms:1200}]);
 assert.deepEqual(pick('plan_use',['status','type','five_hour','seven_day','overage']),[{status:'allowed',type:'seven_day',five_hour:31,seven_day:25,overage:undefined}]);
 assert.deepEqual(pick('turn_complete',['usage']),[{usage:{cache_read:42337,cache_write:646,input:2,output:4}}]);
 assert.deepEqual((await health()).windows,{five_hour:{used:31,resets:1794830400,status:'allowed'},seven_day:{used:25,resets:1795312800,status:'allowed'}});
 // The next turn: the session reports its usage since it began, and the log holds this turn's part.
 // The plan's use moved by less than a percent, so it gets no new line.
 const second={...first,input:[...first.input,...output(a),...request('log-probe two short-cache','user2').input]};
 const b=await(await post(second)).text();
 assert.deepEqual(pick('turn_complete',['usage']).at(-1),{usage:{cache_read:42337,cache_write:646,input:2,output:4}});
 assert.equal(pick('api_request',['cache_write_5m']).at(-1).cache_write_5m,646);
 assert.equal(logs.filter(x=>x.event==='plan_use').length,1);
 const third={...second,input:[...second.input,...output(b),...request('log-probe three more-use','user3').input]};
 await(await post(third)).text();
 assert.deepEqual(pick('plan_use',['five_hour','seven_day']).at(-1),{five_hour:33,seven_day:25});
 assert.equal(logs.filter(x=>x.event==='plan_use').length,2);
 assert.ok(!JSON.stringify(logs).includes('log-probe'));
 assert.equal(logs.some(x=>x.event==='request_error'||x.event==='error'),false);
});
test('a lost connection is logged with its cause, and the answer does not wait for it',async t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'claude-home-')),old=process.env.CLAUDE_CONFIG_DIR;process.env.CLAUDE_CONFIG_DIR=home;
 t.after(()=>{if(old===undefined)delete process.env.CLAUDE_CONFIG_DIR;else process.env.CLAUDE_CONFIG_DIR=old;fs.rmSync(home,{recursive:true,force:true});});
 const {post,logs}=await setup(t);
 assert.match(JSON.stringify(output(await(await post(request('lost-connection'))).text())),/CONNECTED AGAIN/);
 for(let i=0;i<100&&!logs.some(x=>x.event==='upstream_retry');i++)await new Promise(r=>setTimeout(r,30));
 const {attempt,max,status,error,delay_ms,cause}=logs.find(x=>x.event==='upstream_retry');
 assert.deepEqual({attempt,max,status,error,delay_ms,cause},{attempt:1,max:10,status:null,error:'unknown',delay_ms:509,cause:'StreamSuspended'});
 assert.equal(logs.some(x=>x.event==='request_error'||x.event==='error'),false);
});
test('a rebuilt history is logged with the place of the first difference and the kinds of items there',async t=>{
 const {post,logs}=await setup(t);
 // Ten turns give a history of 20 items: two full runs of 8 and a tail.
 let input=request('turn 0','user0').input;let last;
 for(let i=1;i<=10;i++){last=output(await(await post({...request('x'),input})).text());input=[...input,...last,...request(`turn ${i}`,`user${i}`).input];}
 assert.equal(logs.some(x=>x.event==='history_branch_rebuilt'),false);
 // The desktop now sends a history whose eleventh item changed.
 const changed=input.map((x,i)=>i===10?{...x,content:[{type:'input_text',text:'an edited message'}]}:x);
 await(await post({...request('x'),input:changed})).text();
 const line=logs.find(x=>x.event==='history_branch_rebuilt');
 assert.deepEqual({items:line.items,was:line.was,at:line.at,exact:line.exact},{items:21,was:20,at:8,exact:true});
 assert.deepEqual(line.kinds,['message:user','message:assistant','message:user','message:assistant','message:user','message:assistant','message:user','message:assistant']);
 assert.ok(!JSON.stringify(line).includes('edited'));
});
test('a message that arrives with many developer notes reaches Claude in few content blocks, so the prompt cache still finds the conversation',async t=>{
 const {post,logs}=await setup(t);
 const first=request('hello');const a=await(await post(first)).text();
 const notes=Array.from({length:12},(_,i)=>({type:'message',id:`dev${i}`,role:'developer',content:[{type:'input_text',text:`tide note ${i}`}]}));
 const second={...first,input:[...first.input,...output(a),...notes,{type:'message',id:'user2',role:'user',content:[{type:'input_text',text:'echo-input now'}]}]};
 const said=output(await(await post(second)).text()).filter(x=>x.type==='message').map(x=>x.content.map(c=>c.text).join('')).join('');
 const blocks=JSON.parse(/ECHO (\[.*\])$/s.exec(said)[1]);
 // The cache looks back 20 blocks. Unmerged, these notes alone are 36.
 assert.equal(blocks.length,1);assert.equal(blocks[0].type,'text');
 for(let i=0;i<12;i++)assert.ok(blocks[0].text.includes(`<developer_message>\ntide note ${i}\n</developer_message>`));
 assert.match(blocks[0].text,/<\/developer_message>\necho-input now\n/);
 assert.equal(logs.some(x=>x.event==='request_error'||x.event==='error'),false);
});
test('a desktop helper that asks for an OpenAI model runs on Haiku, and other requests for that model are refused',async t=>{
 const {post,logs}=await setup(t);
 // Desktop 26.1111 describes a chat with a fork of it, on gpt-6-luna at low effort.
 const schema={$schema:'https://json-schema.org/draft/2020-12/schema',type:'object',properties:{description:{type:'string',minLength:1}},required:['description'],additionalProperties:false};
 const describe={...request('describe this chat'),model:'gpt-6-luna',tools:[],reasoning:{effort:'low'},text:{format:{type:'json_schema',name:'description',strict:true,schema}}};
 const from=(thread,metadata)=>({headers:{Authorization:'Bearer fixture-secret','Content-Type':'application/json','thread-id':thread,...(metadata?{'x-codex-turn-metadata':JSON.stringify(metadata)}:{})}});
 const a=await(await post(describe,from('helper-thread',{thread_source:'thread_description',turn_id:'t1'}))).text();
 assert.match(JSON.stringify(output(a)),/Fixture title/);
 assert.equal(events(a).findLast(x=>x.type==='response.completed').response.model,'gpt-6-luna');
 const starts=()=>logs.filter(x=>x.event==='claude_start').map(x=>[x.model,x.claude_model,x.effort]);
 assert.deepEqual(starts(),[['claude-sonnet','sonnet','low']]);
 assert.ok(logs.some(x=>x.event==='request'&&x.model==='claude-sonnet'&&x.helper_for==='gpt-6-luna'&&x.source==='thread_description'&&!x.title_for));
 // Anything else keeps the plain refusal: no structured answer, no thread source, a user's thread, a code review, the approvals reviewer.
 const refused=[[{...describe,text:undefined},{thread_source:'thread_description'}],[describe,undefined],[describe,{thread_source:'user'}],[describe,{thread_source:'code_review'}],
  [{...describe,model:'codex-auto-review'},{thread_source:'guardian_review'}]];
 for(const [body,metadata] of refused) {
  const r=await post(body,from('refused-thread',metadata));
  assert.equal(r.status,400);assert.match((await r.json()).error.message,/^Unknown model (gpt-6-luna|codex-auto-review)\. This bridge serves claude-fable/);
 }
 assert.equal(starts().length,1);
 assert.deepEqual(logs.filter(x=>x.event==='unknown_model').map(x=>[x.model,x.source,x.structured]),
  [['gpt-6-luna','thread_description',false],['gpt-6-luna',undefined,true],['gpt-6-luna','user',true],['gpt-6-luna','code_review',true],['codex-auto-review','guardian_review',true]]);
 assert.equal(logs.some(x=>x.event==='request_error'||x.event==='error'),false);
});
test('a title request runs with no tools, and one that gets no reply is started again once',async t=>{
 const {post,logs,dir}=await setup(t,{titleStallMs:150});
 const schema={type:'object',properties:{title:{type:'string'}},required:['title'],additionalProperties:false};
 const title={...request('stall-once name this chat'),model:'claude-fable',reasoning:{effort:'low'},text:{format:{type:'json_schema',name:'title',strict:true,schema}}};
 assert.ok(title.tools.length);
 const a=await(await post(title,{headers:{Authorization:'Bearer fixture-secret','Content-Type':'application/json','thread-id':'title-thread'}})).text();
 assert.match(JSON.stringify(output(a)),/Fixture title/);
 // The app sends the chat's tools with a title request. None reach the model.
 assert.equal(logs.find(x=>x.event==='request').tools,0);
 assert.deepEqual(logs.filter(x=>x.event==='title_stalled').map(x=>[x.waited_ms,x.model]),[[150,'claude-sonnet']]);
 assert.equal(logs.filter(x=>x.event==='title_retry').length,1);assert.equal(logs.filter(x=>x.event==='claude_start').length,2);
 assert.equal(logs.filter(x=>x.event==='turn_complete').length,1);assert.deepEqual(logs.filter(x=>x.event==='error'),[]);
 // A second stall is left to the app's own limit, and a chat's turn is never restarted.
 fs.rmSync(path.join(dir,'fake-stalled'));
 const abort=new AbortController();const turn=post({...request('stall-once hello'),model:'claude-fable'},{signal:abort.signal}).then(r=>r.text()).catch(()=>null);
 await new Promise(r=>setTimeout(r,500));abort.abort();await turn;
 assert.equal(logs.filter(x=>x.event==='title_stalled').length,1);assert.equal(logs.filter(x=>x.event==='claude_start').length,3);
});
test('a chat title request runs on Haiku, and its response names the model the desktop asked for',async t=>{
 const {post,logs}=await setup(t);const thread=id=>({headers:{Authorization:'Bearer fixture-secret','Content-Type':'application/json','thread-id':id}});
 const schema={$schema:'https://json-schema.org/draft/2020-12/schema',type:'object',properties:{title:{type:'string',minLength:1,maxLength:60},description:{type:'string',minLength:1}},required:['title','description'],additionalProperties:false};
 const title={...request('name this chat'),model:'claude-fable',tools:[],reasoning:{effort:'low'},text:{format:{type:'json_schema',name:'title',strict:true,schema}}};
 const a=await(await post(title,thread('title-thread'))).text();
 assert.match(JSON.stringify(output(a)),/Fixture title/);
 assert.equal(events(a).findLast(x=>x.type==='response.completed').response.model,'claude-fable');
 const starts=()=>logs.filter(x=>x.event==='claude_start').map(x=>[x.model,x.claude_model,x.effort]);
 assert.deepEqual(starts(),[['claude-sonnet','sonnet','low']]);
 assert.ok(logs.some(x=>x.event==='request'&&x.model==='claude-sonnet'&&x.title_for==='claude-fable'));
 // The chat's own turn, and any other structured request, run on the model asked for.
 await(await post({...request('hello'),model:'claude-fable'})).text();
 assert.deepEqual(starts().at(-1),['claude-fable','fable','high']);
 const other={...request('suggest'),model:'claude-fable',tools:[],text:{format:{type:'json_schema',name:'suggestions',schema:{type:'object',properties:{suggestions:{type:'array'}},required:['suggestions']}}}};
 await(await post(other,thread('suggestions-thread'))).text();
 assert.deepEqual(starts().at(-1),['claude-fable','fable','high']);
 assert.equal(logs.filter(x=>x.event==='request'&&x.title_for).length,1);
 assert.equal(logs.some(x=>x.event==='request_error'||x.event==='error'),false);
});
test('parallel_tool_calls=false relays one host tool call per response',async t=>{
 const {post}=await setup(t);const first={...request('two-tools'),parallel_tool_calls:false};
 const a=output(await(await post(first)).text());
 assert.equal(a.length,1);assert.equal(a[0].input,'text("one");');
 const second={...first,input:[...first.input,a[0],{type:'custom_tool_call_output',call_id:a[0].call_id,output:'ONE'}]};
 const b=output(await(await post(second)).text());
 assert.equal(b.length,1);assert.equal(b[0].input,'text("two");');
 const third={...second,input:[...second.input,b[0],{type:'custom_tool_call_output',call_id:b[0].call_id,output:'TWO'}]};
 const done=JSON.stringify(output(await(await post(third)).text()));
 assert.match(done,/RESULTS/);assert.match(done,/ONE/);assert.match(done,/TWO/);
});
test('long or silent host tools are not abandoned, and long descriptions and large results reach Claude whole',async t=>{
 const {post}=await setup(t);
 assert.match(JSON.stringify(output(await(await post(request('env-probe'))).text())),/ENV 86400000 4000000 idle:0 output:200000 size:1000000 /);
});
test('Claude Code keeps the one-hour prompt cache and no MCP discovery cache, whatever the login or a rollout says',async t=>{
 // The service's own environment cannot change either.
 process.env.MCP_DISCOVERY_CACHE='1';process.env.CLAUDE_CODE_PROMPT_CACHE_TTL='5m';
 t.after(()=>{delete process.env.MCP_DISCOVERY_CACHE;delete process.env.CLAUDE_CODE_PROMPT_CACHE_TTL;});
 const {post}=await setup(t);
 assert.match(JSON.stringify(output(await(await post(request('env-probe'))).text())),/ ttl:1h discovery:0 autocompact:off /);
});
const probe=async(post,text,body={},thread='fixture')=>{
 const out=output(await(await post({...request(text),...body},{headers:{Authorization:'Bearer fixture-secret','Content-Type':'application/json','thread-id':thread}})).text());
 const reply=out.find(x=>x.type==='message').content[0].text;return JSON.parse(reply.slice(reply.indexOf(' ')+1));
};
// Sets environment variables for one test, as the bridge's own service environment would carry them.
function withEnv(t,values){
 const saved=Object.fromEntries(Object.keys(values).map(k=>[k,process.env[k]]));
 for(const [k,v] of Object.entries(values))process.env[k]=v;
 t.after(()=>{for(const [k,v] of Object.entries(saved)){if(v===undefined)delete process.env[k];else process.env[k]=v;}});
}
const failure=text=>events(text).find(x=>x.type==='response.failed')?.response.error.message;
test('login mode runs the plain Claude Code login: inherited keys, tokens and endpoints never reach it',async t=>{
 withEnv(t,{ANTHROPIC_API_KEY:'fixture-inherited-key',CLAUDE_CODE_OAUTH_TOKEN:'fixture-inherited-oauth',ANTHROPIC_BASE_URL:'http://fixture.invalid',CLAUDE_CONFIG_DIR:'/fixture/claude-config'});
 const {post,logs}=await setup(t);
 assert.deepEqual(await probe(post,'auth-probe'),{key:null,oauth:null,base:null,configDir:'/fixture/claude-config'});
 assert.equal(logs.find(x=>x.event==='claude_start').auth,'claude_login');
 assert.equal(JSON.stringify(logs).includes('fixture-inherited'),false);
});
test('with a proxy set, Claude Code still reaches the bridge directly',async t=>{
 withEnv(t,{HTTPS_PROXY:'http://proxy.invalid:8080',NO_PROXY:'fixture.internal, 10.0.0.1'});
 const {post}=await setup(t);
 assert.deepEqual(await probe(post,'proxy-probe'),{proxy:'http://proxy.invalid:8080',direct:'fixture.internal,10.0.0.1,127.0.0.1,localhost'});
});
test('API key mode gives Claude Code only the configured key and never logs it',async t=>{
 withEnv(t,{ANTHROPIC_API_KEY:'fixture-inherited-key',CLAUDE_CODE_OAUTH_TOKEN:'fixture-inherited-oauth',ANTHROPIC_BASE_URL:'http://fixture.invalid'});
 const {post,logs}=await setup(t,{auth:{mode:'api_key',apiKey:()=>'fixture-api-key'}});
 const seen=await probe(post,'auth-probe');
 assert.equal(seen.key,'fixture-api-key');assert.equal(seen.oauth,null);assert.equal(seen.base,null);
 assert.equal(logs.find(x=>x.event==='claude_start').auth,'api_key');
 assert.equal(JSON.stringify(logs).includes('fixture-api-key'),false);
});
test('API key mode without a key fails the request clearly and starts nothing',async t=>{
 const {post,logs,dir}=await setup(t,{auth:{mode:'api_key',apiKey:()=>undefined}});
 assert.match(failure(await(await post(request('hello'))).text()),/no ANTHROPIC_API_KEY/);
 assert.equal(logs.some(x=>x.event==='claude_start'),false);assert.equal(fs.existsSync(path.join(dir,'fake-starts')),false);
});
test('unknown auth modes are refused at startup',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'claude-bridge-test-'));
 await assert.rejects(startBridge({stateDir:dir,token:'x',port:0,claude:fixture,auth:{mode:'oauth_token'}}),/Unknown auth mode oauth_token/);
 fs.rmSync(dir,{recursive:true,force:true,maxRetries:30,retryDelay:100});
});
test('each catalog model starts Claude Code with its own model, effort and name; a model without efforts gets no effort flag',async t=>{
 const {post,logs}=await setup(t);
 const fable=await probe(post,'model-probe',{model:'claude-fable'},'t-fable');
 assert.deepEqual([fable.requested,fable.model,fable.effort,fable.identity],['fable','claude-fable-5-2','high','Claude Fable 5.2']);
 const opus=await probe(post,'model-probe',{},'t-opus');
 assert.deepEqual({requested:opus.requested,model:opus.model,effort:opus.effort,identity:opus.identity,webSearch:opus.webSearch},{requested:'opus',model:'claude-opus-5-6',effort:'medium',identity:'Claude Opus 5.6',webSearch:false});
 const sonnet=await probe(post,'model-probe',{model:'claude-sonnet',reasoning:{effort:'high'}},'t-sonnet');
 assert.deepEqual([sonnet.requested,sonnet.model,sonnet.effort,sonnet.identity],['sonnet','claude-sonnet-5-6','high','Claude Sonnet 5.6']);
 const haiku=await probe(post,'model-probe',{model:'claude-haiku',reasoning:{effort:'medium'}},'t-haiku');
 assert.deepEqual([haiku.requested,haiku.model,haiku.effort,haiku.identity],['haiku','claude-haiku-5-5','medium','Claude Haiku 5.5']);
 assert.deepEqual(logs.filter(x=>x.event==='claude_start').map(x=>[x.model,x.claude_model,x.effort]),[['claude-fable','fable','high'],['claude-opus','opus','medium'],['claude-sonnet','sonnet','high'],['claude-haiku','haiku','medium']]);
 assert.deepEqual(logs.filter(x=>x.event==='turn_complete').map(x=>x.model),['claude-fable-5-2','claude-opus-5-6','claude-sonnet-5-6','claude-haiku-5-5']);
 const fixed=await setup(t,{models:parseModels({models:[{slug:'haiku-4-5',claude_model:'claude-haiku-4-5-20251001',display_name:'Claude Haiku 4.5',efforts:[],context_window:200000}]})});
 const old=await probe(fixed.post,'model-probe',{model:'haiku-4-5',reasoning:{effort:'medium'}},'t-haiku-4-5');
 assert.deepEqual([old.model,old.effort,old.identity],['claude-haiku-4-5-20251001',null,'Claude Haiku 4.5']);
});
test('unknown models and unsupported efforts are refused before Claude Code starts',async t=>{
 const {post,logs}=await setup(t);
 const unknown=await post({...request('x'),model:'claude-opus-5-6'});assert.equal(unknown.status,400);
 assert.match((await unknown.json()).error.message,/Unknown model claude-opus-5-6\. This bridge serves claude-fable, claude-opus, claude-opus-5-5, claude-sonnet, claude-haiku\. There is no fallback model\./);
 const effort=await post({...request('x'),model:'claude-sonnet',reasoning:{effort:'ultra'}});assert.equal(effort.status,400);
 assert.match((await effort.json()).error.message,/Claude Sonnet 5\.6 does not support ultra effort/);
 assert.equal(logs.some(x=>x.event==='claude_start'),false);
});
test('once an alias has started, the other internal model choices are pinned to that model, and the alias stays free',async t=>{
 const {post}=await setup(t);
 const first=request('model-probe');
 const a=output(await(await post(first)).text());
 assert.deepEqual(JSON.parse(a[0].content[0].text.slice(6)).pins,{fable:null,opus:null,sonnet:null,haiku:null,subagent:null});
 const second=JSON.parse(output(await(await post({...first,input:[...first.input,...a,...request('model-probe again','user2').input]})).text())[0].content[0].text.slice(6));
 assert.equal(second.resume,true);
 assert.deepEqual(second.pins,{fable:'claude-opus-5-6',opus:null,sonnet:'claude-opus-5-6',haiku:'claude-opus-5-6',subagent:'claude-opus-5-6'});
});
test('a Claude Code update that moves an alias reaches a running bridge: the next turn runs the new release',async t=>{
 const {b,post,logs}=await setup(t);const first=request('model-probe');
 withEnv(t,{FAKE_CLAUDE_OPUS:'claude-opus-5-5'});
 const a=output(await(await post(first)).text());assert.equal(JSON.parse(a[0].content[0].text.slice(6)).model,'claude-opus-5-5');
 assert.equal(b.label(b.models.get('claude-opus')),'Claude Opus 5.5');
 process.env.FAKE_CLAUDE_OPUS='claude-opus-5-6';
 const second=JSON.parse(output(await(await post({...first,input:[...first.input,...a,...request('model-probe again','user2').input]})).text())[0].content[0].text.slice(6));
 assert.equal(second.model,'claude-opus-5-6');assert.equal(second.resume,true);
 assert.equal(b.label(b.models.get('claude-opus')),'Claude Opus 5.6');assert.equal(logs.some(x=>x.event==='error'),false);
});
test('an alias accepts another version of its family; a pinned id or another family is refused',async t=>{
 withEnv(t,{FAKE_CLAUDE_MODEL:'claude-opus-5-6'});
 const alias=await setup(t);
 assert.equal((await probe(alias.post,'model-probe')).model,'claude-opus-5-6');
 const pinned=await setup(t,{models:parseModels({models:[{slug:'opus-pinned',claude_model:'claude-opus-5-5',display_name:'Claude Opus 5.5',efforts:['low','medium'],context_window:1000000}]})});
 assert.match(failure(await(await pinned.post({...request('hello'),model:'opus-pinned'})).text()),/Claude Code started claude-opus-5-6 for Claude Opus 5\.5 \(claude-opus-5-5\)\. The bridge does not switch models silently\./);
 process.env.FAKE_CLAUDE_MODEL='claude-sonnet-5-5';
 assert.match(failure(await(await alias.post(request('hello','u9'),{headers:{Authorization:'Bearer fixture-secret','Content-Type':'application/json','thread-id':'other-family'}})).text()),/started claude-sonnet-5-5 for Claude Opus 5\.6 \(opus\)/);
});
test('a new version from an alias renames its entry, and the name survives a restart without pinning the alias',async t=>{
 withEnv(t,{FAKE_CLAUDE_MODEL:'claude-opus-5-6'});
 const {b,dir,post}=await setup(t);
 const names=async bridge=>(await(await fetch(bridge.url+'/v1/models',{headers:{Authorization:'Bearer fixture-secret'}})).json()).data.map(m=>m.display_name);
 assert.deepEqual(await names(b),['Claude Fable 5.2','Claude Opus 5.6','Claude Opus 5.5','Claude Sonnet 5.6','Claude Haiku 5.5']);
 const first=await probe(post,'model-probe',{},'t-new');
 assert.equal(first.identity,'Claude Opus 5.6');
 assert.deepEqual(await names(b),['Claude Fable 5.2','Claude Opus 5.6','Claude Opus 5.5','Claude Sonnet 5.6','Claude Haiku 5.5']);
 assert.equal((await probe(post,'model-probe',{},'t-next')).identity,'Claude Opus 5.6');
 assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir,'started-models.json'),'utf8')),{'claude-opus':'claude-opus-5-6'});
 await b.close();
 const again=await startBridge({stateDir:dir,token:'fixture-secret',port:0,claude:fixture});
 t.after(()=>again.close());
 assert.deepEqual(await names(again),['Claude Fable 5.2','Claude Opus 5.6','Claude Opus 5.5','Claude Sonnet 5.6','Claude Haiku 5.5']);
 assert.equal(again.resolvedModels.size,0);
 const restarted=await probe((body,extra)=>fetch(again.url+'/v1/responses',{method:'POST',body:JSON.stringify(body),...extra}),'model-probe',{},'t-restart');
 assert.deepEqual([restarted.identity,restarted.pins.opus],['Claude Opus 5.6',null]);
});
test('a fallback model mid-turn fails the turn instead of switching silently',async t=>{
 const {post,logs}=await setup(t);
 assert.match(failure(await(await post(request('fallback-model'))).text()),/answered with claude-opus-4-8 instead of claude-opus-5-6\. Its safety classifiers can re-run a flagged request on a fallback model/);
 assert.equal(logs.some(x=>x.event==='turn_complete'),false);
});
test('switching Claude models between turns resumes the native session on the new model',async t=>{
 const {post,logs}=await setup(t);const first=request('model-probe');
 const a=output(await(await post(first)).text());
 const next=JSON.parse(output(await(await post({...first,model:'claude-sonnet',input:[...first.input,...a,...request('model-probe on sonnet','user2').input]})).text())[0].content[0].text.slice(6));
 assert.deepEqual([next.requested,next.model,next.resume,next.identity],['sonnet','claude-sonnet-5-6',true,'Claude Sonnet 5.6']);
 assert.ok(logs.some(x=>x.event==='model_switched'&&x.from==='claude-opus'&&x.to==='claude-sonnet'));
 assert.equal(logs.some(x=>['history_branch_rebuilt','regeneration_rebuilt','error'].includes(x.event)),false);
});
test('a model change while Claude waits on a tool result rebuilds from the transcript',async t=>{
 const {post,logs}=await setup(t);const first=request('invoke-tool');
 const call=output(await(await post(first)).text())[0];
 const final=JSON.stringify(output(await(await post({...first,model:'claude-haiku',input:[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'observed once'}]})).text()));
 assert.match(final,/REPLAY/);assert.match(final,/observed once/);
 assert.ok(logs.some(x=>x.event==='model_changed'));assert.equal(logs.filter(x=>x.event==='tool_call').length,1);
 assert.equal(logs.filter(x=>x.event==='claude_start').at(-1).model,'claude-haiku');
});
test('a compaction fork keeps the session model even when the desktop asks with another',async t=>{
 const {post,logs}=await setup(t);const first={...request('hello'),model:'claude-sonnet',reasoning:{effort:'low'}};
 const answer=output(await(await post(first)).text());
 const report=JSON.parse((await checkpoint(await compact(post,{...first,model:'claude-opus',reasoning:{effort:'high'},input:[...first.input,...answer,request('next question','user2').input[0]]}))).replace(/^FORK /,''));
 assert.equal(report.fork,true);assert.equal(report.model,'claude-sonnet-5-6');assert.equal(report.effort,'low');
 assert.ok(logs.some(x=>x.event==='compaction_fork'));
});
test('the models endpoint and health check list the catalog, auth mode and search setting',async t=>{
 const {b}=await setup(t);const get=p=>fetch(b.url+p,{headers:{Authorization:'Bearer fixture-secret'}}).then(r=>r.json());
 assert.deepEqual((await get('/v1/models')).data.map(m=>[m.id,m.display_name]),[['claude-fable','Claude Fable 5.2'],['claude-opus','Claude Opus 5.6'],['claude-opus-5-5','Claude Opus 5.5'],['claude-sonnet','Claude Sonnet 5.6'],['claude-haiku','Claude Haiku 5.5']]);
 const health=await get('/health');
 assert.deepEqual([health.models,health.auth,health.web_search],[['claude-fable','claude-opus','claude-opus-5-5','claude-sonnet','claude-haiku'],'claude_login',false]);
});
test('Claude Code is found through CLAUDE_BIN, then PATH, with an install hint when missing',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'claude-bin-'));const bin=path.join(dir,process.platform==='win32'?'claude.exe':'claude');
 fs.writeFileSync(bin,'#!/bin/sh\n',{mode:0o755});fs.mkdirSync(path.join(dir,'empty'));
 assert.equal(findClaude({CLAUDE_BIN:'/custom/claude',PATH:dir},[]),'/custom/claude');
 assert.equal(findClaude({PATH:[path.join(dir,'empty'),dir].join(path.delimiter)},[]),bin);
 assert.equal(findClaude({PATH:''},[dir]),bin);
 assert.throws(()=>findClaude({PATH:path.join(dir,'empty')},[]),/Claude Code was not found\. Install it from https:\/\/code\.claude\.com/);
 fs.rmSync(dir,{recursive:true});
});
test('a hallucinated tool name is answered natively instead of ending the turn',async t=>{
 const {post,logs}=await setup(t);
 const items=output(await(await post(request('unknown-tool'))).text());
 assert.ok(items.some(x=>x.phase==='commentary'&&x.content[0].text==='Searching.'));
 assert.deepEqual(items.filter(x=>x.phase==='final_answer').map(x=>x.content[0].text),['Recovered']);
 assert.equal(items.some(x=>x.type!=='message'),false);
 assert.ok(logs.some(x=>x.event==='unknown_tool'&&x.name==='web_run'));
 assert.equal(logs.some(x=>x.event==='request_error'||x.event==='error'),false);
});
test('completed sessions release transcript data and resume after idle eviction',async t=>{
 const {post,b,logs}=await setup(t);const first=request('remember fixture');
 const previous=output(await(await post(first)).text());
 await waitUntil(()=>[...b.sessions.values()].every(s=>!s.child));
 const session=[...b.sessions.values()][0];
 assert.equal(session.stream,null);assert.equal(session.streamInput,null);
 await evictIdleSessions(b,Date.now()+300001);assert.equal(b.sessions.size,0);
 const next={...first,input:[...first.input,...previous,...request('remember next','u2').input]};
 assert.ok(output(await(await post(next)).text()));
 assert.equal(logs.filter(x=>x.event==='claude_start').at(-1).resume,true);
});
test('a new side chat imports the main chat images with a note that their listed copies are not new attachments',async t=>{
 const {post}=await setup(t);const first=request('check the checkout page');
 const shot=[{type:'custom_tool_call',call_id:'c1',name:'exec',input:'screenshot'},{type:'custom_tool_call_output',call_id:'c1',output:[{type:'input_text',text:'checkout page'},{type:'input_image',image_url:'data:image/png;base64,YQ=='}]},{type:'message',role:'assistant',content:[{type:'output_text',text:'checked'}]}];
 const side=request('any other runs?','u2').input[0];
 const replay=JSON.parse(output(await(await post({...first,input:[...first.input,...shot,side]},{headers:{Authorization:'Bearer fixture-secret','Content-Type':'application/json','thread-id':'side-chat'}})).text())[0].content[0].text.slice(7));
 assert.equal(replay.images,1);
 assert.match(replay.input,/any other runs\?\n<\/history_message>\n<developer_message>The conversation above was imported.*not an additional attachment/s);
 const plain=JSON.parse(output(await(await post({...first,input:[...first.input,shot[2],side]},{headers:{Authorization:'Bearer fixture-secret','Content-Type':'application/json','thread-id':'side-chat-plain'}})).text())[0].content[0].text.slice(7));
 assert.doesNotMatch(plain.input,/imported from the desktop transcript/);
});
test('large screenshot histories fit normal inference and compaction after bounded replay',async t=>{
 const {post,b}=await setup(t);const first=request('summarize observed screenshots');
 const image='data:image/png;base64,'+'A'.repeat(114*1024);
 const history=Array.from({length:300},(_,i)=>[
  {type:'custom_tool_call',call_id:'old'+i,name:'exec',input:'screenshot'},
  {type:'custom_tool_call_output',call_id:'old'+i,output:[{type:'input_text',text:'observation '+i},{type:'input_image',image_url:image}]}
 ]).flat();
 const body={...first,input:[...first.input,...history]};
 const bytes=Buffer.from(JSON.stringify(body));assert.ok(bytes.length>32*1024*1024);
 for(const kind of ['turn','compaction']) {
  const encoded=Buffer.from(JSON.stringify({...body,parallel_tool_calls:kind!=='compaction'}));
  const response=await post(body,{headers:{Authorization:'Bearer fixture-secret','thread-id':'images-'+kind,'content-encoding':'zstd','x-codex-turn-metadata':JSON.stringify({request_kind:kind})},body:zstdCompressSync(encoded)});
  const out=output(await response.text());assert.ok(out);
  const text=kind==='compaction'?out[0].content[0].text:JSON.stringify(out);
  assert.match(text,/observation 299/);
  const session=[...b.sessions.values()].find(s=>s.key.startsWith('images-'+kind+':'));
  assert.ok(session.record.imageCutoff>200);
 }
});
test('too many images in one message end the turn with the number that fits, and the next batch goes through',async t=>{
 const {post,logs}=await setup(t);const first=request('look at my photos');
 const photos=n=>Array.from({length:n},(_,i)=>({type:'input_image',image_url:'data:image/jpeg;base64,'+String(i).padStart(8,'0')+'A'.repeat(600*1024)}));
 first.input.at(-1).content.push(...photos(60));
 const refused=await post(first);assert.equal(refused.status,200);
 assert.match(await refused.text(),/response\.failed.*invalid_prompt.*This message has 60 images.*batches of up to 29/s);
 assert.equal(logs.filter(x=>x.event==='claude_start').length,0);
 const batch=request('first batch','u2').input.at(-1);batch.content.push(...photos(20));
 assert.match(JSON.stringify(output(await(await post({...first,input:[...first.input,batch]})).text())),/first batch/);
});
test('a running native image history rebuilds once at the window boundary and then resumes',async t=>{
 const {post,b,logs}=await setup(t);const first=request('invoke-tool');
 const a=output(await(await post(first)).text());const call=a[0];
 const images=Array.from({length:210},()=>({type:'input_image',image_url:'data:image/png;base64,YQ=='}));
 const history=[...first.input,...a,{type:'custom_tool_call_output',call_id:call.call_id,output:[{type:'input_text',text:'observed image batch'},...images]}];
 const reply=output(await(await post({...first,input:history})).text());
 assert.match(JSON.stringify(reply),/observed image batch/);
 assert.equal(logs.filter(x=>x.event==='image_history_bounded').length,1);
 assert.equal(logs.filter(x=>x.event==='tool_call').length,1);
 const cutoff=[...b.sessions.values()][0].record.imageCutoff;
 const next={...first,input:[...history,...reply,...request('continue with retained history','u2').input]};
 assert.ok(output(await(await post(next)).text()));
 assert.equal([...b.sessions.values()][0].record.imageCutoff,cutoff);
 assert.equal(logs.filter(x=>x.event==='claude_start').at(-1).resume,true);
});

test('when GPT answers between two Claude turns, the resumed session receives its messages and tool activity',async t=>{
 const {post,logs}=await setup(t);const first=request('remember fixture');
 const a=output(await(await post(first)).text());
 await waitUntil(()=>logs.some(x=>x.event==='claude_exit'));
 const gpt=[{type:'reasoning',id:'rs_1',encrypted_content:'gAAAA-gpt'},{type:'message',role:'assistant',content:[{type:'output_text',text:'GPT checked the build'}]},
  {type:'function_call',id:'fc_gpt',status:'completed',call_id:'call_gpt',name:'exec_command',arguments:'{"cmd":"make"}',encrypted_content:'gAAAA-call',internal_chat_message_metadata_passthrough:{turn_id:'turn_gpt'}},
  {type:'function_call_output',call_id:'call_gpt',output:'build ok'}];
 const input=[...first.input,...a,request('gpt turn','u2').input[0],...gpt,request('echo-input back to claude','u3').input[0]];
 const text=JSON.stringify(output(await(await post({...first,input})).text()));
 assert.match(text,/other_model_turns/);assert.match(text,/GPT checked the build/);assert.match(text,/previous_tool_call.*make/);assert.match(text,/build ok/);
 assert.doesNotMatch(text,/gAAAA|fc_gpt|turn_gpt|encrypted_content/);assert.match(text,/previous_tool_call.*call_gpt/);
 assert.equal(logs.filter(x=>x.event==='claude_start').at(-1).resume,true);
 assert.ok(logs.some(x=>x.event==='other_model_turns'&&x.items===6));
 assert.equal(logs.some(x=>x.event==='history_branch_rebuilt'),false);
});
test('the settings record the runtime adds after each message is not another model\'s turn',async t=>{
 // Runtime 0.179 puts one after the new user message, in every turn.
 const setting=effort=>({type:'configuration_update',reasoning:{effort}});
 const {post,logs}=await setup(t);const first=request('remember fixture');first.input.push(setting('low'));
 const a=output(await(await post(first)).text());
 await waitUntil(()=>logs.some(x=>x.event==='claude_exit'));
 const second={...first,input:[...first.input,...a,request('echo-input second','u2').input[0],setting('high')]};
 const b=output(await(await post(second)).text());
 assert.doesNotMatch(JSON.stringify(b),/other_model_turns|history_message/);
 assert.equal(logs.filter(x=>x.event==='claude_start').at(-1).resume,true);
 assert.ok(!logs.some(x=>['other_model_turns','history_import','history_branch_rebuilt'].includes(x.event)));
});
test('a settings record after a stopped message is not another model\'s turn',async t=>{
 const {post,logs,dir}=await setup(t);const first=request('slow-response');first.input.push({type:'configuration_update',reasoning:{effort:'low'}});
 await stopWhileStreaming(post,first,logs);
 const report=resumed(output(await(await post({...first,input:[...first.input,...request('go on','user2').input,{type:'configuration_update',reasoning:{effort:'low'}}]})).text()));
 assert.match(report.request,/go on/);assert.doesNotMatch(report.request,/other_model_turns/);
 assert.equal(report.resume,record(dir,logs).claudeId);
});
test('an image from the user\'s ChatGPT files reaches Claude as a note, and the thread keeps working',async t=>{
 const {post}=await setup(t);const first=request('echo-input what is in this image?');
 first.input[0].content.push({type:'input_image',image_url:'',file_id:'file_00000000abc'});
 const a=output(await(await post(first)).text());
 assert.ok(a,'the first turn completes');assert.match(JSON.stringify(a),/ChatGPT files \(file_00000000abc\)/);
 // Every later request carries the image as history.
 const b=output(await(await post({...first,input:[...first.input,...a,...request('echo-input and now?','u2').input]})).text());
 assert.ok(b,'the next turn completes');assert.match(JSON.stringify(b),/and now\?/);
});
test('an image the user sent GPT is named as a copy when Claude takes the thread back',async t=>{
 const {post,logs}=await setup(t);const first=request('remember fixture');
 const a=output(await(await post(first)).text());
 await waitUntil(()=>logs.some(x=>x.event==='claude_exit'));
 const toGpt=request('what is in this picture?','u2').input[0];toGpt.content.push({type:'input_image',image_url:'data:image/png;base64,YQ=='});
 const gpt=[{type:'message',role:'assistant',content:[{type:'output_text',text:'GPT saw a cat'}]}];
 const input=[...first.input,...a,toGpt,...gpt,request('echo-input did that image come with this message?','u3').input[0]];
 const text=JSON.stringify(output(await(await post({...first,input})).text()));
 assert.match(text,/other_model_turns/);assert.match(text,/GPT saw a cat/);
 assert.match(text,/The other model's turns above come from the desktop transcript\..*The images come from earlier in the conversation\..*is a file copy of an image already visible above/);
 assert.equal(logs.filter(x=>x.event==='claude_start').at(-1).resume,true);
});
// The fake's record of each prompt and assistant message, like a Claude Code transcript.
const entries=dir=>fs.readFileSync(path.join(dir,'fake-entries'),'utf8').trim().split('\n').map(l=>JSON.parse(l));
const rebuilt=logs=>logs.filter(x=>['interrupted_turn_recovery','history_import','history_branch_rebuilt','regeneration_rebuilt'].includes(x.event)).map(x=>x.event);
const exits=logs=>logs.filter(x=>x.event==='claude_exit').length;
// Stop a streaming response and wait for its process to exit.
async function stopStreaming(post,body,logs){await stopWhileStreaming(post,body,logs);await waitUntil(()=>exits(logs)===logs.filter(x=>x.event==='claude_start').length);}
test('a turn that ends with an API error resumes the native session when the desktop retries it',async t=>{
 const {post,logs,dir}=await setup(t);const first=request('hello');
 const a=output(await(await post(first)).text());
 const failing={...first,input:[...first.input,...a,...request('api-error-529 please','user2').input]};
 assert.match(failure(await(await post(failing)).text()),/API Error: 529/);
 await waitUntil(()=>logs.filter(x=>x.event==='claude_exit').length===2);
 const report=resumed(output(await(await post(failing)).text()));
 assert.equal(report.resume,record(dir,logs).claudeId);
 assert.match(report.request,/turn_stopped>Your previous attempt at this turn ended with an API error \(status 529\) before it finished\. The user did not stop it.*Continue the task from where it stopped/);
 // Claude Code kept the failed prompt.
 assert.doesNotMatch(report.request,/api-error-529 please/);
 assert.ok(logs.some(x=>x.event==='stopped_turn_resumed'&&x.reason==='api_error'&&x.items===0));
 assert.deepEqual(rebuilt(logs),[]);
});
test('a message sent after an API error follows the note, and an error that is not an API error still rebuilds',async t=>{
 const {post,logs,dir}=await setup(t);const first=request('api-error-429');
 assert.match(failure(await(await post(first)).text()),/API Error: 429/);
 await waitUntil(()=>logs.some(x=>x.event==='claude_exit'));
 const report=resumed(output(await(await post({...first,input:[...first.input,...request('is it back?','user2').input]})).text()));
 assert.equal(report.resume,record(dir,logs).claudeId);
 assert.match(report.request,/ended with an API error \(status 429\).*intact\.<\/turn_stopped>.*is it back\?/);assert.doesNotMatch(report.request,/Continue the task/);
 const other=await setup(t);const hello=request('hello');const said=output(await(await other.post(hello)).text());
 const plain={...hello,input:[...hello.input,...said,...request('plain-error','user2').input]};
 assert.match(failure(await(await other.post(plain)).text()),/fixture failure/);
 await waitUntil(()=>exits(other.logs)===2);
 assert.match(JSON.stringify(output(await(await other.post({...plain,input:[...plain.input,...request('again','user3').input]})).text())),/REPLAY/);
 assert.ok(other.logs.some(x=>x.event==='interrupted_turn_recovery'));
});
test('a message the safety filter flags ends with a plain note, and Claude Code does not run it again on another model',async t=>{
 const {post,logs,dir}=await setup(t);const first=request('safety-flag please');
 const said=failure(await(await post(first)).text());
 assert.match(said,/^Claude Opus 5\.6's safety filter flagged this message, so it did not reply\. The bridge runs only the model you picked, so Claude Code does not retry on an older model\. To continue, switch this chat to Claude Haiku 5\.5 or rephrase the message\.\n\nAPI Error: Opus 5\.5's safeguards flagged/);
 assert.match(said,/Request ID: req_fixture/);assert.doesNotMatch(said,/instead of/);
 assert.ok(logs.some(x=>x.event==='safety_flag'&&x.model==='claude-opus'));
 // The turn resumes on the model the user switches to.
 await waitUntil(()=>exits(logs)===1);
 const report=resumed(output(await(await post({...first,model:'claude-haiku'})).text()));
 assert.equal(report.resume,record(dir,logs).claudeId);
 assert.match(report.request,/ended with an API error before it finished/);
 assert.ok(logs.some(x=>x.event==='stopped_turn_resumed'&&x.reason==='api_error'));
});
test('an API error after a tool result and a queued message resumes without sending either again',async t=>{
 const {post,logs,dir}=await setup(t);
 for(const [thread,mode] of [['started','tool-then-api-error'],['unstarted','tool-then-api-error unstarted']]) {
  const headers={headers:{Authorization:'Bearer fixture-secret','Content-Type':'application/json','thread-id':thread}};
  const first=request(mode);const call=output(await(await post(first,headers)).text())[0];
  const input=[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'build id B-7731'},...request('btw add ZEBRA','user2').input];
  const before=exits(logs);
  assert.match(failure(await(await post({...first,input},headers)).text()),/API Error: 429/);
  await waitUntil(()=>exits(logs)>before);
  const report=resumed(output(await(await post({...first,input},headers)).text()));
  assert.match(report.request,/ended with an API error \(status 429\)/);assert.doesNotMatch(report.request,/B-7731/);
  // Claude Code records a queued message once it adds it to the conversation; one it never added is sent again.
  if(thread==='started')assert.doesNotMatch(report.request,/ZEBRA/);else assert.equal(report.request.split('btw add ZEBRA').length,2);
 }
 assert.equal(logs.filter(x=>x.event==='tool_call').length,2);
 assert.deepEqual(rebuilt(logs),[]);
});
const aborted={type:'message',role:'developer',content:[{type:'input_text',text:'<turn_aborted>The user interrupted the previous turn.</turn_aborted>'}]};
// Posts a request and cancels it once its Claude Code process has started.
async function stopAtInit(post,body,logs) {
 const count=event=>logs.filter(x=>x.event===event).length;const starts=count('claude_start');
 const abort=new AbortController();const pending=post(body,{signal:abort.signal}).then(r=>r.text()).catch(()=>{});
 await waitUntil(()=>count('claude_start')>starts);abort.abort();await pending;
 await waitUntil(()=>count('claude_exit')===count('claude_start'));
}
test('a Stop before Claude Code reports init stops it at init, so the message is recorded once and the turn resumes',async t=>{
 const {post,logs,dir}=await setup(t);const first=request('hello');
 const a=output(await(await post(first)).text());
 const slow={...first,input:[...first.input,...a,...request('slow-init-400 second question','user2').input]};
 await stopAtInit(post,slow,logs);
 assert.ok(logs.some(x=>x.event==='stopped_at_init'));
 // The user stops the turn and sends another message right away.
 const report=resumed(output(await(await post({...slow,input:[...slow.input,aborted,...request('and a third','user3').input]})).text()));
 assert.equal(report.resume,record(dir,logs).claudeId);
 assert.match(report.request,/and a third/);assert.doesNotMatch(report.request,/second question/);
 assert.equal(entries(dir).filter(e=>e.kind==='prompt'&&e.text.includes('second question')).length,1);
 assert.ok(logs.some(x=>x.event==='stopped_turn_resumed'&&x.reason==='Desktop cancelled or disconnected.'));
 assert.deepEqual(rebuilt(logs),[]);
});
test('a message sent before Claude starts to reply starts the turn again with both messages, so no unanswered message is left behind',async t=>{
 const {post,logs,dir}=await setup(t);const first=request('hello');
 const a=output(await(await post(first)).text());
 const slow={...first,input:[...first.input,...a,...request('slow-init-400 how to spell vitaly','user2').input]};
 await stopAtInit(post,slow,logs);
 assert.ok(logs.some(x=>x.event==='stopped_at_init'));
 // The desktop samples again with the new message and no <turn_aborted> note.
 // The restarted turn is stopped before its reply too.
 const steer={...slow,input:[...slow.input,...request('????','user3').input]};
 await stopAtInit(post,steer,logs);
 assert.ok(logs.some(x=>x.event==='unanswered_turn_restarted'&&x.source==='native_session'&&x.items===2));
 const final={...steer,input:[...steer.input,...request('hello??','user4').input]};
 const out=output(await(await post(final)).text());const said=out[0].content[0].text;
 assert.match(said,/^TRUNCATED /);const report=JSON.parse(said.slice(10));
 const e=entries(dir);const prompts=e.filter(x=>x.kind==='prompt'&&x.text.includes('how to spell vitaly'));
 assert.equal(prompts.length,3);
 assert.equal(report.resume,record(dir,logs).claudeId);
 // Back to the first turn's reply each time, dropping the latest unanswered prompt.
 assert.equal(report.at,e.find(x=>x.kind==='assistant').uuid);
 assert.equal(report.drops,prompts[1].uuid);
 // One plain turn: every message, a time note, and no stop or mid-turn notes.
 assert.match(report.request,/how to spell vitaly[\s\S]*\?\?\?\?[\s\S]*hello\?\?[\s\S]*current_time/);
 assert.doesNotMatch(report.request,/turn_stopped|while you were working/);
 assert.deepEqual(logs.filter(x=>x.event==='unanswered_turn_restarted').map(x=>x.items),[2,3]);
 assert.equal(logs.some(x=>x.event==='stopped_turn_resumed'),false);assert.deepEqual(rebuilt(logs),[]);
 // The next turn continues the same native session.
 const next=JSON.stringify(output(await(await post({...final,input:[...final.input,...out,...request('echo-input next','user5').input]})).text()));
 assert.match(next,/ECHO .*echo-input next/);assert.doesNotMatch(next,/vitaly/);
 assert.equal(logs.filter(x=>x.event==='claude_start').at(-1).resume,true);assert.deepEqual(rebuilt(logs),[]);
});
test('a message sent before Claude starts the first reply of a session starts a new session with both messages',async t=>{
 const {post,logs,dir}=await setup(t);
 const first=request('slow-init-400 echo-input how to spell vitaly');
 await stopAtInit(post,first,logs);
 assert.ok(logs.some(x=>x.event==='stopped_at_init'));
 const said=JSON.stringify(output(await(await post({...first,input:[...first.input,...request('????','user2').input]})).text()));
 assert.match(said,/ECHO [\s\S]*how to spell vitaly[\s\S]*\?\?\?\?/);assert.doesNotMatch(said,/turn_stopped|while you were working|RESUMED/);
 const starts=logs.filter(x=>x.event==='claude_start');
 assert.equal(starts.length,2);assert.equal(starts[1].resume,false);
 assert.ok(logs.some(x=>x.event==='unanswered_turn_restarted'&&x.source==='desktop_transcript'));
 const saved=record(dir,logs);assert.ok(saved.recoveredFrom);assert.notEqual(saved.recoveredFrom,saved.claudeId);
});
test('a message sent after Claude started to reply resumes the turn and says the synthetic reply was not Claude\'s',async t=>{
 const {post,logs}=await setup(t);const first=request('slow-response');
 await stopWhileStreaming(post,first,logs);
 const report=resumed(output(await(await post({...first,input:[...first.input,...request('????','user2').input]})).text()));
 assert.match(report.request,/No response requested\.\\?" reply for the same reason\. You did not send that reply, and the user did not see it\./);
 assert.ok(logs.some(x=>x.event==='stopped_turn_resumed'&&x.steer===true));
 assert.equal(logs.some(x=>x.event==='unanswered_turn_restarted'),false);
});
test('a Stop before an init that never comes stops Claude Code after the wait and the next request rebuilds',async t=>{
 const {post,logs}=await setup(t,{initWaitMs:200});const first=request('hello');
 const a=output(await(await post(first)).text());
 const stuck={...first,input:[...first.input,...a,...request('never-init stuck','user2').input]};
 const abort=new AbortController();const pending=post(stuck,{signal:abort.signal}).then(r=>r.text()).catch(()=>{});
 await waitUntil(()=>logs.filter(x=>x.event==='claude_start').length===2);abort.abort();await pending;
 await waitUntil(()=>logs.filter(x=>x.event==='claude_exit').length===2);
 assert.ok(logs.some(x=>x.event==='init_overdue'));
 assert.ok(output(await(await post({...stuck,input:[...stuck.input,...request('hello again','user3').input]})).text()));
 assert.ok(logs.some(x=>x.event==='interrupted_turn_recovery'));
});
test('a stopped message the user edits or withdraws is dropped from the native session instead of rebuilding it',async t=>{
 const {post,logs,dir}=await setup(t);const first=request('hello');
 const a=output(await(await post(first)).text());
 await stopStreaming(post,{...first,input:[...first.input,...a,...request('slow-response','user2').input]},logs);
 const note={type:'message',role:'developer',content:[{type:'input_text',text:'<turn_aborted>The user interrupted the previous turn.</turn_aborted>'}]};
 const edited={...first,input:[...first.input,...a,note,...request('edited question','user3').input]};
 const out=output(await(await post(edited)).text());
 const said=out[0].content[0].text;assert.match(said,/^TRUNCATED /);const report=JSON.parse(said.slice(10));
 const e=entries(dir);
 assert.equal(report.resume,record(dir,logs).claudeId);
 // Back to the first turn's reply, dropping the stopped turn.
 assert.equal(report.at,e.find(x=>x.kind==='assistant').uuid);
 assert.equal(report.drops,e.find(x=>x.kind==='prompt'&&x.text.includes('slow-response')).uuid);
 assert.match(report.request,/turn_aborted.*edited question.*current_time/);assert.doesNotMatch(report.request,/slow-response|turn_stopped/);
 assert.ok(logs.some(x=>x.event==='withdrawn_turn_dropped'&&x.items===2));
 assert.deepEqual(rebuilt(logs),[]);
 // The next turn continues the same native session.
 const next=JSON.stringify(output(await(await post({...edited,input:[...edited.input,...out,...request('echo-input next','user4').input]})).text()));
 assert.match(next,/ECHO .*echo-input next/);assert.doesNotMatch(next,/edited question/);
 assert.equal(logs.filter(x=>x.event==='claude_start').at(-1).resume,true);assert.deepEqual(rebuilt(logs),[]);
});
test('a withdrawn message stopped before init is dropped too',async t=>{
 const {post,logs,dir}=await setup(t);const first=request('hello');
 const a=output(await(await post(first)).text());
 const abort=new AbortController();const pending=post({...first,input:[...first.input,...a,...request('slow-init-300 typo','user2').input]},{signal:abort.signal}).then(r=>r.text()).catch(()=>{});
 await waitUntil(()=>logs.filter(x=>x.event==='claude_start').length===2);abort.abort();await pending;
 await waitUntil(()=>logs.filter(x=>x.event==='claude_exit').length===2);
 const said=output(await(await post({...first,input:[...first.input,...a,...request('fixed question','user3').input]})).text())[0].content[0].text;
 const report=JSON.parse(said.replace(/^TRUNCATED /,''));
 assert.equal(report.drops,entries(dir).find(x=>x.kind==='prompt'&&x.text.includes('slow-init-300 typo')).uuid);
 assert.match(report.request,/fixed question/);assert.deepEqual(rebuilt(logs),[]);
});
test('when Claude Code refuses to drop a withdrawn turn, the same request rebuilds from the desktop transcript',async t=>{
 const {post,logs}=await setup(t);const first=request('hello');
 const a=output(await(await post(first)).text());
 await stopStreaming(post,{...first,input:[...first.input,...a,...request('slow-response','user2').input]},logs);
 const text=await(await post({...first,input:[...first.input,...a,...request('refuse-truncation edited','user3').input]})).text();
 assert.equal(failure(text),undefined);
 const out=JSON.stringify(output(text));assert.match(out,/REPLAY/);assert.match(out,/refuse-truncation edited/);
 assert.deepEqual(logs.filter(x=>['withdrawn_turn_dropped','withdrawn_turn_refused','interrupted_turn_recovery','history_import'].includes(x.event)).map(x=>x.event),['withdrawn_turn_dropped','withdrawn_turn_refused','interrupted_turn_recovery','history_import']);
 assert.equal(logs.some(x=>x.event==='error'),false);
 // The exit that was not clean says the bridge did not ask for it; a clean exit carries no extra fields.
 assert.equal(logs.find(x=>x.event==='claude_exit'&&x.code===1).stopping,false);assert.ok(logs.filter(x=>x.event==='claude_exit'&&x.code===0).every(x=>!('stopping' in x)));
});
test('a withdrawn message whose turn reached the host with a tool call is rebuilt',async t=>{
 const {post,logs,b}=await setup(t);const first=request('hello');
 const a=output(await(await post(first)).text());
 output(await(await post({...first,input:[...first.input,...a,...request('invoke-tool','user2').input]})).text());
 await evictIdleSessions(b,Date.now()+7200001);await waitUntil(()=>logs.filter(x=>x.event==='claude_exit').length===2);
 assert.ok(output(await(await post({...first,input:[...first.input,...a,...request('something else','user3').input]})).text()));
 assert.ok(logs.some(x=>x.event==='interrupted_turn_recovery'));assert.equal(logs.some(x=>x.event==='withdrawn_turn_dropped'),false);
});
test('Claude Code exiting while the host runs a tool, as in a restart, saves the turn so the result resumes it',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'claude-bridge-test-'));const logs=[];let b;
 t.after(async()=>{await b?.close();fs.rmSync(dir,{recursive:true,force:true,maxRetries:30,retryDelay:100});});
 const start=()=>startBridge({stateDir:dir,token:'fixture-secret',port:0,claude:fixture,log:(event,data)=>logs.push({event,...data})});
 const poster=b=>(thread,body)=>fetch(b.url+'/v1/responses',{method:'POST',headers:{Authorization:'Bearer fixture-secret','Content-Type':'application/json','thread-id':thread},body:JSON.stringify(body)});
 b=await start();
 // A restart signals Claude Code before the bridge: SIGTERM ends it, SIGINT makes it cancel the call and exit.
 const turns={};
 for(const [thread,mode,signal] of [['term','invoke-tool','SIGTERM'],['int','abort-on-sigint','SIGINT']]) {
  const first=request(mode);const call=output(await(await poster(b)(thread,first)).text())[0];
  const session=[...b.sessions.values()].find(s=>s.key.startsWith(thread+':'));
  turns[thread]={first,call,claudeId:session.record.claudeId};
  session.child.kill(signal);await waitUntil(()=>!session.child);
  assert.equal(session.record.stop.reason,'claude_exited');assert.equal(session.record.stop.sent,1);
 }
 await b.close();b=await start();
 for(const [thread,{first,call,claudeId}] of Object.entries(turns)) {
  const report=resumed(output(await(await poster(b)(thread,{...first,input:[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'ran during restart'}]})).text()));
  assert.equal(report.resume,claudeId);
  assert.match(report.request,/Your previous turn was cut off\. Claude Code stopped waiting for a host tool call.*The output the host recorded follows.*ran during restart/);
 }
 assert.equal(logs.filter(x=>x.event==='stopped_turn_resumed'&&x.reason==='claude_exited').length,2);
 assert.deepEqual(rebuilt(logs),[]);assert.equal(logs.some(x=>x.event==='error'),false);
});
test('bridge shutdown stops every session before waiting on any, so each one still starting records its stop at init',async t=>{
 const {b,post,logs}=await setup(t);
 const pending=['a','b'].map(thread=>post(request('slow-init-400 hello '+thread),{headers:{Authorization:'Bearer fixture-secret','Content-Type':'application/json','thread-id':'shutdown-'+thread}}).then(r=>r.text()).catch(()=>{}));
 await waitUntil(()=>logs.filter(x=>x.event==='claude_start').length===2);
 await b.close();await Promise.all(pending);
 const at=event=>logs.map((x,i)=>x.event===event?i:-1).filter(i=>i>=0);
 assert.equal(at('cancel').length,2);assert.ok(at('cancel')[1]<at('claude_exit')[0],'both sessions were stopped before either exited');
 assert.equal(logs.filter(x=>x.event==='stopped_at_init'&&x.reason==='Bridge shutting down.').length,2);
 for(const s of b.sessions.values())assert.equal(s.record.stop?.reason,'Bridge shutting down.');
});

test('a thought before the first tool call of a later turn stays private',async t=>{
 const {post,b,logs}=await setup(t);const first=request('hello');
 const a=output(await(await post(first)).text());
 // A mid-turn message whose turn ended before Claude's next step leaves this set.
 [...b.sessions.values()][0].ack={thinking:''};
 const out=output(await(await post({...first,input:[...first.input,...a,...request('think-then-tool','user2').input]})).text());
 assert.equal(out[0].type,'custom_tool_call');
 assert.doesNotMatch(JSON.stringify(out),/PRIVATE THOUGHT/);
 assert.equal(logs.some(x=>x.event==='steering_ack_from_thinking'),false);
});
test('a Stop and a resend while the stopped request is still being set up both settle',async t=>{
 const {post,b,logs}=await setup(t);const first=request('stop-after-tool');
 const call=output(await(await post(first)).text())[0];
 const history=[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'323'}];
 const abort=new AbortController();const res=await post({...first,input:history},{signal:abort.signal});
 const reader=res.body.getReader();let chunks='';
 while(!chunks.includes('waiting after tool')){const {value}=await reader.read();chunks+=new TextDecoder().decode(value);}
 abort.abort();
 const session=[...b.sessions.values()][0];
 await waitUntil(()=>session.stopping);
 // The next request waits for that process to exit, and is stopped meanwhile.
 const next={...first,input:[...history,...request('continue now','user2').input]};
 const stop=new AbortController();const waiting=post(next,{signal:stop.signal}).catch(()=>null);
 await waitUntil(()=>session.accepting);
 stop.abort();await waiting;
 const again=await post(next);
 assert.equal(again.status,200);
 assert.ok(output(await again.text()));
 assert.equal(logs.some(x=>x.event==='request_error'&&/already accepting/.test(x.message)),false);
});

test('GPT turns after a stopped Claude turn reach Claude as the other model\'s, from the cache',async t=>{
 const {post,logs,dir}=await setup(t);const first=request('slow-response');
 await stopWhileStreaming(post,first,logs);
 const note={type:'message',role:'developer',content:[{type:'input_text',text:'<turn_aborted>The user interrupted the previous turn.</turn_aborted>'}]};
 const gpt=[{type:'message',id:'msg_gpt1',role:'assistant',content:[{type:'output_text',text:'GPT checked the logs.'}]},
  {type:'function_call',id:'fc_gpt1',call_id:'call_gpt',name:'exec_command',arguments:'{"cmd":"ls"}'},
  {type:'function_call_output',call_id:'call_gpt',output:'gpt tool output'}];
 const input=[...first.input,note,...request('ask gpt','user2').input,...gpt,...request('back to claude','user3').input];
 const report=resumed(output(await(await post({...first,input})).text()));
 assert.match(report.request,/turn_stopped.*stopped before it finished.*turn_aborted.*other_model_turns.*ask gpt.*GPT checked the logs.*gpt tool output.*back to claude/);
 assert.doesNotMatch(report.request,/may still have run|Continue the task/);
 assert.equal(report.resume,record(dir,logs).claudeId);
 assert.ok(logs.some(x=>x.event==='stopped_turn_resumed'&&x.other_model_items===5));
});
test('a thread whose screenshots take its request past 64 MiB is read in pieces and answered',async t=>{
 // November 3: 117 screenshots from tool calls took one thread past 256 MiB,
 // and the desktop got a 413 on every retry.
 const {b,logs}=await setup(t);
 const shot=i=>'data:image/png;base64,'+String(i).padStart(4,'0')+'A'.repeat(4*1024*1024);
 const steps=Array.from({length:20},(_,i)=>[{type:'custom_tool_call',call_id:'s'+i,name:'exec',input:'screenshot'},
  {type:'custom_tool_call_output',call_id:'s'+i,output:[{type:'input_text',text:'still '+i},{type:'input_image',image_url:shot(i)}]}]).flat();
 const body={...request('echo-input the screenshots are above'),input:[...steps,...request('echo-input the screenshots are above').input]};
 const raw=Buffer.from(JSON.stringify(body));assert.ok(raw.length>64*1024*1024);
 const res=await fetch(b.url+'/v1/responses',{method:'POST',headers:{Authorization:'Bearer fixture-secret','Content-Type':'application/json','Content-Encoding':'zstd','thread-id':'screenshots'},body:zstdCompressSync(raw)});
 assert.equal(res.status,200);
 const said=JSON.stringify(output(await res.text()));
 assert.match(said,/ECHO/);assert.match(said,/the screenshots are above/);
 // Claude Code sends each at its 500 KB budget, so all 20 fit the window.
 assert.equal(said.match(/<base64 \d+>/g)?.length,20);
 assert.equal(logs.some(x=>x.event==='request_error'),false);
});
// About 2 GB of memory for a few seconds, so it runs only when asked.
test('a 600 MB thread, past the old limit and V8\'s longest string, is answered',{skip:!process.env.LARGE_REQUEST_TEST},async t=>{
 const {b,logs}=await setup(t);
 const shot=i=>'data:image/png;base64,'+String(i).padStart(4,'0')+'A'.repeat(8*1024*1024);
 const steps=Array.from({length:75},(_,i)=>[{type:'custom_tool_call',call_id:'s'+i,name:'exec',input:'screenshot'},
  {type:'custom_tool_call_output',call_id:'s'+i,output:[{type:'input_text',text:'still '+i},{type:'input_image',image_url:shot(i)}]}]).flat();
 const ask=request('echo-input the screenshots are above');
 // Written in pieces, since the body itself is longer than a string can be.
 const pieces=[Buffer.from(JSON.stringify({...ask,input:[]}).slice(0,-2))];
 for(const item of [...steps,...ask.input])pieces.push(Buffer.from((pieces.length>1?',':'')+JSON.stringify(item)));
 pieces.push(Buffer.from(']}'));
 const raw=Buffer.concat(pieces);assert.ok(raw.length>600*1000*1000);
 const res=await fetch(b.url+'/v1/responses',{method:'POST',headers:{Authorization:'Bearer fixture-secret','Content-Type':'application/json','Content-Encoding':'zstd','thread-id':'huge'},body:zstdCompressSync(raw)});
 assert.equal(res.status,200);
 assert.match(JSON.stringify(output(await res.text())),/ECHO.*the screenshots are above/);
 assert.equal(logs.some(x=>x.event==='request_error'),false);
});
