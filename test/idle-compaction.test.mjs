import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {startBridge,idleCompactions,idleSettings,IDLE_COMPACTION} from '../src/server.mjs';
import {idleEligible} from '../src/session.mjs';
import {openCheckpoint} from '../src/protocol.mjs';
const MODEL='claude-opus';
const fixture=fileURLToPath(new URL('./fake-claude.mjs',import.meta.url));fs.chmodSync(fixture,0o755);
const tools=[{type:'custom',name:'exec',description:'test'}];
const user=(text,id)=>({type:'message',id,role:'user',content:[{type:'input_text',text}]});
const request=(text,id='user1')=>({model:MODEL,stream:true,tools,instructions:'fixture',reasoning:{effort:'high'},input:[user(text,id)]});
const events=text=>text.split('\n').filter(x=>x.startsWith('data: ')).map(x=>JSON.parse(x.slice(6)));
const output=text=>events(text).findLast(x=>x.type==='response.completed')?.response.output;
const texts=out=>out.filter(x=>x.type==='message').map(x=>({phase:x.phase,text:x.content[0].text}));
// The probe's prompt excerpt can carry escaped quotes.
const args=out=>{const raw=/ARGS (\{.*\})/.exec(texts(out).map(x=>x.text).join(''))[1];try{return JSON.parse(raw);}catch{return JSON.parse(raw.replaceAll('\\"','"'));}};
const MINUTE=60000;
async function waitUntil(predicate) {
 for(let i=0;i<400&&!predicate();i++)await new Promise(r=>setTimeout(r,10));
 assert.ok(predicate(),'condition not reached');
}
// The fixture's turns use 15 tokens of context, so the threshold is lowered.
async function setup(t,options={}) {
 const dir=options.dir??fs.mkdtempSync(path.join(os.tmpdir(),'claude-bridge-idle-'));const logs=[];
 const b=await startBridge({stateDir:dir,token:'fixture-secret',port:0,claude:fixture,log:(event,data)=>logs.push({event,...data}),idleCompaction:{minTokens:10},...options});
 t.after(async()=>{await b.close();if(!options.dir)fs.rmSync(dir,{recursive:true,force:true,maxRetries:30,retryDelay:100});});
 const post=(body,headers={})=>fetch(b.url+'/v1/responses',{method:'POST',headers:{Authorization:'Bearer fixture-secret','Content-Type':'application/json','thread-id':'fixture',...headers},body:JSON.stringify(body)});
 const turn=async(body,headers)=>{const out=output(await(await post(body,headers)).text());await waitUntil(()=>[...b.sessions.values()].every(s=>!s.child));return out;};
 // Every compaction Claude ran. The bridge's idle ones run without partial messages.
 const runs=()=>fs.existsSync(path.join(dir,'fake-compactions'))?fs.readFileSync(path.join(dir,'fake-compactions'),'utf8').trim().split('\n').map(l=>JSON.parse(l)):[];
 const compactions=()=>runs().filter(x=>!x.partial);
 return {b,dir,logs,post,turn,compactions,runs};
}
// Runs the idle timer just past 54 minutes after a thread's last request.
async function fire(b,{thread='fixture',after=54*MINUTE+1}={}) {
 const [key,candidate]=[...b.idle.candidates].find(([,c])=>c.thread===thread)??[];
 assert.ok(candidate,'no idle candidate for '+thread);
 await idleCompactions(b,candidate.cacheAt+after);await Promise.all([...b.idle.jobs]);
 return b.sessions.get(key);
}
const COMPACT={'x-codex-turn-metadata':JSON.stringify({request_kind:'compaction'})};
const usageOf=text=>events(text).findLast(x=>x.type==='response.completed').response.usage;
const claudeIdOf=(b,thread='fixture')=>[...b.sessions.values()].find(s=>s.record.thread===thread&&s.record.kind==='turn').record.claudeId;
test('the defaults are Claude Code\'s: 200K tokens, 54 minutes of a one-hour cache',()=>{
 assert.equal(IDLE_COMPACTION.minTokens,200000);assert.equal(IDLE_COMPACTION.afterMs,0.9*60*MINUTE);
 const r={kind:'turn',started:true,inflight:false,cacheAt:1,contextTokens:200000};
 assert.equal(idleEligible(r,200000),true);
 for(const change of [{contextTokens:199999},{kind:'compaction'},{subagent:true},{structured:true},{inflight:true},{stop:{reason:'x'}},{started:false},{cacheAt:null}])
  assert.equal(idleEligible({...r,...change},200000),false,JSON.stringify(change));
 assert.equal(idleEligible(r,0),false);
 // The size the desktop shows: tokens that older idle summaries replaced count.
 assert.equal(idleEligible({...r,contextTokens:150000,summarized:50000},200000),true);
 // A turn that started from an idle checkpoint waits for the desktop's compaction instead.
 assert.equal(idleEligible({...r,compactDue:{}},200000),false);
 // A guess at the next message is never resumed.
 assert.equal(idleEligible({...r,prediction:true},200000),false);
 // A turn stopped after it reached the API counts, at the cache time of its last request.
 assert.equal(idleEligible({...r,inflight:true,stop:{reason:'api_error',cacheAt:1}},200000),true);
 assert.equal(idleEligible({...r,inflight:true,stop:{reason:'Desktop cancelled or disconnected.',cacheAt:1}},200000),true);
 for(const stop of [{reason:'api_error'},{reason:'api_error',cacheAt:2},{reason:'compacted_mid_turn',cacheAt:1}])
  assert.equal(idleEligible({...r,inflight:true,stop},200000),false,JSON.stringify(stop));
});
// The desktop's answer to a call that names no tool.
const unsupported=call=>({type:'function_call_output',call_id:call.call_id,output:'unsupported call: '+call.name});
const checkpointCallOf=out=>{assert.equal(out.length,1);assert.equal(out[0].type,'function_call');assert.equal(out[0].name,'claude_bridge_checkpoint');return out[0];};
test('settings.json turns idle compaction off or moves its threshold, to no less than 100K',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'claude-bridge-idle-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:30,retryDelay:100}));
 const file=path.join(dir,'settings.json');
 assert.deepEqual(idleSettings(file),{});
 for(const [settings,expected] of [[{idleCompaction:false},{minTokens:0}],[{idleCompactMinTokens:300000},{minTokens:300000}],[{idleCompactMinTokens:5000},{minTokens:100000}],[{idleCompaction:true},{}],[null,{}],['{not json',{}]]) {
  fs.writeFileSync(file,typeof settings==='string'?settings:JSON.stringify(settings));
  assert.deepEqual(idleSettings(file),expected,JSON.stringify(settings));
 }
});
test('an idle turn gets a checkpoint on a fork with its own settings; a cold return asks the desktop to compact first, that compaction gets the checkpoint, and Claude starts once in the new window',async t=>{
 const {b,logs,turn,post,compactions,runs}=await setup(t);const first=request('args-probe first');
 const one=await turn(first);
 const original=claudeIdOf(b);
 const s=await fire(b);
 const [run]=compactions();
 // The flags of a turn, so the fork reads the cache, and the desktop's own compaction request.
 assert.deepEqual({fork:run.fork,from:run.from,effort:run.effort,slash:run.slash,tools:run.tools},{fork:true,from:original,effort:'high',slash:false,tools:['exec']});
 assert.match(run.prompt,/^fixture/);
 const checkpoint=s.record.idle.checkpoint;const report=JSON.parse(checkpoint.replace(/^FORK /,''));
 assert.equal(report.resume,original);assert.equal(report.caching,'on');assert.match(report.request,/compaction_request/);
 assert.equal(s.record.claudeId,original);assert.ok(logs.some(x=>x.event==='idle_compacted'&&x.after===Math.ceil(checkpoint.length/4)));
 // The cache the compaction read has now expired, here and in the record a compaction reads.
 s.record.idle.at-=60*MINUTE+1;s.save();
 const starts=()=>logs.filter(x=>x.event==='claude_start').length;const before=starts();
 const second=[...first.input,...one,user('echo-input second','user2')];
 const askText=await(await post({...first,input:second})).text();
 // One call that names no tool, at the desktop's compaction limit, and Claude does not start.
 const call=checkpointCallOf(output(askText));
 assert.ok(call.call_id.startsWith('call_claude_bridge_checkpoint_'));
 const usage=usageOf(askText);assert.equal(usage.input_tokens,400001);assert.equal(usage.total_tokens,400001);
 assert.equal(starts(),before);assert.ok(s.record.idle);assert.equal(s.record.claudeId,original);assert.equal(s.record.compactDue,undefined);
 assert.ok(logs.some(x=>x.event==='idle_compaction_used'&&x.compact_first===true));
 // The desktop answers the call and compacts. The compaction gets the idle
 // checkpoint with the new message, without the call or its answer.
 const out=output(await(await post({...first,input:[...second,call,unsupported(call)]},COMPACT)).text());
 const sent=openCheckpoint(out[1].encrypted_content,'fixture-secret');
 assert.equal(out[0].content[0].text,sent);
 assert.ok(sent.startsWith(checkpoint+'\n\n## After this checkpoint'));
 assert.match(sent,/<history_message role="user">\necho-input second\n<\/history_message>/);
 assert.doesNotMatch(sent,/unsupported call|claude_bridge_checkpoint/);
 assert.ok(logs.some(x=>x.event==='compaction_from_checkpoint'&&x.source==='idle'&&x.later_items===1));
 assert.equal(runs().length,1);assert.equal(starts(),before);
 // The turn continues in the new window, which the desktop starts with the
 // user's messages and the compaction. Claude starts there, once.
 const nextText=await(await post({...first,input:[user('args-probe first','user1'),user('echo-input second','user2'),{type:'compaction',id:'cmp_1',encrypted_content:out[1].encrypted_content}]})).text();
 await waitUntil(()=>[...b.sessions.values()].every(s=>!s.child));
 const echoed=texts(output(nextText))[0].text;
 // The fixture echoes its prompt as JSON.
 assert.ok(echoed.includes('<context_checkpoint>\\nFORK ')&&echoed.includes(original));assert.match(echoed,/echo-input second/);assert.doesNotMatch(echoed,/unsupported call|claude_bridge_checkpoint/);
 assert.equal(starts(),before+1);
 assert.ok(logs.some(x=>x.event==='history_import'&&x.reason==='new_or_compacted_context'));
 assert.ok(usageOf(nextText).input_tokens<400000);
 assert.equal(runs().length,1);
 assert.equal(logs.some(x=>['error','history_branch_rebuilt','regeneration_rebuilt','interrupted_turn_recovery','compaction_fork','compaction_import'].includes(x.event)),false);
});
// Claude Code deletes a transcript 30 days after its last use by default.
const loseSession=(dir,id)=>fs.appendFileSync(path.join(dir,'fake-missing-sessions'),id+'\n');
const TROUBLE=['error','request_error','interrupted_turn_recovery','history_branch_rebuilt','regeneration_rebuilt','withdrawn_turn_refused'];
test('a chat whose native session is gone is rebuilt in the same request, without an error',async t=>{
 const {b,dir,logs,turn,post}=await setup(t,{idleCompaction:{minTokens:150000}});const first=request('hello');
 const one=await turn(first);const original=claudeIdOf(b);loseSession(dir,original);
 const text=await(await post({...first,input:[...first.input,...one,user('echo-input second','user2')]})).text();
 await waitUntil(()=>[...b.sessions.values()].every(s=>!s.child));
 assert.equal(events(text).some(x=>x.type==='response.failed'),false);
 const said=texts(output(text))[0].text;assert.match(said,/hello/);assert.match(said,/echo-input second/);
 assert.deepEqual(logs.filter(x=>x.event==='claude_start').map(x=>x.resume),[false,true,false]);
 assert.ok(logs.some(x=>x.event==='native_session_missing'));
 assert.equal(logs.some(x=>x.event==='rebuild_compact_first'),false);
 assert.equal(logs.some(x=>TROUBLE.includes(x.event)),false);
 // The next turn resumes the new session.
 assert.notEqual(claudeIdOf(b),original);
 await turn({...first,input:[...first.input,...one,user('echo-input second','user2'),...output(text),user('echo-input third','user3')]});
 assert.equal(logs.findLast(x=>x.event==='claude_start').resume,true);
});
test('a large chat whose native session is gone compacts before the reply, from a replay that writes no cache',async t=>{
 const {b,dir,logs,turn,post}=await setup(t);const first=request('hello');
 const one=await turn(first);loseSession(dir,claudeIdOf(b));
 const second=[...first.input,...one,user('next question','user2')];
 const askText=await(await post({...first,input:second})).text();
 const call=checkpointCallOf(output(askText));assert.equal(usageOf(askText).input_tokens,400001);
 await waitUntil(()=>[...b.sessions.values()].every(s=>!s.child));
 assert.ok(logs.some(x=>x.event==='rebuild_compact_first'&&x.estimate>=10));
 const out=output(await(await post({...first,input:[...second,call,unsupported(call)]},COMPACT)).text());
 const checkpoint=openCheckpoint(out[1].encrypted_content,'fixture-secret');
 assert.match(checkpoint,/hello/);assert.match(checkpoint,/next question/);assert.match(checkpoint,/"caching":"off"/);
 assert.doesNotMatch(checkpoint,/unsupported call|claude_bridge_checkpoint/);
 assert.equal(logs.some(x=>TROUBLE.includes(x.event)||x.event==='compaction_fork'),false);
});
test('a Stop before that compaction asks for it again, and a desktop that does not compact gets the rebuilt turn',async t=>{
 const {b,dir,logs,turn,post}=await setup(t);const first=request('hello');
 const one=await turn(first);loseSession(dir,claudeIdOf(b));
 const second=[...first.input,...one,user('echo-input second','user2')];
 checkpointCallOf(output(await(await post({...first,input:second})).text()));
 await waitUntil(()=>[...b.sessions.values()].every(s=>!s.child));
 const third=[...second,user('echo-input third','user3')];
 const call=checkpointCallOf(output(await(await post({...first,input:third})).text()));
 const said=await turn({...first,input:[...third,call,unsupported(call)]});
 assert.match(texts(said)[0].text,/hello.*echo-input second.*echo-input third/);
 assert.equal(logs.filter(x=>x.event==='rebuild_compact_first').length,2);
 assert.equal([...b.sessions.values()].find(s=>s.record.kind==='turn').record.lost,undefined);
 // Later turns resume without asking.
 await turn({...first,input:[...third,...said,user('echo-input fourth','user4')]});
 assert.equal(logs.filter(x=>x.event==='rebuild_compact_first').length,2);
 assert.equal(logs.some(x=>TROUBLE.includes(x.event)),false);
});
test('a desktop compaction of a chat whose native session is gone reads the transcript instead',async t=>{
 const {b,dir,logs,turn,post}=await setup(t);const first=request('hello');
 const one=await turn(first);loseSession(dir,claudeIdOf(b));
 const text=await(await post({...first,input:[...first.input,...one]},COMPACT)).text();
 assert.equal(events(text).some(x=>x.type==='response.failed'),false);
 const checkpoint=openCheckpoint(output(text)[1].encrypted_content,'fixture-secret');
 assert.match(checkpoint,/^REPLAY /);assert.match(checkpoint,/hello/);
 assert.equal(logs.filter(x=>x.event==='compaction_fork').length,1);assert.ok(logs.some(x=>x.event==='native_session_missing'));
 assert.equal(logs.some(x=>TROUBLE.includes(x.event)),false);
});
test('a desktop that answers the call without compacting gets the turn from the checkpoint, and the desktop compaction that follows gets it',async t=>{
 const {b,logs,turn,post,runs}=await setup(t);const first=request('args-probe first');
 const one=await turn(first);const original=claudeIdOf(b);
 const s=await fire(b);const checkpoint=s.record.idle.checkpoint;
 s.record.idle.at-=60*MINUTE+1;s.save();
 const second=[...first.input,...one,user('echo-input second','user2')];
 const call=checkpointCallOf(output(await(await post({...first,input:second})).text()));
 const answered=[...second,call,unsupported(call)];
 const twoText=await(await post({...first,input:answered})).text();
 await waitUntil(()=>[...b.sessions.values()].every(s=>!s.child));
 const two=output(twoText);
 // A new native session starts from the checkpoint, the reply carries no
 // notice, and Claude sees neither the call nor its answer.
 assert.equal(texts(two).length,1);
 assert.match(texts(two)[0].text,/^ECHO .*<context_checkpoint>\\nFORK .*<\/context_checkpoint>\\nContinue the existing task from this checkpoint\..*echo-input second/);
 assert.doesNotMatch(texts(two)[0].text,/unsupported call|claude_bridge_checkpoint/);
 assert.notEqual(s.record.claudeId,original);
 assert.ok(logs.some(x=>x.event==='claude_start'&&x.resume===false&&x.from_checkpoint===true));
 assert.equal(s.record.idle,undefined);assert.ok(s.record.compactDue);
 assert.ok(logs.some(x=>x.event==='idle_compaction_used'&&x.compact_first_ignored===true));
 // The desktop is told the chat is at its compaction limit, 80% of Opus's 625,000.
 const usage=usageOf(twoText);assert.equal(usage.input_tokens,400001);assert.equal(usage.total_tokens,usage.input_tokens+usage.output_tokens);
 assert.equal(s.record.contextTokens<100,true);
 // Its compaction gets the same checkpoint with what came after it, and Claude does not run.
 const out=output(await(await post({...first,input:[...answered,...two]},COMPACT)).text());
 const sent=openCheckpoint(out[1].encrypted_content,'fixture-secret');
 assert.equal(out[0].content[0].text,sent);
 assert.ok(sent.startsWith(checkpoint+'\n\n## After this checkpoint'));
 assert.match(sent,/<history_message role="user">\necho-input second\n<\/history_message>/);assert.match(sent,/<history_message role="assistant">\nECHO /);
 assert.equal(runs().length,1);
 assert.ok(logs.some(x=>x.event==='compaction_from_checkpoint'&&x.source==='turn'&&x.later_items===2));
 assert.equal(logs.some(x=>['error','history_branch_rebuilt','regeneration_rebuilt','interrupted_turn_recovery','compaction_fork','compaction_import'].includes(x.event)),false);
});
test('a turn from an idle checkpoint that calls a tool is compacted from the checkpoint before its next request',async t=>{
 const {b,logs,turn,post,runs}=await setup(t);const first=request('hello');
 const one=await turn(first);
 const s=await fire(b);s.record.idle.at-=60*MINUTE+1;
 // The fixture's checkpoint quotes the compaction request, which the fixture would answer as one.
 const checkpoint=s.record.idle.checkpoint='Checkpoint: the user said hello.';s.save();
 const asked=[...first.input,...one,user('invoke-tool now','user2')];
 const ask=checkpointCallOf(output(await(await post({...first,input:asked})).text()));
 const second=[...asked,ask,unsupported(ask)];
 const callText=await(await post({...first,input:second})).text();
 const call=output(callText).find(x=>x.type==='custom_tool_call');assert.ok(call);
 assert.equal(usageOf(callText).input_tokens,400001);
 // The desktop runs the call, sees the limit and compacts instead of sending the result.
 const out=output(await(await post({...first,input:[...second,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'host-ran-this'}]},COMPACT)).text());
 const sent=openCheckpoint(out[1].encrypted_content,'fixture-secret');
 assert.ok(sent.startsWith(checkpoint));assert.match(sent,/invoke-tool now/);assert.match(sent,/previous_tool_call/);assert.match(sent,/host-ran-this/);
 assert.doesNotMatch(sent,/unsupported call|claude_bridge_checkpoint/);
 assert.ok(logs.some(x=>x.event==='cancel'&&x.reason==='compacted_mid_turn'));
 assert.ok(logs.some(x=>x.event==='compaction_from_checkpoint'&&x.later_items===3));
 await waitUntil(()=>[...b.sessions.values()].every(s=>!s.child));
 assert.equal(runs().length,1);assert.equal(logs.some(x=>x.event==='error'),false);
});
test('a summary from Claude Code\'s /compact, written before 0.3.35, is still resumed on a cold return',async t=>{
 const {b,logs,turn,post}=await setup(t);const first=request('args-probe first');
 const one=await turn(first);
 const s=[...b.sessions.values()][0];
 const summary='0b9a3b6e-0000-4000-8000-000000000001';
 s.record.idle={claudeId:summary,cacheAt:s.record.cacheAt,at:Date.now()-61*MINUTE,before:381000,after:12000};
 const text=await(await post({...first,input:[...first.input,...one,user('args-probe second','user2')]})).text();
 await waitUntil(()=>[...b.sessions.values()].every(s=>!s.child));
 assert.equal(args(output(text)).resume,summary);assert.equal(s.record.claudeId,summary);assert.equal(s.record.compactDue,undefined);
 assert.equal(s.record.summarized,369000);assert.equal(usageOf(text).input_tokens,s.record.contextTokens-usageOf(text).output_tokens+369000);
 assert.ok(logs.some(x=>x.event==='idle_compaction_used'&&x.summary==='claude_code'));
});
test('a chat whose earlier idle summaries the desktop still counts reports them',async t=>{
 const {b,turn,post}=await setup(t);const first=request('hello');
 const one=await turn(first);
 const s=[...b.sessions.values()][0];s.record.summarized=369000;
 const text=await(await post({...first,input:[...first.input,...one,user('again','user2')]})).text();
 await waitUntil(()=>[...b.sessions.values()].every(s=>!s.child));
 assert.equal(usageOf(text).input_tokens,s.record.contextTokens-usageOf(text).output_tokens+369000);
});
test('while the cache is still warm, the next turn resumes the full conversation and the summary is dropped',async t=>{
 const {b,logs,turn}=await setup(t);const first=request('args-probe first');
 const one=await turn(first);const original=claudeIdOf(b);
 const s=await fire(b);assert.ok(s.record.idle);
 const two=await turn({...first,input:[...first.input,...one,user('args-probe second','user2')]});
 assert.equal(args(two).resume,original);assert.equal(texts(two).length,1);
 assert.ok(logs.some(x=>x.event==='idle_compaction_discarded'&&x.reason==='cache_warm'));assert.equal(s.record.idle,undefined);
});
test('a turn on another model cannot read the warm cache, so it starts from the summary',async t=>{
 const {b,logs,turn}=await setup(t);const first=request('args-probe first');
 const one=await turn(first);const original=claudeIdOf(b);
 const s=await fire(b);assert.ok(s.record.idle);
 const two=await turn({...first,model:'claude-fable',input:[...first.input,...one,user('args-probe second','user2')]});
 assert.equal(args(two).resume,null);assert.equal(args(two).session,s.record.claudeId);assert.notEqual(s.record.claudeId,original);assert.equal(s.record.idle,undefined);
 assert.equal(texts(two).length,1);
 assert.ok(logs.some(x=>x.event==='model_switched'&&x.to==='claude-fable'));
 assert.ok(logs.some(x=>x.event==='idle_compaction_used'&&x.cache_lost==='model'));
 assert.equal(logs.some(x=>x.event==='idle_compaction_discarded'),false);
});
test('a new message during an idle compaction stops it and resumes the full conversation',async t=>{
 const {b,dir,logs,turn,compactions}=await setup(t);const first=request('args-probe first');
 const one=await turn(first);const original=claudeIdOf(b);
 fs.writeFileSync(path.join(dir,'fake-compact-wait'),'5000');
 const [key,candidate]=[...b.idle.candidates][0];const s=b.sessions.get(key);
 await idleCompactions(b,candidate.cacheAt+54*MINUTE+1);
 await waitUntil(()=>compactions().length===1);
 const two=await turn({...first,input:[...first.input,...one,user('args-probe second','user2')]});
 assert.equal(args(two).resume,original);
 assert.ok(logs.some(x=>x.event==='idle_compaction_cancelled'&&x.reason==='new_request'));
 assert.ok(logs.some(x=>x.event==='idle_compaction_failed'&&x.message==='cancelled'));
 assert.equal(s.record.idle,undefined);assert.equal(b.idle.jobs.size,0);
});
test('a failed compaction leaves the session as it was',async t=>{
 const {b,dir,logs,turn}=await setup(t);const first=request('args-probe first');
 const one=await turn(first);const original=claudeIdOf(b);
 fs.writeFileSync(path.join(dir,'fake-compact-fail'),'');
 const s=await fire(b);
 assert.ok(logs.some(x=>x.event==='idle_compaction_failed'&&/fixture compaction failure/.test(x.message)));assert.equal(s.record.idle,undefined);
 const two=await turn({...first,input:[...first.input,...one,user('args-probe second','user2')]});
 assert.equal(args(two).resume,original);
});
test('a compaction that ends after the session changed is not kept',async t=>{
 const {b,dir,logs,turn,compactions}=await setup(t);
 await turn(request('hello'));
 fs.writeFileSync(path.join(dir,'fake-compact-wait'),'300');
 const [key,candidate]=[...b.idle.candidates][0];const s=b.sessions.get(key);
 await idleCompactions(b,candidate.cacheAt+54*MINUTE+1);
 await waitUntil(()=>compactions().length===1);
 // As if another turn had finished meanwhile.
 s.record.cacheAt+=1;
 await Promise.all([...b.idle.jobs]);
 assert.equal(s.record.idle,undefined);assert.ok(logs.some(x=>x.event==='idle_compaction_skipped'&&x.reason==='session_changed'));
});
test('a desktop compaction during an idle compaction stops it and forks the full conversation',async t=>{
 const {b,dir,logs,turn,post,compactions}=await setup(t);const first=request('hello');
 const one=await turn(first);const original=claudeIdOf(b);
 fs.writeFileSync(path.join(dir,'fake-compact-wait'),'5000');
 const [,candidate]=[...b.idle.candidates][0];
 await idleCompactions(b,candidate.cacheAt+54*MINUTE+1);await waitUntil(()=>compactions().length===1);
 const response=await post({...first,input:[...first.input,...one,user('next question','user2')]},{'x-codex-turn-metadata':JSON.stringify({request_kind:'compaction'})});
 const report=JSON.parse(output(await response.text())[0].content[0].text.replace(/^FORK /,''));
 assert.equal(report.resume,original);assert.ok(logs.some(x=>x.event==='idle_compaction_cancelled'&&x.reason==='desktop_compaction'));
});
test('a tool call during an idle compaction is refused without an error',async t=>{
 const {b,dir,logs,turn}=await setup(t);
 await turn(request('hello'));
 fs.writeFileSync(path.join(dir,'fake-compact-tool'),'');
 const s=await fire(b);
 assert.match(fs.readFileSync(path.join(dir,'fake-compact-tool'),'utf8'),/Not run: the host is compacting this conversation/);
 assert.ok(s.record.idle);assert.equal(logs.some(x=>x.event==='error'),false);
});
test('subagent threads, small turns, late timers and threads that moved on are not compacted',async t=>{
 const {b,logs,turn,compactions}=await setup(t);
 await turn(request('hello'),{'x-openai-subagent':'collab_spawn','thread-id':'child'});
 assert.equal(b.idle.candidates.size,0);assert.equal([...b.sessions.values()][0].record.subagent,true);
 assert.ok(logs.some(x=>x.event==='request'&&x.subagent===true));
 await turn(request('hello'),{'thread-id':'late'});
 await fire(b,{thread:'late',after:57*MINUTE});assert.ok(logs.some(x=>x.event==='idle_compaction_skipped'&&x.reason==='lapsed'));
 // The desktop moved the thread to a new context window.
 await turn(request('hello'),{'thread-id':'moved'});
 await turn(request('hello again','u2'),{'thread-id':'moved','x-codex-turn-metadata':JSON.stringify({context_window_id:'second'})});
 await fire(b,{thread:'moved'});
 assert.ok(logs.some(x=>x.event==='idle_compaction_skipped'&&x.reason==='thread_moved_on'));
 assert.equal(compactions().length,0);
 const {b:big,logs:quiet,turn:bigTurn}=await setup(t,{idleCompaction:{}});
 await bigTurn(request('hello'));assert.equal(big.idle.candidates.size,0);
 const {b:off,turn:offTurn}=await setup(t,{idleCompaction:{minTokens:0}});
 await offTurn(request('hello'));assert.equal(off.idle.candidates.size,0);
 await idleCompactions(off,Date.now()+54*MINUTE);assert.equal(quiet.some(x=>x.event.startsWith('idle_')),false);
});
test('turns keep slash commands off, and an empty checkpoint changes nothing',async t=>{
 const {b,dir,logs,turn}=await setup(t);const first=request('args-probe first');
 const one=await turn(first);assert.equal(args(one).slashCommands,false);const original=claudeIdOf(b);
 fs.writeFileSync(path.join(dir,'fake-compact-empty'),'');
 const s=await fire(b);
 assert.ok(logs.some(x=>x.event==='idle_compaction_failed'&&/empty checkpoint/.test(x.message)));assert.equal(s.record.idle,undefined);
 const two=await turn({...first,input:[...first.input,...one,user('args-probe second','user2')]});
 assert.equal(args(two).resume,original);assert.equal(args(two).slashCommands,false);
});
test('idle candidates survive a restart unless the thread moved on',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'claude-bridge-idle-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:30,retryDelay:100}));
 const first=await startBridge({stateDir:dir,token:'fixture-secret',port:0,claude:fixture,idleCompaction:{minTokens:10}});
 const post=(thread,body,headers={})=>fetch(first.url+'/v1/responses',{method:'POST',headers:{Authorization:'Bearer fixture-secret','Content-Type':'application/json','thread-id':thread,...headers},body:JSON.stringify(body)}).then(r=>r.text());
 await post('stays',request('hello'));await post('moved',request('hello'));
 await post('moved',request('hello again','u2'),{'x-codex-turn-metadata':JSON.stringify({context_window_id:'second'})});
 await waitUntil(()=>[...first.sessions.values()].every(s=>!s.child));
 await first.close();
 const {b,logs}=await setup(t,{dir});
 const restored=[...b.idle.candidates.values()];
 assert.deepEqual(restored.map(c=>c.thread).sort(),['moved','stays']);
 await idleCompactions(b,Math.max(...restored.map(c=>c.cacheAt))+54*MINUTE+1);await Promise.all([...b.idle.jobs]);
 assert.equal(logs.filter(x=>x.event==='idle_compacted').length,2);
});
test('a desktop compaction after the cache expired gets the idle checkpoint without a Claude run',async t=>{
 const {b,dir,logs,turn,post,runs}=await setup(t);const first=request('hello');
 const one=await turn(first);
 const s=await fire(b);const checkpoint=s.record.idle.checkpoint;
 // The record on disk is what a compaction reads; both it and the checkpoint are now past the cache lifetime.
 const file=path.join(dir,`${s.id}.json`);const record=JSON.parse(fs.readFileSync(file,'utf8'));
 record.idle.at-=60*MINUTE+1;fs.writeFileSync(file,JSON.stringify(record));
 const stale=new Date(Date.now()-61*MINUTE);fs.utimesSync(file,stale,stale);
 const out=output(await(await post({...first,input:[...first.input,...one,user('next question','user2')]},COMPACT)).text());
 const sent=openCheckpoint(out[1].encrypted_content,'fixture-secret');
 assert.equal(out[0].content[0].text,sent);assert.ok(sent.startsWith(checkpoint+'\n\n## After this checkpoint'));assert.match(sent,/next question/);
 assert.equal(runs().length,1);
 assert.ok(logs.some(x=>x.event==='compaction_from_checkpoint'&&x.source==='idle'&&x.later_items===1));
});
test('while the cache is warm, a desktop compaction forks the full conversation, not the idle checkpoint',async t=>{
 const {b,logs,turn,post}=await setup(t);const first=request('hello');
 const one=await turn(first);const original=claudeIdOf(b);
 const s=await fire(b);assert.ok(s.record.idle);
 const out=output(await(await post({...first,input:[...first.input,...one,user('next question','user2')]},COMPACT)).text());
 assert.equal(JSON.parse(out[0].content[0].text.replace(/^FORK /,'')).resume,original);
 assert.ok(logs.some(x=>x.event==='compaction_fork'&&x.cold===false));assert.equal(logs.some(x=>x.event==='compaction_from_checkpoint'),false);
});
const PREDICT={'x-codex-turn-metadata':JSON.stringify({thread_source:'composer_predictions'})};
test('a guess at the next message runs on the prediction model at low effort from the recent messages, without tools, images or a cache write, and is never compacted while idle',async t=>{
 const {b,post,logs,dir}=await setup(t);
 const filler=n=>user('FILLER-'+n+' '+'f'.repeat(9000),'f'+n);
 const history=[
  {type:'message',role:'developer',content:[{type:'input_text',text:'BASE-PROMPT'}]},
  user('# AGENTS.md instructions for /work\n\n<INSTRUCTIONS>\nAGENTS-RULE\n</INSTRUCTIONS>','u0'),
  user('OLD-QUESTION','u1'),{type:'message',role:'assistant',content:[{type:'output_text',text:'OLD-ANSWER'}]},
  ...[1,2,3,4,5,6].map(filler),
  user('START-OF-LONG '+'y'.repeat(9000)+' END-OF-LONG','u2'),
  {type:'custom_tool_call',call_id:'c1',name:'exec',input:'TOOL-INPUT'},{type:'custom_tool_call_output',call_id:'c1',output:'TOOL-OUTPUT'},
  {type:'message',role:'user',content:[{type:'input_text',text:'look at this'},{type:'input_image',image_url:'data:image/png;base64,YQ=='}]},
  {type:'message',role:'assistant',content:[{type:'output_text',text:'LATEST-ANSWER'}]}];
 const ask=async(text,thread)=>{const out=await(await post({...request(text),input:[...history,user(text,'u9')]},{...PREDICT,'thread-id':thread})).text();await waitUntil(()=>[...b.sessions.values()].every(s=>!s.child));return out;};
 const echoed=await ask('This is an app-generated request for a suggested next user message. echo-input','guess-1');
 const sent=texts(output(echoed))[0].text;
 for(const kept of ['LATEST-ANSWER','look at this','[The message had an image.]','START-OF-LONG','END-OF-LONG','characters left out','FILLER-2','suggested next user message'])assert.ok(sent.includes(kept),kept);
 for(const left of ['BASE-PROMPT','AGENTS-RULE','TOOL-INPUT','TOOL-OUTPUT','OLD-QUESTION','OLD-ANSWER','FILLER-1 '])assert.ok(!sent.includes(left),left);
 assert.ok(sent.length<30000,String(sent.length));
 // The response names the model the desktop asked for.
 assert.equal(events(echoed).findLast(x=>x.type==='response.completed').response.model,MODEL);
 const probe=args(output(await ask('This is an app-generated request for a suggested next user message. args-probe','guess-2')));
 assert.equal(probe.model,'claude-sonnet-5-6');assert.equal(probe.effort,'low');assert.match(probe.prompt,/^You suggest the next message/);
 const requests=logs.filter(x=>x.event==='request');
 assert.equal(requests.length,2);
 for(const x of requests)assert.deepEqual([x.model,x.prediction_for,x.tools,x.source],['claude-sonnet',MODEL,0,'composer_predictions']);
 assert.deepEqual(fs.readFileSync(path.join(dir,'fake-caching'),'utf8').trim().split('\n'),['off','off']);
 assert.ok([...b.sessions.values()].every(s=>s.record.prediction===true));
 assert.equal(b.idle.candidates.size,0);
 // The chat's own turn still runs on its model, writes the cache and can be compacted while idle.
 await(await post(request('hello'),{'thread-id':'chat'})).text();await waitUntil(()=>[...b.sessions.values()].every(s=>!s.child));
 assert.equal(logs.findLast(x=>x.event==='claude_start').model,MODEL);
 assert.equal(fs.readFileSync(path.join(dir,'fake-caching'),'utf8').trim().split('\n').at(-1),'on');
 assert.deepEqual([...b.idle.candidates.values()].map(c=>c.thread),['chat']);
});
test('the home screen\'s suggestions run on the prediction model at low effort, with their tools',async t=>{
 const {b,post,logs}=await setup(t);
 const suggest={'x-codex-turn-metadata':JSON.stringify({thread_source:'ambient_suggestions'}),'thread-id':'suggestions'};
 const out=await(await post({...request('args-probe'),reasoning:{effort:'medium'}},suggest)).text();
 await waitUntil(()=>[...b.sessions.values()].every(s=>!s.child));
 const probe=args(output(out));assert.equal(probe.model,'claude-sonnet-5-6');assert.equal(probe.effort,'low');
 const [x]=logs.filter(x=>x.event==='request');
 assert.deepEqual([x.model,x.suggestions_for,x.source],['claude-sonnet',MODEL,'ambient_suggestions']);assert.ok(x.tools>0);
 assert.equal(events(out).findLast(x=>x.type==='response.completed').response.model,MODEL);
});
test('a turn that ended with an API error is compacted while idle with the stop noted, and a cold resume starts from that checkpoint with what came after',async t=>{
 const {b,post,turn,logs,compactions}=await setup(t);const hello=request('hello');const one=await turn(hello);
 const first={...hello,input:[...hello.input,...one,user('tool-then-api-error','user1b')]};
 const call=output(await(await post(first)).text()).find(x=>x.type==='custom_tool_call');
 const input=[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'build id B-7731'}];
 await(await post({...first,input})).text();
 await waitUntil(()=>[...b.sessions.values()].every(s=>!s.child));
 const stopped=[...b.sessions.values()].find(s=>s.record.thread==='fixture'&&s.record.kind==='turn');
 assert.equal(stopped.record.stop.reason,'api_error');assert.ok(stopped.record.stop.cacheAt);
 assert.equal(stopped.record.cacheAt,stopped.record.stop.cacheAt);assert.equal(stopped.record.contextTokens,15);
 const original=stopped.record.claudeId;
 const s=await fire(b);
 const [run]=compactions();
 assert.deepEqual({fork:run.fork,from:run.from,turnStopped:run.turnStopped},{fork:true,from:original,turnStopped:true});
 assert.equal(s.record.idle.stopped,'api_error');assert.ok(logs.some(x=>x.event==='idle_compacted'&&x.stopped==='api_error'));
 // The cache the compaction read has now expired.
 s.record.idle.at-=60*MINUTE+1;
 const text=await(await post({...first,input:[...input,user('echo-input carry on','user2')]})).text();
 await waitUntil(()=>[...b.sessions.values()].every(s=>!s.child));
 const sent=texts(output(text))[0].text;
 assert.match(sent,/<context_checkpoint>.*FORK .*<\/context_checkpoint>.*<turn_stopped>Your previous attempt at this turn ended with an API error \(status 429\).*echo-input carry on/);
 assert.ok(!sent.includes('B-7731'));
 assert.notEqual(s.record.claudeId,original);assert.ok(s.record.compactDue);assert.equal(s.record.stop,null);
 assert.ok(logs.some(x=>x.event==='claude_start'&&x.from_checkpoint===true));
 assert.ok(logs.some(x=>x.event==='idle_compaction_used'&&x.stopped==='api_error'));
 assert.equal(logs.some(x=>['history_branch_rebuilt','regeneration_rebuilt','interrupted_turn_recovery','idle_compaction_discarded'].includes(x.event)),false);
});
test('while the cache is warm, a turn that ended with an API error resumes its own session and drops the checkpoint',async t=>{
 const {b,post,turn,logs}=await setup(t);const hello=request('hello');const one=await turn(hello);
 const first={...hello,input:[...hello.input,...one,user('tool-then-api-error','user1b')]};
 const call=output(await(await post(first)).text()).find(x=>x.type==='custom_tool_call');
 const input=[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'build id B-7731'}];
 await(await post({...first,input})).text();
 await waitUntil(()=>[...b.sessions.values()].every(s=>!s.child));
 const original=claudeIdOf(b);
 const s=await fire(b);assert.ok(s.record.idle.checkpoint);
 const report=JSON.parse(texts(output(await(await post({...first,input})).text()))[0].text.replace(/^RESUMED /,''));
 assert.equal(report.resume,original);assert.match(report.request,/ended with an API error/);
 assert.ok(logs.some(x=>x.event==='idle_compaction_discarded'&&x.reason==='cache_warm'));
});
test('a plan limit holds idle compactions on the plan until it resets, for every model at the 5-hour limit, and an allowed request lifts it',async t=>{
 const {b,post,turn,logs,compactions}=await setup(t);
 // Fable reaches the 5-hour limit, which holds for every model.
 const hello={...request('hello'),model:'claude-fable'};const one=await turn(hello,{'thread-id':'fable'});
 const fable={...hello,input:[...hello.input,...one,user('tool-then-limit','user1b')]};
 const call=output(await(await post(fable,{'thread-id':'fable'})).text()).find(x=>x.type==='custom_tool_call');
 await(await post({...fable,input:[...fable.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'done'}]},{'thread-id':'fable'})).text();
 await waitUntil(()=>[...b.sessions.values()].every(s=>!s.child));
 assert.ok(b.planBlocks.get('*')>Date.now()+2*3600000);
 await turn(request('hello'),{'thread-id':'opus'});
 await fire(b,{thread:'fable'});await fire(b,{thread:'opus'});
 assert.equal(logs.filter(x=>x.event==='idle_compaction_skipped'&&x.reason==='plan_limit').length,2);
 assert.equal(compactions().length,0);assert.equal(logs.some(x=>x.event==='idle_compaction_failed'),false);
 // A limit that resets while the cache is still warm: the compaction waits, then runs.
 await turn(request('hello'),{'thread-id':'soon'});
 const [key,c]=[...b.idle.candidates].find(([,c])=>c.thread==='soon');
 b.planBlocks.set('*',c.cacheAt+55*MINUTE);
 await idleCompactions(b,c.cacheAt+54*MINUTE+1);
 assert.ok(b.idle.candidates.has(key));assert.equal(compactions().length,0);
 b.planBlocks.delete('*');
 await idleCompactions(b,c.cacheAt+55*MINUTE+1);await Promise.all([...b.idle.jobs]);
 assert.equal(compactions().length,1);
 // A request the plan allows lifts a block.
 b.planBlocks.set('*',Date.now()+3600000);b.planBlocks.set('opus',Date.now()+3600000);
 await turn(request('log-probe'),{'thread-id':'probe'});
 assert.equal(b.planBlocks.has('*'),false);assert.equal(b.planBlocks.has('opus'),false);
});

