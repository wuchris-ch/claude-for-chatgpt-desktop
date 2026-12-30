// What a catalog and settings.json can add to a setup: replaced models, other
// agents behind Claude Code's protocol (runners), credential commands, and the
// history files a checkpoint names. All of it is off by default.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {fileURLToPath} from 'node:url';
import {startBridge,idleCompactions,commandAuth,findRollouts} from '../src/server.mjs';
import {parseModels,loadModels} from '../src/models.mjs';
import {catalogTag,withClaudeModels,prepareForOpenAI} from '../src/gateway.mjs';
import {CompactionStream,uid,isBridgeId,openCheckpoint,sealCheckpoint,planLimitNote,safetyFlagNote,transcriptNote,fitReplay,fitReplayBytes,replayBytes,replayEstimate,userInput} from '../src/protocol.mjs';
const fixture=fileURLToPath(new URL('./fake-claude.mjs',import.meta.url));fs.chmodSync(fixture,0o755);
const TOKEN='fixture-secret',OPUS='claude-opus-5-6',FABLE='claude-fable-5-2',MYTHOS='claude-mythos-5-2',OTHER='other-model',MINUTE=60000;
const entry=(slug,name,more={})=>({slug,claude_model:slug,display_name:name,efforts:['low','high'],default_effort:'high',context_window:625000,...more});
const models=parseModels({default:OPUS,runners:{other:{label:'The Other CLI',command:fixture,replay_bytes:20000}},models:[
 entry(FABLE,'Claude Fable 5.2',{previous_slugs:['claude-fable-5-1']}),entry(MYTHOS,'Claude Mythos 5.2',{api_key:false}),entry(OPUS,'Claude Opus 5.6',{previous_slugs:['claude-opus-5-5']}),
 entry(OTHER,'Other Model',{runner:'other'})]});
const KEYED={mode:'claude_login',token:()=>'oauth-fixture',limitKey:()=>'sk-ant-fixture'};
const user=(text,id)=>({type:'message',id,role:'user',content:[{type:'input_text',text}]});
const request=(text,id='user1',model=OPUS)=>({model,stream:true,tools:[{type:'custom',name:'exec',description:'test'}],instructions:'fixture',reasoning:{effort:'high'},input:[user(text,id)]});
const events=text=>text.split('\n').filter(x=>x.startsWith('data: ')).map(x=>JSON.parse(x.slice(6)));
const output=text=>events(text).findLast(x=>x.type==='response.completed')?.response.output;
const failure=text=>events(text).findLast(x=>x.type==='response.failed')?.response.error?.message;
const said=text=>JSON.stringify(output(text));
const COMPACT={'x-codex-turn-metadata':JSON.stringify({request_kind:'compaction'})};
async function waitUntil(predicate) {
 for(let i=0;i<400&&!predicate();i++)await new Promise(r=>setTimeout(r,10));
 assert.ok(predicate(),'condition not reached');
}
async function setup(t,options={}) {
 const dir=options.dir??fs.mkdtempSync(path.join(os.tmpdir(),'claude-bridge-extras-'));const logs=[];
 const b=await startBridge({stateDir:dir,token:TOKEN,port:0,claude:fixture,models,log:(event,data)=>logs.push({event,...data}),idleCompaction:{minTokens:10},...options});
 t.after(async()=>{await b.close();fs.rmSync(dir,{recursive:true,force:true,maxRetries:30,retryDelay:100});});
 const post=async(body,headers={})=>(await fetch(b.url+'/v1/responses',{method:'POST',headers:{Authorization:'Bearer '+TOKEN,'Content-Type':'application/json','thread-id':'fixture',...headers},body:JSON.stringify(body)})).text();
 const idle=()=>waitUntil(()=>[...b.sessions.values()].every(s=>!s.child));
 const turn=async(body,headers)=>{const text=await post(body,headers);await idle();return text;};
 const lines=name=>fs.existsSync(path.join(dir,name))?fs.readFileSync(path.join(dir,name),'utf8').trim().split('\n').map(l=>JSON.parse(l)):[];
 return {b,dir,logs,post,turn,idle,lines,starts:()=>logs.filter(x=>x.event==='claude_start')};
}
async function fire(b,thread='fixture') {
 const [,candidate]=[...b.idle.candidates].find(([,c])=>c.thread===thread)??[];assert.ok(candidate,'no idle candidate for '+thread);
 await idleCompactions(b,candidate.cacheAt+54*MINUTE+1);await Promise.all([...b.idle.jobs]);
}

test('a catalog names replaced models, runners and models an API key cannot run, and refuses mistakes',()=>{
 assert.equal(models.get('claude-opus-5-5').slug,OPUS);assert.equal(models.get(OPUS).runner,null);
 assert.deepEqual([models.get(OTHER).runner.name,models.get(OTHER).runner.command,models.get(OTHER).runner.replay_bytes],['other',fixture,20000]);
 const one=(more,rest={})=>()=>parseModels({models:[entry('a','A',more)],...rest});
 assert.throws(one({runner:'nope'}),/runner nope is not in the catalog's "runners"/);
 assert.throws(one({api_key:'no'}),/api_key must be true or false/);
 assert.throws(one({previous_slugs:['a']}),/Previous slug a is already in the catalog/);
 assert.throws(one({},{runners:{'../up':{command:'x.mjs'}}}),/lowercase letters/);
 assert.throws(one({},{runners:{'tool-sets':{command:'x.mjs'}}}),/lowercase letters/);
 assert.throws(one({},{runners:{r:{}}}),/needs a "command"/);
 // A command is found beside the models file that names it.
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'claude-bridge-catalog-'));
 fs.writeFileSync(path.join(dir,'models.json'),JSON.stringify({runners:{r:{command:'./r/run.mjs'}},models:[entry('a','A',{runner:'r'})]}));
 assert.equal(loadModels(path.join(dir,'models.json')).get('a').runner.command,path.join(dir,'r','run.mjs'));
 fs.rmSync(dir,{recursive:true,force:true});
});
test('the app gets a hidden entry for each replaced model, and the default catalog has none',()=>{
 const list=withClaudeModels([{slug:'gpt',tool_mode:'code_mode_only',priority:1}],models);
 assert.deepEqual(list.filter(m=>m.visibility==='hide').map(m=>[m.slug,m.display_name]),[['claude-fable-5-1','Claude Fable 5.2'],['claude-opus-5-5','Claude Opus 5.6']]);
 assert.equal(withClaudeModels(list,models).length,list.length);
 assert.notEqual(catalogTag(models),catalogTag({...models,list:models.list.map(m=>({...m,previous_slugs:[]}))}));
 assert.ok(loadModels().list.every(m=>!m.previous_slugs.length&&!m.runner));
});
test('a chat saved on a replaced model runs the replacement, and its responses keep the name it asked for',async t=>{
 const {turn,starts}=await setup(t);
 const text=await turn(request('model-probe','user1','claude-opus-5-5'));
 assert.match(said(text),/claude-opus-5-6/);assert.equal(events(text).at(-1).response.model,'claude-opus-5-5');assert.equal(starts()[0].model,OPUS);
});
test('a session saved on a replaced model is not compacted while idle, and a desktop compaction forks it without caching',async t=>{
 const first=await setup(t);const body=request('hello','user1',FABLE);const one=output(await first.turn(body));
 const session=[...first.b.sessions.values()][0];const dir=fs.mkdtempSync(path.join(os.tmpdir(),'claude-bridge-extras-'));
 fs.cpSync(first.dir,dir,{recursive:true});
 const file=path.join(dir,session.id+'.json');fs.writeFileSync(file,JSON.stringify({...JSON.parse(fs.readFileSync(file,'utf8')),model:'claude-fable-5-1'}));
 const {b,logs,turn}=await setup(t,{dir});await fire(b);
 assert.ok(logs.some(x=>x.event==='idle_compaction_skipped'&&x.reason==='model_replaced'));
 const text=await turn({...body,model:'claude-fable-5-1',input:[...body.input,...one,user('next','user2')]},COMPACT);
 assert.equal(JSON.parse(output(text)[0].content[0].text.replace(/^FORK /,'')).caching,'off');
 assert.ok(logs.some(x=>x.event==='compaction_fork'&&x.cold===true));
});
test('a session record without its model id, on an entry that pins one, is still compacted while idle',async t=>{
 const {b,turn,logs}=await setup(t);await turn(request('hello'));
 const session=[...b.sessions.values()][0];delete session.record.activeModel;await fire(b);
 assert.ok(logs.some(x=>x.event==='idle_compacted'),JSON.stringify(logs.at(-1)));
});

test('a runner gets Claude Code\'s arguments, a folder of its own, the tools and no Claude credential',async t=>{
 const {dir,turn,lines,starts}=await setup(t,{auth:KEYED});
 const first=request('args-probe hello','user1',OTHER);const text=await turn(first);
 assert.match(said(text),/ARGS .*other-model/);
 const [got]=lines('fake-auth');
 assert.deepEqual([got.key,got.oauth,got.runner],[null,null,path.join(dir,'other')]);assert.ok(fs.statSync(got.runner).isDirectory());
 assert.deepEqual(JSON.parse(fs.readFileSync(got.tools,'utf8')).map(x=>x.name),['exec']);
 assert.equal(starts()[0].auth,'other');
 await turn({...first,input:[...first.input,...output(text),user('args-probe again','user2')]});
 assert.equal(starts()[1].resume,true);
});
test('a runner gets a copy of each host call, and an unknown tool name an answer',async t=>{
 const {post,idle,lines,logs}=await setup(t);const first=request('invoke-tool','user1',OTHER);
 const call=output(await post(first))[0];assert.equal(call.type,'custom_tool_call');
 await waitUntil(()=>lines('fake-host-calls').length===1);
 assert.deepEqual(lines('fake-host-calls')[0],{type:'host_call',name:'exec',arguments:{input:call.input}});
 await post({...first,input:[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'42'}]});await idle();
 assert.equal(logs.some(x=>x.event==='error'),false);
});
test('a chat that moves between Claude and a runner starts again from the desktop\'s transcript',async t=>{
 const {turn,logs,starts}=await setup(t);const first=request('hello');const one=output(await turn(first));
 const second=[...first.input,...one,user('second','user2')];const two=output(await turn({...first,model:OTHER,input:second}));
 await turn({...first,input:[...second,...two,user('third','user3')]});
 assert.equal(logs.filter(x=>x.event==='runner_changed').length,2);
 assert.deepEqual(starts().map(x=>[x.model,x.resume]),[[OPUS,false],[OTHER,false],[OPUS,false]]);
 assert.equal(logs.some(x=>x.event==='error'),false);
});
test('a runner\'s chat is not compacted on a fork, and its replay fits the longest message it takes',async t=>{
 const {b,turn,logs}=await setup(t);const first=request('hello','user1',OTHER);const one=output(await turn(first));
 await fire(b);assert.ok(logs.some(x=>x.event==='idle_compaction_skipped'&&x.reason==='runner_unsupported'));
 const work=[];for(let n=1;n<=4;n++)work.push({type:'custom_tool_call',call_id:'c'+n,name:'exec',input:'x'},{type:'custom_tool_call_output',call_id:'c'+n,output:'r'.repeat(30000)});
 const text=await turn({...first,input:[...first.input,...one,...work,user('NEWEST-REQUEST','user2')]},COMPACT);assert.ok(output(text));
 assert.ok(logs.some(x=>x.event==='compaction_import'&&x.reason==='runner_unsupported'));
 const line=logs.findLast(x=>x.event==='history_import');assert.ok(line.bytes<=20000&&line.outputs_left_out>0,JSON.stringify(line));
});
test('what only OpenAI can read in a GPT call takes no room in a replay',()=>{
 const call=(i,more)=>({type:'custom_tool_call',call_id:'c'+i,name:'exec',input:'step '+i,...more});
 const secret=i=>({id:'ctc_'+i,status:'completed',encrypted_content:'gAAAA'+'x'.repeat(500),internal_chat_message_metadata_passthrough:{turn_id:'t'+i}});
 const chat=more=>Array.from({length:200},(_,i)=>[call(i,more(i)),{type:'custom_tool_call_output',call_id:'c'+i,output:'done '+i}]).flat();
 const plain=chat(()=>({})),sealed=chat(secret);
 assert.equal(replayEstimate(sealed),replayEstimate(plain));assert.equal(replayBytes(sealed),replayBytes(plain));
 const fitted=fitReplay(sealed,replayEstimate(plain));assert.equal(fitted.dropped,0);assert.equal(fitted.items,sealed);
 assert.match(JSON.stringify(userInput([call(1,{...secret(1),status:'failed'})],{replay:true})),/failed/);
});
test('a replay fitted in bytes keeps the newest items, with an image as one line',()=>{
 const reply=text=>({type:'message',role:'assistant',content:[{type:'output_text',text}]});
 const small=[user('Start.','u1'),{type:'message',role:'user',content:[{type:'input_image',image_url:'data:image/png;base64,'+'A'.repeat(400000)}]},reply('Done.'),user('Next.','u2')];
 const whole=fitReplayBytes(small,150000);assert.equal(whole.items,small);assert.ok(whole.bytes<1000);
 const items=[user('Start the audit.','u1')];
 for(let n=1;n<=8;n++)items.push({type:'custom_tool_call',call_id:'c'+n,name:'exec',input:'const x = "'.repeat(2000)},{type:'custom_tool_call_output',call_id:'c'+n,output:'r'.repeat(70000)},reply(`Finding ${n}. `.repeat(300)));
 items.push(reply('AUDIT-DONE'),user('ok push to beta','u2'));
 const fitted=fitReplayBytes(items,150000);
 assert.ok(replayBytes(items)>500000);assert.ok(fitted.bytes<=150000);assert.equal(fitted.items.at(-1),items.at(-1));assert.equal(fitted.items.at(-2),items.at(-2));
});

test('credential commands print a token or key on each use, and a failing command counts as none',()=>{
 const logs=[];const node=JSON.stringify(process.execPath);
 const auth=commandAuth({authTokenCommand:node+' -p "6*7"',limitApiKeyCommand:node+' -e "process.exit(3)"'},(event,data)=>logs.push({event,...data}));
 assert.equal(auth.token(),'42');assert.equal(auth.limitKey(),null);assert.deepEqual(logs,[{event:'credential_command_failed',setting:'limitApiKeyCommand',code:3}]);
 assert.deepEqual(commandAuth({}),{token:undefined,limitKey:undefined});assert.equal(commandAuth({authTokenCommand:7}).token,undefined);
});
test('a token from a command reaches Claude Code and no log, and without one the normal login runs',async t=>{
 const {turn,lines,logs}=await setup(t,{auth:KEYED});await turn(request('hello'));
 assert.deepEqual(lines('fake-auth').map(x=>[x.oauth,x.key]),[['oauth-fixture',null]]);
 assert.equal(logs.find(x=>x.event==='claude_start').auth,'auth_token');assert.equal(JSON.stringify(logs).includes('oauth-fixture'),false);
 const none=await setup(t,{auth:{mode:'claude_login',token:()=>null}});await none.turn(request('hello'));
 assert.equal(none.lines('fake-auth')[0].oauth,null);assert.equal(none.starts()[0].auth,'claude_login');
});
test('a plan limit resumes the turn on the API key in the same response, and the model stays there until the limit resets',async t=>{
 const {b,turn,lines,logs,starts}=await setup(t,{auth:KEYED});const first=request('plan-limit hello');
 const text=await turn(first);assert.equal(failure(text),undefined);assert.match(said(text),/ended with an API error \(status 429\)/);
 const next={...first,input:[...first.input,...output(text),user('plan-limit again','user2')]};const again=output(await turn(next));assert.ok(again);
 await turn(request('hello fable','user1',FABLE),{'thread-id':'fable'});
 assert.deepEqual(lines('fake-auth').map(x=>[x.model,x.key?'key':'plan']),[[OPUS,'plan'],[OPUS,'key'],[OPUS,'key'],[FABLE,'plan']]);
 const limit=logs.filter(x=>x.event==='plan_limit');assert.equal(limit.length,1);assert.ok(Math.abs(Date.parse(limit[0].until)-Date.now()-3*3600000)<60000);
 b.planLimits.set(OPUS,Date.now()-1);
 await turn({...next,input:[...next.input,...again,user('back on the plan','user3')]});
 assert.equal(starts().at(-1).auth,'auth_token');
 assert.equal(logs.some(x=>['error','history_import','interrupted_turn_recovery'].includes(x.event)),false);
});
test('a plan limit after a tool result, and one in a compaction, continue on the key',async t=>{
 const {post,idle,turn,lines,logs,dir}=await setup(t,{auth:KEYED});const first=request('tool-then-limit');
 const call=output(await post(first))[0];
 const text=await turn({...first,input:[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'build id B-7731'}]});
 assert.equal(failure(text),undefined);assert.equal(logs.filter(x=>x.event==='tool_call').length,1);
 const other=await setup(t,{auth:KEYED});const body=request('hello');const one=output(await other.turn(body));
 fs.writeFileSync(path.join(other.dir,'fake-plan-limit'),'');
 const summary=await other.turn({...body,input:[...body.input,...one,user('next','user2')]},COMPACT);
 assert.match(openCheckpoint(output(summary).at(-1).encrypted_content,TOKEN),/^FORK /);
 assert.deepEqual(other.lines('fake-auth').map(x=>x.key),[null,null,'sk-ant-fixture']);
});
test('a turn on the API key goes back to the plan with the first tool result after the limit resets',async t=>{
 const {b,post,turn,lines,logs,starts}=await setup(t,{auth:KEYED});b.planLimits.set(OPUS,Date.now()+60*MINUTE);
 const first=request('invoke-tool abort-on-sigint');const call=output(await post(first))[0];
 assert.equal(starts().at(-1).auth,'api_key');b.planLimits.set(OPUS,Date.now()-1);
 const next={...first,input:[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'build id B-7731'},user('and one more thing','user2')]};
 const text=await turn(next);assert.equal(failure(text),undefined);
 // Claude gets the result and the message once, in the same native session, and is told why the call looks rejected.
 const resumed=JSON.parse(output(text).at(-1).content[0].text.replace(/^RESUMED /,''));
 assert.ok(resumed.resume);assert.equal(resumed.request.split('build id B-7731').length,2);assert.equal(resumed.request.split('and one more thing').length,2);
 assert.match(resumed.request,/switch how it is billed.*The user did not reject, stop or interrupt anything/);
 assert.deepEqual(lines('fake-auth').map(x=>x.key?'key':'plan'),['key','plan']);
 assert.equal(logs.filter(x=>x.event==='plan_limit_reset').length,1);assert.equal(logs.filter(x=>x.event==='tool_call').length,1);
 assert.equal(logs.some(x=>['error','history_import','interrupted_turn_recovery','history_branch_rebuilt'].includes(x.event)),false);
 // The next message finds a finished turn on the plan.
 const after=await turn({...next,input:[...next.input,...output(text),user('hello again','user3')]});assert.equal(failure(after),undefined);assert.equal(starts().at(-1).auth,'auth_token');
});
test('a turn stays on the API key while the limit holds, and in API key mode',async t=>{
 const {b,post,turn,logs,starts}=await setup(t,{auth:KEYED});b.planLimits.set(OPUS,Date.now()+60*MINUTE);
 const first=request('invoke-tool');const call=output(await post(first))[0];
 const result={type:'custom_tool_call_output',call_id:call.call_id,output:'ok'};
 assert.match(said(await turn({...first,input:[...first.input,call,result]})),/RESULT/);
 assert.equal(starts().length,1);assert.equal(logs.some(x=>x.event==='plan_limit_reset'),false);
 const keyed=await setup(t,{auth:{mode:'api_key',apiKey:()=>'sk-ant-fixture'}});const again=output(await keyed.post(first))[0];
 assert.match(said(await keyed.turn({...first,input:[...first.input,again,{...result,call_id:again.call_id}]})),/RESULT/);
 assert.equal(keyed.starts().length,1);
});
test('a key without credit at a plan limit says when the plan resets, and the chat goes on there',async t=>{
 const {b,dir,post,turn,logs,starts}=await setup(t,{auth:KEYED});b.planLimits.set(OPUS,Date.now()+60*MINUTE);fs.writeFileSync(path.join(dir,'fake-no-credit'),'');
 const first=request('invoke-tool');const call=output(await post(first))[0];
 const next={...first,input:[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'ok'}]};
 assert.match(failure(await turn(next)),/^Claude Opus 5\.6 is at your plan's limit until \w+day at .*no credit left\. Send a message after that time.*Credit balance is too low/s);
 assert.equal(logs.filter(x=>x.event==='limit_key_no_credit').length,1);b.planLimits.set(OPUS,Date.now()-1);
 assert.match(said(await turn({...next,input:[...next.input,user('continue','user2')]})),/RESUMED/);assert.equal(starts().at(-1).auth,'auth_token');
});
test('requests on the key count toward its budget, across a restart, and requests on the plan do not',async t=>{
 const keyLimits={limitApiKeyMonthlyUsd:80};const {b,dir,turn,lines}=await setup(t,{auth:KEYED,keyLimits});const first=request('log-probe');
 const health=async x=>(await (await fetch(x.url+'/health',{headers:{Authorization:'Bearer '+TOKEN}})).json()).key_budget;
 const one=output(await turn(first));assert.deepEqual([(await health(b)).spent_usd,(await health(b)).limit_usd],[0,80]);
 b.planLimits.set(OPUS,Date.now()+60*MINUTE);await turn({...first,input:[...first.input,...one,user('log-probe again','user2')]});
 // 2 new tokens, 42,337 read, 646 written for an hour and 4 of output, on Opus 5.6.
 const cost=(2*4+42337*0.2+646*8+4*20)/1e6;assert.ok(Math.abs(b.keyBudget.spent()-cost)<1e-9,String(b.keyBudget.spent()));
 // An idle summary on the key is a request on the key too.
 await turn(request('log-probe'),{'thread-id':'idle'});const before=b.keyBudget.spent();
 // Both chats get a summary. By now this one's native session has used twice its one turn and 1,000 more
 // tokens of output, and the other, which had two turns, only the 1,000 more.
 fs.writeFileSync(path.join(dir,'fake-usage'),JSON.stringify({inputTokens:4,outputTokens:1008,cacheReadInputTokens:84674,cacheCreationInputTokens:1292}));
 await fire(b,'idle');assert.ok(Math.abs(b.keyBudget.spent()-before-cost-2*1000*20/1e6)<1e-9,String(b.keyBudget.spent()-before));
 const spent=b.keyBudget.spent();const again=await setup(t,{auth:KEYED,keyLimits,dir:fs.cpSync(dir,dir+'-2',{recursive:true})??dir+'-2'});
 assert.equal(again.b.keyBudget.spent(),spent);assert.equal(lines('fake-auth').filter(x=>x.key).length,4);
 assert.equal(await health((await setup(t,{auth:KEYED})).b),null);
});
test('a spent budget stops at a plan limit with a note, and the chat goes on once the plan is back',async t=>{
 const {b,dir,turn,lines,logs,starts}=await setup(t,{auth:KEYED,keyLimits:{limitApiKeyMonthlyUsd:0.00001}});const limit=path.join(dir,'fake-plan-limit');fs.writeFileSync(limit,'');
 const first=request('hello');const one=await turn(first);assert.equal(failure(one),undefined);assert.equal(b.keyBudget.used(),true);
 const next={...first,input:[...first.input,...output(one),user('second','user2')]};
 assert.match(failure(await turn(next)),/^Claude Opus 5\.6 is at your plan's limit until \w+day at .*, and the bridge has spent the \$0\.00 it may use on the API key until \w+ 1\. Send a message once your plan is back to continue\.\n\nYou've hit your 5-hour limit/s);
 assert.deepEqual(lines('fake-auth').map(x=>x.key?'key':'plan'),['plan','key','plan']);
 const stop=logs.filter(x=>x.event==='limit_key_budget_stop');assert.equal(stop.length,1);assert.equal(stop[0].budget_usd,0.00001);
 // Another chat, and another model, stop at once too.
 assert.match(failure(await turn(request('hello'),{'thread-id':'other'})),/the bridge has spent/);assert.match(failure(await turn(request('hello','user1',FABLE),{'thread-id':'fable'})),/^Claude Fable 5\.2 is at your plan's limit.*the bridge has spent/s);
 assert.equal(lines('fake-auth').filter(x=>x.key).length,1);
 fs.unlinkSync(limit);const after=await turn({...next,input:[...next.input,user('continue','user3')]});assert.equal(failure(after),undefined);assert.equal(starts().at(-1).auth,'auth_token');
});
test('a turn that spends the budget leaves the key at its next step, and keeps its work',async t=>{
 const {b,dir,post,turn,lines,logs}=await setup(t,{auth:KEYED,keyLimits:{limitApiKeyMonthlyUsd:0.00001}});const limit=path.join(dir,'fake-plan-limit');
 b.planLimits.set(OPUS,Date.now()+60*MINUTE);const first=request('invoke-tool abort-on-sigint');const call=output(await post(first))[0];
 assert.equal(lines('fake-auth').at(-1).key,'sk-ant-fixture');fs.writeFileSync(limit,'');
 const next={...first,input:[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'build id B-7731'}]};
 assert.match(failure(await turn(next)),/the bridge has spent/);
 assert.deepEqual(lines('fake-auth').map(x=>x.key?'key':'plan'),['key','plan']);assert.equal(logs.filter(x=>x.event==='limit_key_budget_spent').length,1);
 fs.unlinkSync(limit);const text=await turn({...next,input:[...next.input,user('continue','user2')]});
 assert.equal(failure(text),undefined);assert.match(said(text),/RESUMED/);assert.equal(logs.filter(x=>x.event==='tool_call').length,1);
 assert.equal(logs.some(x=>['history_import','interrupted_turn_recovery','history_branch_rebuilt'].includes(x.event)),false);
 // The plan can already be back when the budget runs out. The turn then goes on there.
 const back=await setup(t,{auth:KEYED,keyLimits:{limitApiKeyMonthlyUsd:0.00001}});back.b.planLimits.set(OPUS,Date.now()+60*MINUTE);const again=output(await back.post(first))[0];
 const done=await back.turn({...first,input:[...first.input,again,{type:'custom_tool_call_output',call_id:again.call_id,output:'build id B-7731'}]});
 assert.equal(failure(done),undefined);assert.match(said(done),/RESUMED.*build id B-7731/);
});
test('a compaction at a spent budget says why, and API key mode has no budget',async t=>{
 const {b,dir,turn}=await setup(t,{auth:KEYED,keyLimits:{limitApiKeyMonthlyUsd:0}});const body=request('hello');const one=output(await turn(body));
 fs.writeFileSync(path.join(dir,'fake-plan-limit'),'');b.planLimits.set(OPUS,Date.now()+60*MINUTE);
 assert.match(failure(await turn({...body,input:[...body.input,...one,user('next','user2')]},COMPACT)),/the bridge may spend nothing on the API key/);
 const keyed=await setup(t,{auth:{mode:'api_key',apiKey:()=>'sk-ant-fixture'},keyLimits:{limitApiKeyMonthlyUsd:0}});const first=request('invoke-tool');const call=output(await keyed.post(first))[0];
 assert.match(said(await keyed.turn({...first,input:[...first.input,call,{type:'custom_tool_call_output',call_id:call.call_id,output:'ok'}]})),/RESULT/);
 assert.equal(keyed.starts().length,1);assert.equal(keyed.b.keyBudget.spent(),0);
});
test('a model the key cannot run stops at a plan limit with a note, and another model resumes the turn',async t=>{
 const {b,turn,lines,logs}=await setup(t,{auth:KEYED});const first=request('credits-limit hello','user1',MYTHOS);
 assert.match(failure(await turn(first)),/^Claude Mythos 5\.2 reached the weekly allowance that Fable and Mythos share, which resets \w+day at .*cannot run Claude Mythos 5\.2, so the turn stopped\. To continue before then, switch this chat to Claude Fable 5\.2 or Claude Opus 5\.6\./);
 assert.equal(b.planLimits.size,0);assert.equal(logs.filter(x=>x.event==='plan_limit_stop').length,1);
 assert.match(said(await turn({...first,model:FABLE})),/ended with an API error \(status 429\)/);
 assert.deepEqual(lines('fake-auth').map(x=>[x.model,x.key]),[[MYTHOS,null],[FABLE,null]]);
});
test('without a key command a plan limit ends the turn, and a limit on the key itself is not retried',async t=>{
 const plan=await setup(t);assert.match(failure(await plan.turn(request('plan-limit hello'))),/hit your 5-hour limit/);
 assert.equal(plan.lines('fake-auth').length,1);
 const keyed=await setup(t,{auth:KEYED});fs.writeFileSync(path.join(keyed.dir,'fake-plan-limit-always'),'');
 assert.match(failure(await keyed.turn(request('plan-limit unknown-reset'))),/hit your 5-hour limit/);
 assert.deepEqual(keyed.lines('fake-auth').map(x=>x.key),[null,'sk-ant-fixture']);
});
test('an idle summary is written and read only on the credential whose cache holds the chat',async t=>{
 const {b,turn,logs,starts}=await setup(t,{auth:KEYED});const first=request('hello');const one=output(await turn(first));
 await fire(b);assert.ok(logs.some(x=>x.event==='idle_compacted'));
 b.planLimits.set(OPUS,Date.now()+60*MINUTE);
 await turn({...first,input:[...first.input,...one,user('second','user2')]});
 assert.equal(starts().at(-1).auth,'api_key');assert.ok(logs.some(x=>x.event==='idle_compaction_used'&&x.cache_lost==='credential'));
 await turn(request('hello'),{'thread-id':'keyed'});b.planLimits.delete(OPUS);
 await fire(b,'keyed');assert.ok(logs.some(x=>x.event==='idle_compaction_skipped'&&x.reason==='credential_changed'));
});
test('the notes name the limit and its reset, and Mythos for a safety flag when the catalog lists it',()=>{
 const now=Date.UTC(2026,10,17,20,0),info={rateLimitType:'seven_day',resetsAt:Date.UTC(2026,10,20,23,0)/1000};
 assert.match(planLimitNote(models.get(MYTHOS),models,info,'x',{now,timeZone:'UTC'}),/^Claude Mythos 5\.2 reached the weekly limit, which resets Friday at 11:00 PM UTC\. /);
 assert.match(planLimitNote(models.get(MYTHOS),models,undefined,'x',{now}),/^Claude Mythos 5\.2 reached a plan limit\. .*To continue, switch this chat to Claude Fable 5\.2 or Claude Opus 5\.6\.\n\nx$/s);
 assert.match(safetyFlagNote(models.get(OPUS),models,'x'),/switch this chat to Claude Mythos 5\.2/);
});

test('a checkpoint ends once with the history files of the window the request came from',async t=>{
 const homes=fs.mkdtempSync(path.join(os.tmpdir(),'claude-bridge-homes-'));t.after(()=>fs.rmSync(homes,{recursive:true,force:true}));
 const file=(home,name)=>{const d=path.join(homes,home,'sessions','2026','12','22');fs.mkdirSync(d,{recursive:true});const f=path.join(d,name);fs.writeFileSync(f,'{}\n');return f;};
 const own=file('window','rollout-2026-12-22T10-00-00-fixture.jsonl'),more=file('window','rollout-2026-12-22T11-00-00-fixture_2.jsonl'),normal=file('normal','rollout-2026-12-22T10-00-00-fixture.jsonl');
 file('window','rollout-2026-12-22T10-00-00-another.jsonl');
 assert.deepEqual(findRollouts(path.join(homes,'window'),'fixture'),[own,more]);assert.deepEqual(findRollouts(path.join(homes,'none'),'fixture'),[]);
 const {post,idle}=await setup(t,{codexHome:path.join(homes,'window'),pickerHome:path.join(homes,'normal')});
 const text=openCheckpoint(output(await post(request('hello'),COMPACT)).at(-1).encrypted_content,TOKEN);await idle();
 assert.ok(text.endsWith(transcriptNote([own,more])));assert.ok(!text.includes(normal));
 const only=await setup(t,{codexHome:null,pickerHome:path.join(homes,'normal')});
 assert.ok(openCheckpoint(output(await only.post(request('hello'),COMPACT)).at(-1).encrypted_content,TOKEN).includes(normal));await only.idle();
 const stream=(summary,files)=>{const res=new EventEmitter();res.writeHead=res.write=res.end=()=>{};const s=new CompactionStream(res,'secret','m',files);s.text(0,summary);s.complete();return s.output[0].content[0].text;};
 assert.equal(stream('# Checkpoint\n\n'+transcriptNote([own]),[own]),'# Checkpoint\n\n'+transcriptNote([own]));assert.equal(stream('# Checkpoint'),'# Checkpoint');
});
test('ids from older bridges are recognized, so a chat that switches to GPT sends none of them',()=>{
 const hex='0123456789abcdef0123456789abcdef',gpt='msg_'+hex+'0123456789abcdef01';
 for(const id of [uid('msg'),'msg_'+hex,'ctc_'+hex])assert.ok(isBridgeId(id),id);
 for(const id of [gpt,'msg_01a287a0-7c2a-7eb2-afdd-3c48b48d5c51','',undefined])assert.ok(!isBridgeId(id),String(id));
 const out=prepareForOpenAI([{type:'compaction',id:'cmp_'+hex,encrypted_content:sealCheckpoint('OLD SUMMARY',TOKEN)},{type:'message',id:'msg_'+hex,role:'assistant',content:[{type:'output_text',text:'claude'}]},{type:'message',id:gpt,role:'assistant',content:[{type:'output_text',text:'gpt'}]}],TOKEN).input;
 assert.match(out[0].content[0].text,/OLD SUMMARY/);assert.equal(out[1].id,undefined);assert.equal(out[2].id,gpt);
});
