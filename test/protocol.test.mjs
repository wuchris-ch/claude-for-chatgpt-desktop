import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {PROMPT_REWRITES, withoutRepeatedSwitch, isAgentsRefresh, AGENTS_REFRESH_NOTE, GOAL_AUDIT_TEXT, calmGoal, configurationText, goalToolNote, isSessionsNote, steerItems, loudLines, searchConnectorRemoved, SEARCH_STAYS_NOTE, searchToolName} from '../src/protocol.mjs';
import {mergeText, historyMarks, historyDifference, thinkingKind, visualizeLine, VisualizeLines, CompletionLines, fitReplay, replayEstimate, REPLAY_BUDGET, normalizeTools, contentBlocks, mcpResult, ResponseStream, userInput, replayImageNote, asPrompt, steeringPrompt, STEERING_NOTE, userTurn, elapsed, timeNote, newNotes, afterStop, afterWithdrawn, API_FAILED, CLAUDE_EXITED, stoppedTurnNote, resumeAfterStop, inputKey, historyStamp, extendsHistory, systemPrompt, isIncoming, sealCheckpoint, openCheckpoint, APPLY_PATCH_GUIDE, EXEC_STRING_NOTE, EXEC_OUTPUT_NOTE, KEEPALIVE_MS} from '../src/protocol.mjs';

test('freeform tools preserve multiline JavaScript without JSON coercion',()=>{
 const [tool]=normalizeTools([{type:'custom',name:'exec',description:'Execute JS'}]);
 const res=new EventEmitter();res.writeHead=()=>{};res.write=x=>(res.chunks??=[]).push(x);res.end=()=>{};
 const s=new ResponseStream(res,'claude-opus');const code='const x = "a\\nb";\ntext(x);';s.tool(tool,'toolu_test',{input:code});s.complete();
 assert.equal(s.output[0].type,'custom_tool_call');assert.equal(s.output[0].input,code);
 assert.ok(res.chunks.join('').includes('response.completed'));assert.ok(res.chunks.join('').includes('"model":"claude-opus"'));
});
test('keepalives are real events that reset the desktop idle timer and stay out of replays',()=>{
 const res=new EventEmitter();res.writeHead=()=>{};res.write=x=>(res.chunks??=[]).push(x);res.end=()=>{};
 const s=new ResponseStream(res);const before=s.frames.length;s.keepalive();
 const frame=res.chunks.at(-1);assert.match(frame,/^event: response\.in_progress\ndata: /);assert.doesNotMatch(frame,/^:/m);
 const data=JSON.parse(frame.split('\n')[1].slice(6));assert.equal(data.type,'response.in_progress');assert.deepEqual(data.response.output,[]);
 assert.equal(s.frames.length,before);assert.equal(KEEPALIVE_MS,10000);
 s.complete();const n=res.chunks.length;s.keepalive();assert.equal(res.chunks.length,n);
});
test('function namespaces preserve the host tool identity',()=>{
 const [t]=normalizeTools([{type:'namespace',name:'computer',tools:[{type:'function',name:'click',parameters:{type:'object',properties:{x:{type:'number'}}}}]}]);
 assert.equal(t.name,'computer_click');assert.equal(t.originalName,'computer.click');assert.equal(t.inputSchema.properties.x.type,'number');
});
test('unsupported hosted tools fail instead of disappearing',()=>{
 assert.throws(()=>normalizeTools([{type:'web_search'}]),/Unsupported provider-native tool/);
});
test('tool images retain their actual bytes and media type',()=>{
 const data=Buffer.from('test-image-bytes').toString('base64');
 const result=mcpResult([{type:'input_text',text:'image below'},{type:'input_image',image_url:'data:image/png;base64,'+data}]);
 assert.deepEqual(result.content,[{type:'text',text:'image below'},{type:'image',mimeType:'image/png',data}]);
});
test('unsupported content and remote images cannot silently lose context',()=>{
 // Audio becomes a visible note, so Claude can say it cannot hear it and the thread keeps working.
 assert.match(contentBlocks([{type:'input_audio',data:'a'.repeat(3000)}])[0].text,/"type":"input_audio".*characters left out/);
 assert.throws(()=>contentBlocks([{type:'input_image',image_url:'https://example.com/a.png'}]),/inline/);
});
test('fresh input preserves user images and excludes developer text',()=>{
 const result=userInput([{type:'message',role:'developer',content:'system rule'},{type:'message',role:'user',content:[{type:'input_text',text:'look'},{type:'input_image',image_url:'data:image/png;base64,YQ=='}]}]);
 assert.equal(result.length,2);assert.equal(result[1].type,'image');
});
test('history import keeps speaker and tool-result boundaries',()=>{
 const result=userInput([{type:'message',role:'assistant',content:[{type:'output_text',text:'prior'}]},{type:'function_call_output',call_id:'call_1',output:'42'}],{replay:true});
 assert.match(result[0].text,/role="assistant"/);assert.match(result[3].text,/call_id="call_1"/);
});
test('compaction checkpoints are not tied to one Claude model',()=>{
 assert.equal(openCheckpoint(sealCheckpoint('carry on','secret'),'secret'),'carry on');
 assert.throws(()=>openCheckpoint('gAAAA-from-another-provider','secret'),/created by another provider/);
});
test('desktop internal message metadata does not create a false history branch',()=>{
 const original={type:'message',id:'bridge_id',role:'assistant',status:'completed',phase:'final_answer',content:[{type:'output_text',text:'remembered',annotations:[]}]};
 const stored={...original,id:'host_id',internal_chat_message_metadata_passthrough:{content_item_kinds:['unknown'],turn_id:'host-turn'}};
 assert.ok(extendsHistory([stored,{type:'message',role:'user',content:'next'}],historyStamp([original])));
 assert.equal(extendsHistory([{...stored,content:'edited'}],historyStamp([original])),false);
});
test('apply_patch documents the patch format the host grammar enforces for GPT',()=>{
 const doc='The `apply_patch` tool can be used to edit files. This is a FREEFORM tool, so do not wrap the patch in JSON.';
 const [patch,shell]=normalizeTools([{type:'custom',name:'apply_patch',description:doc,format:{type:'grammar',syntax:'lark',definition:'start: begin_patch hunk+ end_patch'}},{type:'function',name:'exec_command',description:'Runs a command.'}]);
 assert.equal(patch.description,doc+'\n\n'+APPLY_PATCH_GUIDE);
 assert.match(patch.description,/last line is exactly \*\*\* End Patch/);
 assert.equal(shell.description,'Runs a command.');
 const exec='Run JavaScript.\n### `apply_patch`\n'+doc+'\ndeclare const tools: { apply_patch(input: string): Promise<unknown>; };\n### `exec_command`\nRuns a command.';
 const [code]=normalizeTools([{type:'custom',name:'exec',description:exec}]);
 assert.ok(code.description.startsWith('Run JavaScript.\n### `apply_patch`\n'+doc+'\n\n'+APPLY_PATCH_GUIDE+'\ndeclare const tools'));
 assert.ok(code.description.endsWith('Runs a command.\n\n'+EXEC_STRING_NOTE+'\n\n'+EXEC_OUTPUT_NOTE));
 assert.match(EXEC_OUTPUT_NOTE,/cuts text from the middle/);
 assert.equal(normalizeTools([{type:'custom',name:'exec',description:'Execute JS'}])[0].description,'Execute JS');
});
test('system prompt corrects Codex identity and working directory for either tool mode',()=>{
 const body={instructions:'# Personality\n\nAs Codex, you are curious.',input:[{type:'message',role:'developer',content:'dev rule'}],tools:[{type:'custom',name:'exec',description:'### `apply_patch`\n...\n### `exec_command`\n...'}]};
 const options={name:'Claude Sonnet',webSearch:true};
 const code=systemPrompt(body,options);
 assert.match(code,/^# Personality\n\nYou are curious\.\n\ndev rule\n\n/);
 assert.match(code,/\n\nYou are Claude Sonnet, the main assistant\./);
 // Since October 9, 2026 the base prompt arrives as a developer message with empty instructions.
 const moved=systemPrompt({instructions:'',input:[{type:'message',role:'developer',content:'You are Claude Opus 5.5, running as the main assistant.\n\n# Personality\n\nAs Codex, you are curious.'},{type:'message',role:'developer',content:'dev rule'}]},{name:'Claude Opus 5.5'});
 assert.match(moved,/^You are Claude Opus 5\.5, running as the main assistant\.\n\n# Personality\n\nYou are curious\.\n\ndev rule\n\nYou are Claude Opus 5\.5, the main assistant\./);
 assert.doesNotMatch(moved,/As Codex/);
 // This exec documents neither search tool, so the prompt names none.
 assert.match(code,/look inside exec for a tool in ALL_TOOLS whose name ends in web_run/);assert.doesNotMatch(code,/Web search is available/);
 assert.match(code,/exec_command and apply_patch are not top-level tools here\. Call them only from exec JavaScript as tools\.<name>, for example await tools\.exec_command/);
 assert.doesNotMatch(systemPrompt({...body,tools:[{type:'custom',name:'exec'}]},options),/not top-level tools/);
 // Every tool the exec description documents is nested, including the desktop's
 // app tools and MCP server tools, which Opus also called at the top level.
 const nested=systemPrompt({...body,tools:[{type:'custom',name:'exec',description:'### `exec_command`\nRuns a command.\n\n### `clock__curr_time`\nTime.\n\n### `mcp__codex_app__set_thread_archived`\nArchive or unarchive a thread.\n\n### `mcp__figma__get_design_context`\nDesign context.'}]},options);
 assert.match(nested,/exec_command are not top-level tools here, and neither is any other tool the exec description documents, such as mcp__codex_app__set_thread_archived, mcp__figma__get_design_context and clock__curr_time\. Call them only from exec JavaScript as tools\.<name>/);
 const appOnly=systemPrompt({...body,tools:[{type:'custom',name:'exec',description:'### `mcp__codex_app__read_thread`\nRead a thread.'}]},options);
 assert.match(appOnly,/Tools the exec description documents are not top-level tools here, such as mcp__codex_app__read_thread\. Call them only from exec JavaScript as tools\.<name>, for example await tools\.mcp__codex_app__read_thread/);
 // The timer workaround appears only when the desktop offers its automation tool.
 const timers=systemPrompt({...body,tools:[{type:'custom',name:'exec',description:'### `exec_command`\nRuns a command.\n\n### `mcp__codex_app__automation_update`\nCreate automations.'}]},options);
 assert.match(timers,/Start the prompt of a one-time heartbeat with deleting the automation named in the heartbeat's automation_id\. Within the next seven days, write it as FREQ=WEEKLY with BYDAY and the local BYHOUR and BYMINUTE; for a later date, as a yearly rule with the month, day, hour and minute converted to UTC at the offset in effect on that date\./);
 assert.doesNotMatch(code,/automation_id/);
 assert.match(code,/Ignore it: the working directory is the cwd in <environment_context>/);
 assert.match(code,/refuses any shell command containing rm -f or rm -rf/);
 assert.match(code,/When those may matter, render the pages to images in a new temporary directory/);assert.match(code,/mktemp -d/);assert.match(code,/killed when the shell command returns/);
 const direct=systemPrompt({...body,tools:[{type:'function',name:'exec_command'},{type:'function',name:'web_run'}]},options);
 assert.match(direct,/Web search is the web_run tool/);
 assert.doesNotMatch(direct,/no top-level web_run/);assert.doesNotMatch(direct,/not top-level tools/);
 // Search is opt-in: without it the prompt does not mention it at all.
 const quiet=systemPrompt(body,{name:'Claude Sonnet'});
 assert.doesNotMatch(quiet,/web search|web__run|web_run/i);assert.match(quiet,/The exec tool accepts JavaScript in its input property\. exec_command and apply_patch/);
 assert.doesNotMatch(systemPrompt({...body,tools:[]},{name:'Claude Haiku'}),/  |web_run/);
 assert.match(systemPrompt({...body,__bridge_compaction:true},{name:'Claude Haiku'}),/^You are the context compaction component for Claude Haiku\./);
});
test('a user message starting with a slash is tagged so Claude Code passes it to Opus',()=>{
 const say=text=>userInput([{type:'message',role:'user',content:[{type:'input_text',text}]}]);
 assert.deepEqual(asPrompt(say('/compact the notes')),[{type:'text',text:'<user_message>'},{type:'text',text:'/compact the notes'},{type:'text',text:'</user_message>'}]);
 assert.equal(asPrompt(say('  /review this')).length,3);
 assert.deepEqual(asPrompt(say('false? a/b')),say('false? a/b'));
 assert.deepEqual(asPrompt(userInput([{type:'message',role:'assistant',content:[{type:'output_text',text:'/x'}]}],{replay:true}))[0],{type:'text',text:'<history_message role="assistant">'});
});
test('a mid-turn user message asks for a visible acknowledgment; notes and agent mail do not',()=>{
 const user={type:'message',role:'user',content:[{type:'input_text',text:'btw use the other worker'}]};
 const dev={type:'message',role:'developer',content:[{type:'input_text',text:'<image_resize_notice>resized</image_resize_notice>'}]};
 const mail={type:'agent_message',author:'/root/helper',recipient:'/root',content:[{type:'input_text',text:'done'}]};
 assert.deepEqual(steeringPrompt([user]),[{type:'text',text:'btw use the other worker'},{type:'text',text:STEERING_NOTE}]);
 assert.equal(steeringPrompt([dev,user]).at(-1).text,STEERING_NOTE);
 assert.equal(steeringPrompt([{...user,content:[{type:'input_text',text:'/review'}]}])[0].text,'<user_message>');
 assert.ok(!JSON.stringify(steeringPrompt([dev])).includes(STEERING_NOTE));
 assert.ok(!JSON.stringify(steeringPrompt([mail])).includes(STEERING_NOTE));
});
test('a new turn carries the local time and how long ago Claude last replied',()=>{
 const now=Date.UTC(2026,9,10,4,53,33);
 assert.equal(timeNote(now,now-8*60000,'America/Vancouver').text,'<current_time>It is Friday, October 9, 2026 at 9:53 PM PDT. Your last reply ended 8 minutes ago. Use this to judge how much time has passed. No need to announce it.</current_time>');
 assert.equal(timeNote(now,undefined,'America/Vancouver').text,'<current_time>It is Friday, October 9, 2026 at 9:53 PM PDT. Use this to judge how much time has passed. No need to announce it.</current_time>');
 assert.deepEqual([20000,60000,119*60000,150*60000,47*3600000,49*3600000].map(elapsed),['less than a minute','1 minute','119 minutes','about 3 hours','about 47 hours','about 2 days']);
 const user=(text,id)=>({type:'message',id,role:'user',content:[{type:'input_text',text}]});
 const reply={type:'message',role:'assistant',content:[{type:'output_text',text:'done'}]};
 const note={type:'message',role:'developer',content:[{type:'input_text',text:'<turn_aborted/>'}]};
 assert.equal(userTurn([user('a','u1'),reply,note,user('b','u2')]),true);
 // A turn that continues after tool results, as after a mid-turn compaction, brings no new message.
 assert.equal(userTurn([user('a','u1'),{type:'function_call',call_id:'c1',name:'x',arguments:'{}'},{type:'function_call_output',call_id:'c1',output:'ok'}]),false);
 assert.equal(userTurn([user('a','u1'),reply]),false);
});
test('only developer messages before the conversation form the system prompt; later notes stay in place',()=>{
 const dev=text=>({type:'message',role:'developer',content:[{type:'input_text',text}]});
 const user=(text,id)=>({type:'message',id,role:'user',content:[{type:'input_text',text}]});
 const input=[dev('SETUP'),user('first','u1'),{type:'message',role:'assistant',content:[{type:'output_text',text:'done'}]},dev('<image_resize_notice>resized</image_resize_notice>'),user('second','u2')];
 const prompt=systemPrompt({instructions:'base',input},{name:'Claude Opus'});
 assert.match(prompt,/SETUP/);assert.doesNotMatch(prompt,/image_resize_notice/);assert.match(prompt,/<developer_message> tags/);
 const replay=userInput(input,{replay:true}).map(x=>x.text).join('');
 assert.doesNotMatch(replay,/SETUP/);assert.match(replay,/<history_message role="developer"><image_resize_notice>resized<\/image_resize_notice><\/history_message>.*second/);
 assert.deepEqual(userInput([input[3],input[4]],{prefix:false}).map(x=>x.text),['<developer_message>','<image_resize_notice>resized</image_resize_notice>','</developer_message>','second']);
 // A note is new only after the history already given to Opus.
 assert.deepEqual(newNotes(input,null),[input[3]]);
 assert.deepEqual(newNotes(input,historyStamp(input.slice(0,3))),[input[3]]);
 assert.deepEqual(newNotes(input,historyStamp(input)),[]);
 assert.deepEqual(newNotes([dev('A'),dev('B')],null),[]);
});
test('agent messages become labelled input text',()=>{
 const item={type:'agent_message',id:'amsg_1',author:'/root/task_b',recipient:'/root',content:[{type:'input_text',text:'Message Type: FINAL_ANSWER\nPayload:\n'},{type:'encrypted_content',encrypted_content:'ok'}]};
 assert.deepEqual(userInput([item]),[{type:'text',text:'<agent_message author="/root/task_b" recipient="/root">\nMessage Type: FINAL_ANSWER\nPayload:\nok\n</agent_message>'}]);
 assert.ok(isIncoming(item));assert.ok(!isIncoming({type:'message',role:'assistant',content:'x'}));
});
test('after a Stop only what the stopped session never received is sent, with a note on what happened',()=>{
 const user=(text,id)=>({type:'message',id,role:'user',content:[{type:'input_text',text}]});
 const call={type:'custom_tool_call',call_id:'c1',name:'exec',input:'x'},call2={...call,call_id:'c2'};
 const input=[user('first','u1'),call,call2,{type:'custom_tool_call_output',call_id:'c1',output:'relayed'},{type:'message',role:'assistant',content:[{type:'output_text',text:'partial'}]},
  {type:'custom_tool_call_output',call_id:'c2',output:'ran in host'},{type:'message',role:'developer',content:[{type:'input_text',text:'<turn_aborted/>'}]},user('steered','u2'),user('new','u3')];
 const items=afterStop(input,historyStamp(input.slice(0,3)),[inputKey(input[0]),inputKey(input[7])],['c1']);
 assert.deepEqual(items,[input[5],input[6],input[8]]);
 assert.equal(afterStop(input,historyStamp([user('edited','u1')]),[],[]),null);
 const text=resumeAfterStop(items,{reason:'Desktop cancelled or disconnected.',sent:1}).map(x=>x.text).join('');
 assert.match(text,/^<turn_stopped>Your previous turn was stopped before it finished\. A tool call shown as rejected or interrupted may still have run in the host\. The output the host recorded follows\.<\/turn_stopped><previous_tool_result call_id="c2">ran in host<\/previous_tool_result><developer_message><turn_aborted\/><\/developer_message>new$/);
 assert.match(resumeAfterStop([],{reason:'Bridge shutting down.'})[0].text,/^<turn_stopped>Your previous turn was cut off by a bridge restart\. The user did not reject, stop or interrupt anything\..*Continue the task from where it stopped\./);
 const aborted={type:'message',role:'developer',content:[{type:'input_text',text:'<turn_aborted>The previous turn was interrupted on purpose.</turn_aborted>'}]};
 const steer=resumeAfterStop([user('keep both?','u4')],{reason:'Desktop cancelled or disconnected.',sent:0}).map(x=>x.text).join('');
 assert.match(steer,/^<turn_stopped>The desktop restarted your response to deliver the message below, which the user sent while you were working\. The user did not stop you: .*Carry on with the task, taking the message into account\.<\/turn_stopped>keep both\?<developer_message>The user sent this while you were working\./);
 assert.match(resumeAfterStop([user('keep both?','u4')],{reason:'Desktop cancelled or disconnected.',sent:1})[0].text,/restarted your response.*already reached the host/);
 assert.match(resumeAfterStop([aborted,user('keep both?','u4')],{reason:'Desktop cancelled or disconnected.'})[0].text,/^<turn_stopped>Your previous turn was stopped before it finished\./);
 const restarted=resumeAfterStop([aborted,user('new','u3')],{reason:'Bridge shutting down.',sent:1})[0].text;
 assert.match(restarted,/^<turn_stopped>Your previous turn was stopped before it finished\./);assert.doesNotMatch(restarted,/did not reject|bridge restart/);
 assert.match(stoppedTurnNote([aborted,{type:'custom_tool_call_output',call_id:'c1',output:'ran'}],{reason:'Bridge shutting down.',sent:1})[0].text,/^<turn_stopped>Your turn was stopped before it finished\./);
 assert.match(resumeAfterStop([user('new','u3')],{reason:'tool_cycle_interrupted',sent:1})[0].text,/stopped before it finished\. A tool call shown as rejected had already reached the host.*running it again\.<\/turn_stopped>$/);
});
test('a compaction of a stopped turn says which interrupted tool calls the host ran, and that the user did nothing when the host stopped it',()=>{
 const result={type:'custom_tool_call_output',call_id:'c1',output:'ran'},next={type:'message',id:'u2',role:'user',content:[{type:'input_text',text:'next'}]};
 assert.equal(stoppedTurnNote([result],{reason:'compacted_mid_turn',sent:1})[0].text,'<turn_stopped>The host paused your turn here to compact the conversation. The user did not reject, stop or interrupt anything. Claude Code wrote the "The user doesn\'t want to proceed" tool results, "[Request interrupted by user for tool use]" and any "No response requested." reply because of this, not because of anything the user did. The host ran each tool call whose output follows, so that output is the call\'s normal result. The checkpoint should leave out the pause and these marks, and record the task as still in progress, continuing from here.</turn_stopped>');
 assert.match(stoppedTurnNote([result],{reason:'compacted_mid_turn',sent:2})[0].text,/normal result\. A call shown as rejected with no output here may have run in part or in full, so the checkpoint should say to check its effects/);
 const none=stoppedTurnNote([next],{reason:'compacted_mid_turn',sent:1})[0].text;
 assert.match(none,/did not reject, stop or interrupt anything\..*A call shown as rejected with no output here/);assert.doesNotMatch(none,/host ran each/);
 assert.match(stoppedTurnNote([result],{reason:'Bridge shutting down.',sent:1})[0].text,/^<turn_stopped>Your turn was cut off here by a bridge restart\. The user did not reject/);
 const stopped=stoppedTurnNote([result],{reason:'Desktop cancelled or disconnected.',sent:1})[0].text;
 assert.match(stopped,/^<turn_stopped>Your turn was stopped before it finished\. A tool call/);assert.doesNotMatch(stopped,/did not reject/);
 assert.deepEqual(stoppedTurnNote([next],{reason:'Desktop cancelled or disconnected.'}),[]);
});
test('a turn that ended with an API error resumes with a note that the user did not stop it',()=>{
 const user=(text,id)=>({type:'message',id,role:'user',content:[{type:'input_text',text}]});
 assert.equal(resumeAfterStop([],{reason:API_FAILED,status:529})[0].text,'<turn_stopped>Your previous attempt at this turn ended with an API error (status 529) before it finished. The user did not stop it, and the conversation up to the error is intact. Continue the task from where it stopped.</turn_stopped>');
 // A message the user sent after the error follows the note, which then does not ask to continue.
 const next=resumeAfterStop([user('try again please','u2')],{reason:API_FAILED}).map(x=>x.text).join('');
 assert.match(next,/^<turn_stopped>Your previous attempt at this turn ended with an API error before it finished\..*intact\.<\/turn_stopped>try again please$/);
 assert.match(stoppedTurnNote([{type:'custom_tool_call_output',call_id:'c1',output:'ran'}],{reason:API_FAILED,status:429})[0].text,/^<turn_stopped>Your turn here ended with an API error \(status 429\) before it finished\. The user did not stop it.*The host ran each tool call whose output follows\. The checkpoint should record the task as still in progress/);
});
test('a turn cut off when Claude Code exited while the host ran a tool says the error and rejection came from the exit',()=>{
 const output={type:'function_call_output',call_id:'c1',output:'build passed'};
 const text=resumeAfterStop([output],{reason:CLAUDE_EXITED,sent:1}).map(x=>x.text).join('');
 assert.match(text,/^<turn_stopped>Your previous turn was cut off\. Claude Code stopped waiting for a host tool call, for example because a bridge restart stopped it\. The user did not reject, stop or interrupt anything\..*"MCP server is not connected", also came from this, not from the host\. A tool call shown as rejected or interrupted may still have run in the host\. The output the host recorded follows\. Continue the task from where it stopped\.<\/turn_stopped><previous_tool_result call_id="c1">build passed<\/previous_tool_result>$/);
 assert.match(stoppedTurnNote([output],{reason:CLAUDE_EXITED,sent:1})[0].text,/^<turn_stopped>Your turn was cut off here\. Claude Code stopped waiting.*not from the host\. The host ran each tool call whose output follows/);
 // The user had stopped the turn in the desktop.
 const aborted={type:'message',role:'developer',content:[{type:'input_text',text:'<turn_aborted>The previous turn was interrupted on purpose.</turn_aborted>'}]};
 assert.match(resumeAfterStop([aborted,output],{reason:CLAUDE_EXITED,sent:1})[0].text,/^<turn_stopped>Your previous turn was stopped before it finished\./);
});
test('a withdrawn message is recognised only when the earlier history is unchanged and a new message follows',()=>{
 const user=(text,id)=>({type:'message',id,role:'user',content:[{type:'input_text',text}]});
 const reply={type:'message',role:'assistant',content:[{type:'output_text',text:'done'}]};
 const note={type:'message',role:'developer',content:[{type:'input_text',text:'<turn_aborted/>'}]};
 const before=[user('first','u1'),reply];const stamp=historyStamp(before);
 assert.deepEqual(afterWithdrawn([...before,note,user('edited','u3')],stamp,[inputKey(before[0])]),[note,user('edited','u3')]);
 // The earlier history changed, nothing new arrived, or the request carries tool output or a reply.
 assert.equal(afterWithdrawn([user('first, edited','u1'),reply,user('edited','u3')],stamp,[]),null);
 assert.equal(afterWithdrawn([...before,note],stamp,[inputKey(before[0])]),null);
 assert.equal(afterWithdrawn([...before,{type:'function_call_output',call_id:'c1',output:'x'},user('edited','u3')],stamp,[]),null);
 assert.equal(afterWithdrawn([...before,user('edited','u3')],null,[]),null);
});
test('an imported history explains the image copies Claude Code lists after it, and leaves plain attachments alone',()=>{
 const image={type:'input_image',image_url:'data:image/png;base64,YQ=='};
 const user=(content,id)=>({type:'message',id,role:'user',content});
 const call={type:'custom_tool_call',call_id:'c1',name:'exec',input:'screenshot'};
 const shot={type:'custom_tool_call_output',call_id:'c1',output:[{type:'input_text',text:'checkout page'},image]};
 const answer={type:'message',role:'assistant',content:[{type:'output_text',text:'checked'}]};
 const dev={type:'message',role:'developer',content:[{type:'input_text',text:'<codex_apps_client_time_context/>'}]};
 // A side chat: the main chat's screenshot is history, the question has no image.
 const side=[user([{type:'input_text',text:'check checkout'}],'u1'),call,shot,answer,dev,user([{type:'input_text',text:'any other runs?'}],'u2')];
 const [note]=replayImageNote(side);
 assert.match(note.text,/^<developer_message>.*\[Image: source: …\].*come from earlier in the conversation.*not an additional attachment.*<\/developer_message>$/);
 // An image pasted with the question is named as its attachment.
 const pasted=replayImageNote([...side.slice(0,-1),user([{type:'input_text',text:'and this?'},image,image],'u2')])[0].text;
 assert.match(pasted,/The 2 images in the last user message were attached to it\. The rest come from earlier/);
 assert.match(replayImageNote([...side.slice(0,-1),user([image],'u2')])[0].text,/The image in the last user message was attached to it\./);
 // Nothing to explain without earlier images.
 assert.deepEqual(replayImageNote([user([{type:'input_text',text:'q'}],'u1'),answer,user([{type:'input_text',text:'look'},image],'u2')]),[]);
 assert.deepEqual(replayImageNote([user([{type:'input_text',text:'q'}],'u1'),answer,user([{type:'input_text',text:'next'}],'u2')]),[]);
 // A transcript that ends on a screenshot result counts it as earlier context.
 assert.match(replayImageNote([user([{type:'input_text',text:'q'}],'u1'),call,shot])[0].text,/come from earlier/);
});

test('after a compaction between turns, only the message after the checkpoint is the new request',()=>{
 const image={type:'input_image',image_url:'data:image/png;base64,YQ=='};
 const user=(content,id)=>({type:'message',id,role:'user',content});
 const checkpoint=user([{type:'input_text',text:'<context_checkpoint>\nsummary\n</context_checkpoint>'}],'c');
 const kept=[user([{type:'input_text',text:'old'},image],'k1'),user([{type:'input_text',text:'older'},image,image],'k2')];
 const [plain]=replayImageNote([...kept,checkpoint,user([{type:'input_text',text:'sample reports'}],'u')]);
 assert.match(plain.text,/kept from earlier turns when the conversation was compacted.*The images come from earlier in the conversation\./);
 const [pasted]=replayImageNote([...kept,checkpoint,user([{type:'input_text',text:'this one'},image],'u')]);
 assert.match(pasted.text,/The image in the last user message was attached to it\. The rest come from earlier/);
 // A desktop compaction item counts as the checkpoint too.
 assert.match(replayImageNote([...kept,{type:'compaction',encrypted_content:'x'},user([{type:'input_text',text:'next'}],'u')])[0].text,/kept from earlier turns when the conversation was compacted.*The images come from earlier/);
 // Without a checkpoint, a run of user messages is still the new request.
 assert.deepEqual(replayImageNote([...kept,user([{type:'input_text',text:'next'}],'u')]),[]);
});
test('a bare visualization reference to an existing HTML file gets the desktop markers back',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bridge viz '));t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:30,retryDelay:100}));
 const file=path.join(dir,'worker-client-runtime.html');fs.writeFileSync(file,'<div id="x">hi</div>');
 const ref=`visualize{"path":${JSON.stringify(file)}}`,wrapped=`\ue200visualize\ue202{"path":${JSON.stringify(file)}}\ue201`;
 assert.equal(visualizeLine(ref),wrapped);
 assert.equal(visualizeLine(`visualize{"path":${JSON.stringify(file)},"mode":"wide"}`),`\ue200visualize\ue202{"path":${JSON.stringify(file)},"mode":"wide"}\ue201`);
 for(const line of [`visualize{"path":${JSON.stringify(path.join(dir,'missing.html'))}}`,'visualize{"path":"relative.html"}',`visualize{"path":${JSON.stringify(file)}`,`see ${ref}`,wrapped])
  assert.equal(visualizeLine(line),line);
 if(process.platform==='win32'){const plain=`visualize{"path":"${file}"}`;assert.equal(visualizeLine(plain),wrapped);}
 const res=new EventEmitter();res.writeHead=()=>{};res.write=x=>(res.chunks??=[]).push(x);res.end=()=>{};
 const s=new ResponseStream(res);const i=s.startText();
 const text=`Here is the layout.\n\n${ref}\n\nSwitch tabs.\n\n\`\`\`text\n${ref}\n\`\`\`\nvisualize is a skill.\n${ref}`;
 // Claude's text arrives in small pieces that split the reference anywhere.
 for(let n=0;n<text.length;n+=7)s.text(i,text.slice(n,n+7));
 s.finishText(i,true);s.complete();
 // A reference fenced the way the skill shows it is still the reference.
 const expected=`Here is the layout.\n\n${wrapped}\n\nSwitch tabs.\n\n${wrapped}\nvisualize is a skill.\n${wrapped}`;
 assert.equal(s.output[0].content[0].text,expected);
 const events=res.chunks.join('').split('\n').filter(x=>x.startsWith('data: ')).map(x=>JSON.parse(x.slice(6)));
 assert.equal(events.filter(e=>e.type==='response.output_text.delta').map(e=>e.delta).join(''),expected);
 assert.equal(events.find(e=>e.type==='response.output_text.done').text,expected);
 // Text that cannot start a reference is not held back.
 const lines=new VisualizeLines();assert.equal(lines.push('Working on '),'Working on ');assert.equal(lines.push('it.\nvis'),'it.\n');assert.equal(lines.push('it the page'),'visit the page');
});


test('GPT web searches and other hosted items in a thread reach Claude as text, without breaking it',()=>{
 const items=[{type:'web_search_call',id:'ws_1',action:{type:'search',query:'weather'},status:'completed'},
  {type:'image_generation_call',id:'ig_1',status:'completed',result:'A'.repeat(50000),revised_prompt:'a cat'},
  {type:'tool_search_call',id:'ts_1'},{type:'tool_search_output',tools:[]},
  {type:'message',role:'assistant',content:[{type:'output_text',text:'Sunny.'}]}];
 const text=userInput(items,{replay:true,prefix:false}).map(x=>x.text).join('\n');
 assert.match(text,/"web_search_call".*"query":"weather"/);
 assert.match(text,/"result":"\[50000 characters left out\]".*"revised_prompt":"a cat"/);
 assert.doesNotMatch(text,/tool_search/);assert.match(text,/Sunny\./);
 assert.throws(()=>userInput([{type:'compaction',encrypted_content:'x'}],{replay:true,prefix:false}),/compaction/);
});
test('a visualization line inside any code block stays as written',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fence-'));const file=path.join(dir,'v.html');fs.writeFileSync(file,'<div>hi</div>');
 const ref=`visualize${JSON.stringify({path:file})}`;
 const drawn=text=>{const v=new VisualizeLines();return (v.push(text)+v.end()).includes('\ue200');};
 try {
  assert.equal(drawn('~~~\n```\n'+ref+'\n~~~\n'),false);
  assert.equal(drawn('````\n```\n'+ref+'\n````\n'),false);
  assert.equal(drawn('```js\nx\n```\n'+ref+'\n'),true);
  assert.equal(drawn('```x``` is inline code\n'+ref+'\n'),true);
  assert.equal(drawn('- item\n    ```\n    y\n    ```\n'+ref+'\n'),true);
 } finally {fs.rmSync(dir,{recursive:true,force:true,maxRetries:30,retryDelay:100});}
});
test('a reference copied inside the skill\'s text fence is drawn, and real code stays code',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bridge viz '));t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:30,retryDelay:100}));
 const file=path.join(dir,'bar-chart.html');fs.writeFileSync(file,'<div>x</div>');
 const ref=`visualize{"path":${JSON.stringify(file)}}`,wrapped=`visualize{"path":${JSON.stringify(file)}}`;
 const missing=`visualize{"path":${JSON.stringify(path.join(dir,'missing.html'))}}`;
 const run=(text,n)=>{const v=new VisualizeLines();let out='';for(let i=0;i<text.length;i+=n)out+=v.push(text.slice(i,i+n));return out+v.end();};
 const cases=[
  // As Sonnet wrote it on October 14, 2026: two visuals, each in a ```text fence.
  ['Bar chart:\n\n```text\n'+ref+'\n```\n\nPie chart:\n\n```text\n'+ref+'\n```\n','Bar chart:\n\n'+wrapped+'\n\nPie chart:\n\n'+wrapped+'\n'],
  ['```\n'+ref+'\n```','\n'.slice(1)+wrapped],
  ['~~~text\n'+ref+'\n~~~\nafter',wrapped+'\nafter'],
  ['  ```text\n'+ref+'\n  ```\r\nafter',wrapped+'\nafter'],
  // Real code, other content, a missing file or an unclosed fence stay as written.
  ['```js\n'+ref+'\n```\n','```js\n'+ref+'\n```\n'],
  ['```text\n'+ref+'\n'+ref+'\n```\n','```text\n'+ref+'\n'+ref+'\n```\n'],
  ['```text\nnote\n'+ref+'\n```\n','```text\nnote\n'+ref+'\n```\n'],
  ['```text\n'+missing+'\n```\n','```text\n'+missing+'\n```\n'],
  ['```text\n'+ref+'\n','```text\n'+ref+'\n'],
  ['```text\n'+ref,'```text\n'+ref],
  ['```text\n```\n'+ref,'```text\n```\n'+wrapped],
  ['```\ncode\n```\n'+ref+'\n','```\ncode\n```\n'+wrapped+'\n'],
  ['``inline`` and `x`\n'+ref,'``inline`` and `x`\n'+wrapped],
 ];
 for(const [text,want] of cases)for(const n of [1,3,text.length])assert.equal(run(text,n).replace(/\r/g,''),want.replace(/\r/g,''),JSON.stringify({text,n}));
 // Ordinary text still streams as it arrives.
 const v=new VisualizeLines();assert.equal(v.push('Plain text '),'Plain text ');assert.equal(v.push('`code` more'),'`code` more');
});
test('a GPT refusal and unknown content parts in history reach Claude as text',()=>{
 const blocks=contentBlocks([{type:'output_text',text:'ok'},{type:'refusal',refusal:'I can not help with that.'},{type:'input_file',filename:'a.pdf',file_data:'x'.repeat(5000)}]);
 assert.deepEqual(blocks.map(b=>b.type),['text','text','text']);
 assert.equal(blocks[1].text,'[Refused: I can not help with that.]');
 assert.match(blocks[2].text,/"filename":"a\.pdf".*\[5000 characters left out\]/);
});
test('an image from the user\'s ChatGPT files becomes a note instead of breaking the thread',()=>{
 const file={type:'input_image',image_url:'',file_id:'file_00000000abc'};
 const [text,note]=contentBlocks([{type:'input_text',text:'What is this?'},file]);
 assert.deepEqual(text,{type:'text',text:'What is this?'});
 assert.equal(note.type,'text');assert.match(note.text,/ChatGPT files \(file_00000000abc\).*ask the user to attach the image itself/);
 // Every later request carries it as history.
 assert.doesNotThrow(()=>historyStamp([{type:'message',role:'user',content:[{type:'input_text',text:'What is this?'},file]},{type:'message',role:'assistant',content:[{type:'output_text',text:'I cannot see it.'}]}]));
});
test('images in another model\'s turns are named as copies of what is shown',()=>{
 const image={type:'input_image',image_url:'data:image/png;base64,iVBORw0KGgo='};
 const other=[{type:'message',role:'user',content:[{type:'input_text',text:'look'},image]},{type:'message',role:'assistant',content:[{type:'output_text',text:'A cat.'}]},{type:'message',role:'user',content:[{type:'input_text',text:'Did it come with this message?'}]}];
 const [note]=replayImageNote(other,{otherModel:true});
 assert.match(note.text,/^<developer_message>The other model's turns above come from the desktop transcript\. /);
 assert.match(note.text,/The images come from earlier in the conversation\..*not an additional attachment/);
 assert.match(replayImageNote(other)[0].text,/^<developer_message>The conversation above was imported from the desktop transcript\. /);
});

test('a Stop during a mid-turn compaction is the user\'s, and a pause alone is the host\'s',()=>{
 const aborted={type:'message',role:'developer',content:[{type:'input_text',text:'<turn_aborted>The user interrupted the previous turn.</turn_aborted>'}]};
 const said=items=>resumeAfterStop(items,{reason:'compacted_mid_turn'})[0].text;
 assert.match(said([aborted]),/stopped before it finished/);
 assert.doesNotMatch(said([aborted]),/did not reject, stop or interrupt|bridge restart/);
 assert.match(said([]),/paused for a compaction that did not finish.*did not reject, stop or interrupt/);
 assert.doesNotMatch(said([]),/bridge restart/);
});
test('the kind of a thinking block is read from its signature, as Claude Code reads it',()=>{
 const field=(n,bytes)=>Buffer.concat([Buffer.from([n<<3|2,bytes.length]),bytes]);
 const sign=(...parts)=>Buffer.concat(parts).toString('base64');
 const inner=kind=>field(1,field(8,Buffer.from(kind)));
 assert.equal(thinkingKind(sign(Buffer.from([0x08,0x96,0x01]),field(2,Buffer.concat([Buffer.from([0x1d,1,2,3,4]),inner('narration')])))),'narration');
 assert.equal(thinkingKind(sign(field(2,inner('summary')))),'summary');
 // The last of a repeated field counts.
 assert.equal(thinkingKind(sign(field(2,inner('summary')),field(2,inner('narration')))),'narration');
 // A 64-bit field and a multi-byte length are skipped.
 const long=Buffer.concat([Buffer.from([0x09,1,2,3,4,5,6,7,8]),Buffer.from([0x22,0x81,0x01]),Buffer.alloc(129,7),inner('narration')]);
 assert.equal(thinkingKind(sign(field(2,long.subarray(0,0)),Buffer.from([0x12,long.length&0x7f|0x80,long.length>>7]),long)),'narration');
 for(const bad of [undefined,'',42,'not base64 at all',sign(Buffer.from([0x12,0x7f,1])),sign(field(3,inner('narration'))),sign(Buffer.from([0x0f]))])assert.equal(thinkingKind(bad),undefined);
});
test('neighboring text blocks become one block and images keep their place',()=>{
 const image={type:'image',source:{type:'base64',media_type:'image/png',data:'Zm9v'}};
 const input=[{type:'text',text:'<developer_message>'},{type:'text',text:'a rule'},{type:'text',text:'</developer_message>'},{type:'text',text:'look at this'},image,{type:'text',text:'and this'},image,image,{type:'text',text:''},{type:'text',text:'the end'}];
 const copy=structuredClone(input);
 assert.deepEqual(mergeText(input),[{type:'text',text:'<developer_message>\na rule\n</developer_message>\nlook at this'},image,{type:'text',text:'and this'},image,image,{type:'text',text:'the end'}]);
 assert.deepEqual(input,copy);
 // A block with a field of its own is left as it is.
 const marked={type:'text',text:'kept apart',cache_control:{type:'ephemeral'}};
 assert.deepEqual(mergeText([{type:'text',text:'a'},marked,{type:'text',text:'b'}]),[{type:'text',text:'a'},marked,{type:'text',text:'b'}]);
 assert.deepEqual(mergeText([]),[]);
 // Twelve developer notes and a user message: 37 blocks before, one after.
 const many=userInput([...Array.from({length:12},(_,i)=>({type:'message',role:'developer',content:`note ${i}`})),{type:'message',role:'user',content:[{type:'input_text',text:'hi'}]}],{prefix:false});
 assert.equal(many.length,37);assert.equal(mergeText(many).length,1);
});
test('history marks find the first run of items that differs, and say when only the uncovered tail can differ',()=>{
 const user=(text,i)=>({type:'message',id:`u${i}`,role:'user',content:[{type:'input_text',text}]});
 const call=i=>({type:'function_call',call_id:`c${i}`,name:'exec',arguments:'{}'});
 const history=Array.from({length:20},(_,i)=>i%2?call(i):user(`message ${i}`,i));
 const stamp=historyStamp(history),marks=historyMarks(history);
 assert.equal(marks.length,2);assert.ok(marks.every(m=>/^[0-9a-f]{10}$/.test(m)));
 // Developer messages and reasoning are not history, as for the stamp.
 assert.deepEqual(historyMarks([{type:'message',role:'developer',content:'note'},...history,{type:'reasoning'}]),marks);
 const edit=at=>history.map((x,i)=>i===at?user('edited',i):x);
 assert.deepEqual(historyDifference(edit(3),stamp,marks),{items:20,was:20,at:0,exact:true,kinds:['message:user','function_call','message:user','message:user','message:user','function_call','message:user','function_call']});
 assert.equal(historyDifference(edit(12),stamp,marks).at,8);
 // Items 16 to 19 are in no full run, so the place is a lower bound.
 assert.deepEqual(historyDifference(edit(18),stamp,marks),{items:20,was:20,at:16,exact:false,kinds:['message:user','function_call','message:user','function_call']});
 // A shorter history, and a session saved before the marks existed.
 assert.deepEqual(historyDifference(history.slice(0,10),stamp,marks),{items:10,was:20,at:8,exact:false,kinds:['message:user','function_call']});
 assert.deepEqual(historyDifference(edit(3),stamp,undefined),{items:20,was:20});
});

test('a line that is the browser completion directive becomes a commentary message of its own',()=>{
 const D='::browser-complete{title="Posted two replies to Mark"}';
 // What the desktop got for a text block, with the text arriving in pieces of every size.
 const run=(text,final,size)=>{
  const res=new EventEmitter();res.writeHead=()=>{};res.write=x=>(res.chunks??=[]).push(x);res.end=()=>{};
  const s=new ResponseStream(res);const i=s.startText();
  for(let n=0;n<text.length;n+=size)s.text(i,text.slice(n,n+size));
  s.finishText(i,final);s.complete();
  const events=res.chunks.join('').split('\n').filter(x=>x.startsWith('data: ')).map(x=>JSON.parse(x.slice(6)));
  for(const [index,item] of s.output.entries()) {
   assert.equal(item.status,'completed');
   assert.equal(events.filter(e=>e.type==='response.output_text.delta'&&e.output_index===index).map(e=>e.delta).join(''),item.content[0].text);
   assert.equal(events.filter(e=>e.type==='response.output_item.done'&&e.output_index===index).length,1);
  }
  return s.output.map(x=>[x.phase,x.content[0].text]);
 };
 const cases=[
  // The first line of the answer: November 22, 2026.
  [`${D}\n\nI posted both replies.\n\n- One`,true,[['commentary',D],['final_answer','I posted both replies.\n\n- One']]],
  // Alone before a tool call, which the desktop already read.
  [D,false,[['commentary',D]]],
  [`${D}\n`,false,[['commentary',D]]],
  // After a progress line, and with the answer after it.
  [`Both comments are saved.\n\n${D}`,false,[['commentary','Both comments are saved.\n\n'],['commentary',D]]],
  [`Both comments are saved.\n\n${D}\n\nDone.`,true,[['commentary','Both comments are saved.\n\n'],['commentary',D],['final_answer','Done.']]],
  [`\n\n  ${D}  \nDone.`,true,[['commentary',D],['final_answer','Done.']]],
  // The directive alone ends the turn with no answer text.
  [D,true,[['commentary',D]]],
  // The answer right after the closing brace, on the same line: November 28, 2026.
  [`${D}Both replies are posted.\nThe thread is open.`,true,[['commentary',D],['final_answer','Both replies are posted.\nThe thread is open.']]],
  [`${D}  Both replies are posted.`,true,[['commentary',D],['final_answer','Both replies are posted.']]],
  ['::browser-complete{title="Fixed a}b"}Done.',true,[['commentary','::browser-complete{title="Fixed a}b"}'],['final_answer','Done.']]],
  [`Saved.\n${D}Done.`,true,[['commentary','Saved.\n'],['commentary',D],['final_answer','Done.']]],
  // Not the whole line, in a code block, or not the directive: the text stays as written.
  [`See ${D} here.`,true,[['final_answer',`See ${D} here.`]]],
  [`The line is:\n\n\`\`\`\n${D}\n\`\`\`\nDone.`,true,[['final_answer',`The line is:\n\n\`\`\`\n${D}\n\`\`\`\nDone.`]]],
  ['::browser-complete\n::browser-completed{title="x"}\n::other{a="b"}\n: a\n::',true,[['final_answer','::browser-complete\n::browser-completed{title="x"}\n::other{a="b"}\n: a\n::']]],
  ['\n\n  Indented.\n\nNext.  \n',true,[['final_answer','\n\n  Indented.\n\nNext.  \n']]],
  ['  \n',false,[['commentary','  \n']]],
  ['',true,[['final_answer','']]],
 ];
 for(const [text,final,expected] of cases)for(const size of [1,2,3,7,19,1000])assert.deepEqual(run(text,final,size),expected,JSON.stringify([text,size]));
 // Text that cannot start the directive is not held back.
 const lines=new CompletionLines();
 assert.deepEqual(lines.push('Working on '),['Working on ']);assert.deepEqual(lines.push('it.\n::brow'),['it.\n']);assert.deepEqual(lines.push('se the page'),['::browse the page']);
 assert.deepEqual(lines.push(`\n${D}`),['\n']);assert.deepEqual(lines.end(),[{directive:D}]);
});

test('a replay over the budget leaves out the oldest tool outputs, then whole items after the first user message',()=>{
 const user=(text,id)=>({type:'message',id,role:'user',content:[{type:'input_text',text}]});
 const said=text=>({type:'message',role:'assistant',content:[{type:'output_text',text}]});
 const call=n=>({type:'function_call',call_id:'c'+n,name:'shell',arguments:'{}'});
 const result=(n,output)=>({type:'function_call_output',call_id:'c'+n,output});
 const image={type:'input_image',image_url:'data:image/png;base64,'+'A'.repeat(400000)};
 const developer={type:'message',role:'developer',content:[{type:'input_text',text:'Rules.'}]};
 assert.equal(REPLAY_BUDGET,700000);
 // The November 24, 2026 replay: 2.0M characters and 47 screenshots were 934,901 tokens.
 assert.equal(replayEstimate([result(0,[{type:'input_text',text:'x'.repeat(1997736)},...Array(47).fill(image)])]),Math.ceil((1997736+'function_call_output'.length+'c0'.length+'input_text'.length)/2.5)+47*5000);
 // Items the replay does not show cost nothing, and base64 is not counted as text.
 assert.equal(replayEstimate([{type:'reasoning',encrypted_content:'x'.repeat(100000)},{type:'compaction_trigger'}]),0);
 const items=[developer,user('Start the audit.','u1'),call(1),result(1,'a'.repeat(5000)),call(2),result(2,[{type:'input_text',text:'b'.repeat(5000)},image]),said('Half done.'),call(3),result(3,'tiny'),call(4),result(4,'d'.repeat(5000)),user('Continue.','u2')];
 // Within the budget: the same array.
 const whole=fitReplay(items,100000);assert.equal(whole.items,items);assert.deepEqual([whole.outputs,whole.dropped,whole.after],[0,0,whole.before]);
 // Just over: only the oldest output goes, and the note states its size.
 const one=fitReplay(items,replayEstimate(items)-1000);
 assert.deepEqual([one.outputs,one.dropped],[1,0]);
 assert.equal(one.items[3].output,'[The host left this tool output out of the replay to fit the context window: 5000 characters.]');
 assert.equal(one.items[3].call_id,'c1');assert.equal(one.items[5],items[5]);assert.equal(items[3].output.length,5000);
 assert.ok(one.after<=replayEstimate(items)-1000&&one.after===replayEstimate(one.items));
 // Further over: outputs oldest first, images counted, small outputs and messages kept.
 const two=fitReplay(items,replayEstimate(items)-8000);
 assert.deepEqual([two.outputs,two.dropped],[2,0]);
 assert.equal(two.items[5].output,'[The host left this tool output out of the replay to fit the context window: 5000 characters and 1 image.]');
 assert.equal(two.items[8],items[8]);assert.equal(two.items[10],items[10]);
 // A message from another thread is input like a user message, not a tool output.
 const big='m'.repeat(900000);
 const texts=[developer,user('Start.','u1'),said(big),call(1),result(1,'r'.repeat(300000)),said(big),user(big,'u2'),said('Recent.'),user('Continue.','u3')];
 const cut=fitReplay(texts);
 // With the output gone the messages are still over: the oldest items after the first user message go, replaced by one note.
 assert.equal(cut.outputs,1);assert.ok(cut.dropped>=2);assert.ok(cut.after<=REPLAY_BUDGET);
 assert.deepEqual(cut.items.slice(0,2),[developer,texts[1]]);
 assert.deepEqual(cut.items[2],{type:'message',role:'developer',content:[{type:'input_text',text:`[The host left ${cut.dropped} earlier items out of this replay here to fit the context window.]`}]});
 assert.equal(cut.items.at(-1),texts.at(-1));assert.equal(cut.items.length,texts.length-cut.dropped+1);
 // A result is not left without its call, and the newest item always stays.
 const pair=fitReplay([user('Start.','u1'),said(big),call(1),result(1,'ok'),user('Continue.','u2')],10);
 assert.deepEqual(pair.items.map(x=>x.role??x.type),['user','developer','user']);assert.equal(pair.dropped,3);
});

test('a replay leaves long call inputs out before whole items, and a checkpoint stays',()=>{
 const user=(text,id)=>({type:'message',id,role:'user',content:[{type:'input_text',text}]});
 const said=text=>({type:'message',role:'assistant',content:[{type:'output_text',text}]});
 const checkpoint=user('<context_checkpoint>\nThe earlier work, MARMOT.\n</context_checkpoint>\nContinue the existing task from this checkpoint.','cp');
 const script={type:'custom_tool_call',call_id:'k1',name:'exec',input:'s'.repeat(10000)};
 const short={type:'function_call',call_id:'k2',name:'lookup',arguments:'{"dock":3}'};
 const items=[user('Start.','u1'),said('o'.repeat(6000)),checkpoint,script,{type:'custom_tool_call_output',call_id:'k1',output:'ok'},short,{type:'function_call_output',call_id:'k2',output:'ok'},said('Recent.'),user('Newest.','u2')];
 // Just over: the script's input goes and every item stays.
 const one=fitReplay(items,replayEstimate(items)-1000);
 assert.deepEqual([one.outputs,one.dropped],[1,0]);
 assert.equal(one.items[3].input,"[The host left this call's input out of the replay to fit the context window: 10000 characters.]");
 assert.equal(one.items[3].call_id,'k1');assert.equal(one.items[5],short);assert.equal(items[3].input.length,10000);
 // Far over: items go oldest first, but the checkpoint and the newest item stay, with a note for each run.
 const tight=fitReplay(items,60);
 assert.ok(tight.items.includes(checkpoint));assert.equal(tight.items.at(-1),items.at(-1));assert.equal(tight.items[0],items[0]);
 const notes=tight.items.filter(x=>x.role==='developer').map(x=>Number(x.content[0].text.match(/left (\d+) earlier items/)[1]));
 assert.equal(notes.length,2);assert.equal(notes.reduce((a,b)=>a+b,0),tight.dropped);
 assert.equal(tight.items[2],checkpoint);
 // A result is still not left without its call.
 const ids=new Set(tight.items.filter(x=>x.call_id&&!x.type.endsWith('_output')).map(x=>x.call_id));
 assert.ok(tight.items.filter(x=>x.type.endsWith('_output')).every(x=>ids.has(x.call_id)));
});

test('the base prompt keeps its rules at normal volume and drops the 60-second commentary schedule',()=>{
 const base=['You MUST complete the work that is already authorized and necessary to make the proposed action concrete.',
  'The user gets very frustrated when you stop and ask for confirmation or permission, so make sure to explicitly explain why you need the confirmation (for example, a SKILL.md).',
  'The following instructions are critical for you to be an effective collaborator, so follow them carefully. You should infer the user\'s intent.',
  'If the user\'s request requires calling tools, start with a message in the `commentary` channel. The user appreciates consistent, frequent communication during your turn, and should not be left without a commentary update for more than 60 seconds during ongoing work.',
  'Do NOT send user facing questions in intermediate commentary messages. Do NOT put a final response in the commentary channel. The final answer must always be fully self-contained.',
  'During ongoing work, aim to send a brief commentary update roughly every 60 seconds. Send the update at a natural time after the step you are working on. Then carry on with the task.',
  'Do NOT send user-facing questions in intermediate commentary messages.',
  'Disclosure in commentary alone is not enough. You MUST repeat any such disclosures in the final answer.'].join('\n\n');
 const prompt=systemPrompt({instructions:base,input:[]},{name:'Claude Opus'});
 assert.doesNotMatch(prompt,/MUST|very frustrated|critical for you|Do NOT|60 seconds/);
 assert.deepEqual(loudLines(prompt),[]);
 assert.deepEqual(loudLines('Fine line.\nYou MUST always cite.\nAim to update roughly every 60 seconds.').length,2);
 for(const [,to] of PROMPT_REWRITES)assert.ok(prompt.includes(to),to);
 assert.match(prompt,/start with a message in the `commentary` channel\. After that, post a short commentary update when you learn something that changes the picture/);
 // A desktop that rewords a line keeps its own text.
 assert.match(systemPrompt({instructions:'You MUST always cite.',input:[]},{name:'Claude Opus'}),/^You MUST always cite\./);
});
// The desktop's own base prompt, as the launcher last saved it on this Mac.
// The pairs above are examples, and they passed for four days after the
// desktop reworded its prompt on December 12, 2026. This runs the rewrites on
// the real text, and skips where the runtime is not installed.
test('the desktop base prompt on this Mac still matches the rewrites and leaves no loud line',t=>{
 const file=path.join(os.homedir(),'Library','Application Support','Claude for ChatGPT Desktop','codex','bridge-model-template.json');
 if(!fs.existsSync(file))return t.skip('no installed runtime on this machine');
 const base=JSON.parse(fs.readFileSync(file,'utf8')).model_messages?.instructions_template;
 if(typeof base!=='string'||!base.trim())return t.skip('the saved template holds no base prompt');
 const active=PROMPT_REWRITES.filter(([from])=>base.includes(from));
 assert.equal(active.length,4,`The desktop reworded its base prompt: ${active.length} of the 4 rewrites for the current text still match. Compare PROMPT_REWRITES with ${file}.`);
 const prompt=systemPrompt({instructions:'',input:[{type:'message',role:'developer',content:base}]},{name:'Claude Opus'});
 for(const [,to] of active)assert.ok(prompt.includes(to),to);
 assert.deepEqual(loudLines(prompt),[],'The desktop base prompt has a loud line or a fixed update rate that no rewrite covers.');
});
test('a helper agent on another model gets the base prompt once, and a base that differs stays',()=>{
 const base=name=>`You are ${name}, running as the main assistant in ChatGPT Desktop. You share one workspace.\n\n# Personality\n\nYou are a clear communicator.`;
 const dev=(...texts)=>({type:'message',role:'developer',content:texts.map(text=>({type:'input_text',text}))});
 const moved=inner=>`<model_switch>\nThe user was previously using a different model. Please continue the conversation according to the following instructions:\n\n${inner}\n</model_switch>`;
 const input=[dev(base('Claude Opus 5.5')),dev(moved(base('Claude Sonnet 5.6')),'<app-context>\ncontext\n</app-context>')];
 const once=systemPrompt({instructions:'',input,__bridge_subagent:true},{name:'Claude Sonnet 5.6'});
 assert.equal(once.split('# Personality').length,2);assert.doesNotMatch(once,/model_switch/);
 assert.equal(once,systemPrompt({instructions:'',input:[dev(base('Claude Sonnet 5.6')),dev('<app-context>\ncontext\n</app-context>')]},{name:'Claude Sonnet 5.6'}));
 // A main chat is left as it is.
 const main=systemPrompt({instructions:'',input},{name:'Claude Sonnet 5.6'});
 assert.equal(main.split('# Personality').length,3);assert.match(main,/<model_switch>/);
 // So is a switch to instructions that differ.
 const other=[dev(base('Claude Opus 5.5')),dev(moved(base('Claude Sonnet 5.6')+'\n\nOne more rule.'),'<app-context>\ncontext\n</app-context>')];
 assert.equal(systemPrompt({instructions:'',input:other,__bridge_subagent:true},{name:'Claude Sonnet 5.6'}),systemPrompt({instructions:'',input:other},{name:'Claude Sonnet 5.6'}));
 assert.equal(withoutRepeatedSwitch('<model_switch>\nnothing before it\n</model_switch>\n'),'<model_switch>\nnothing before it\n</model_switch>\n');
});
test('an AGENTS.md refresh sent mid-turn is delivered without a request for a visible reply',()=>{
 const text=(head='# AGENTS.md instructions')=>`${head}\n\n<INSTRUCTIONS>\nThese AGENTS.md instructions replace all previously provided AGENTS.md instructions.\n\n## Rules\n\n- One.\n</INSTRUCTIONS>`;
 const message=(...texts)=>({type:'message',role:'user',content:texts.map(text=>({type:'input_text',text}))});
 const refresh=message(text()),scoped=message(text('# AGENTS.md instructions for /Users/me/project'));
 const tagged={...refresh,internal_chat_message_metadata_passthrough:{content_item_kinds:['agents_md.instructions'],content_item_metadata:[{provenance:{type:'agents_md'}}]}};
 for(const x of [refresh,scoped,tagged])assert.equal(isAgentsRefresh(x),true);
 // The message that opens a chat holds AGENTS.md with the environment note and no "replace" line.
 const opening=message('# AGENTS.md instructions\n\n<INSTRUCTIONS>\n## Rules\n\n- One.\n</INSTRUCTIONS>','<environment_context>\n  <cwd>/tmp</cwd>\n</environment_context>');
 const typed={...refresh,internal_chat_message_metadata_passthrough:{content_item_kinds:['user.text']}};
 for(const x of [opening,typed,message('hi'),message(text(),'and a question'),message(text()+'\nwhat changed?'),{type:'message',role:'developer',content:refresh.content},{type:'message',role:'user',content:text()}])assert.equal(isAgentsRefresh(x),false);
 const alone=steeringPrompt([refresh]);
 assert.equal(alone.at(-1).text,AGENTS_REFRESH_NOTE);assert.ok(!alone.some(x=>x.text===STEERING_NOTE));assert.ok(alone.some(x=>x.text?.includes('- One.')));
 assert.equal(steeringPrompt([refresh,message('also check the tests')]).at(-1).text,STEERING_NOTE);
 assert.equal(steeringPrompt([message('hi')]).at(-1).text,STEERING_NOTE);
 const restarted=resumeAfterStop([refresh],{reason:'Desktop cancelled or disconnected.',sent:0}).map(x=>x.text).join('');
 assert.match(restarted,/to deliver the updated AGENTS\.md instructions below, which it sent on its own\. The user did not stop you/);
 assert.match(restarted,/Carry on with the task under the updated instructions\./);assert.ok(restarted.endsWith(AGENTS_REFRESH_NOTE));
 assert.match(resumeAfterStop([refresh,message('faster please')],{reason:'Desktop cancelled or disconnected.',sent:0})[0].text,/to deliver the message below, which the user sent while you were working.*taking the message into account/);
 // With a helper agent's answer beside it, neither note says the user wrote something.
 const mail={type:'agent_message',author:'/root/helper',recipient:'/root',content:[{type:'input_text',text:'done'}]};
 const both=resumeAfterStop([mail,refresh],{reason:'Desktop cancelled or disconnected.',sent:0}).map(x=>x.text).join('');
 assert.match(both,/to deliver the items below, among them updated AGENTS\.md instructions that it sent on its own\..*taking them into account\./);
 assert.doesNotMatch(both,/which the user sent/);assert.ok(both.endsWith(AGENTS_REFRESH_NOTE));
 // A helper agent's answer alone reads as it did.
 assert.match(resumeAfterStop([mail],{reason:'Desktop cancelled or disconnected.',sent:0})[0].text,/to deliver the message below, which the user sent while you were working/);
});
test('a settings change reads as one line and does not hide the time note of the message before it',()=>{
 const user={type:'message',role:'user',content:[{type:'input_text',text:'Automation: check the inbox'}]};
 const effort={type:'configuration_update',reasoning:{effort:'xhigh'},guardian_metadata:{history_sequence:1202}};
 assert.equal(configurationText(effort),'<developer_message>Reasoning effort for this chat is now xhigh.</developer_message>');
 assert.equal(configurationText({type:'configuration_update',model:'x'}),'<developer_message>Chat settings changed: {"model":"x"}.</developer_message>');
 assert.equal(userTurn([user,effort]),true);
 const text=JSON.stringify(userInput([user,effort],{prefix:false}));
 assert.doesNotMatch(text,/previous_item|guardian_metadata/);assert.match(text,/Reasoning effort for this chat is now xhigh/);
});
test('the time note says nothing about context size, so Opus does not wrap up before a compaction',()=>{
 const now=Date.UTC(2026,9,10,4,53,33);
 assert.equal(timeNote(now,undefined,'America/Vancouver').text,'<current_time>It is Friday, October 9, 2026 at 9:53 PM PDT. Use this to judge how much time has passed. No need to announce it.</current_time>');
});
test('a goal continuation keeps its completion criteria and update_goal contract without the audit ritual',()=>{
 const goal='<codex_internal_context source="goal">\nContinue working toward the active thread goal.\n\nCompletion audit:\nBefore deciding that the goal is achieved, treat completion as unproven and verify it against the actual current state:\n- Derive concrete requirements.\n\nDo not rely on intent. If the objective is achieved, call update_goal with status "complete" so usage accounting is preserved. If the achieved goal has a token budget, report the final consumed token budget to the user after update_goal succeeds.\n\nBlocked audit:\n- Do not call update_goal with status "blocked" the first time a blocker appears.\n</codex_internal_context>';
 const out=calmGoal(goal);
 assert.doesNotMatch(out,/unproven|Derive concrete/);assert.ok(out.includes(GOAL_AUDIT_TEXT));
 assert.match(out,/preserved\. If the achieved goal has a token budget, report the final consumed token budget/);assert.match(out,/Blocked audit:\n- Do not call update_goal/);
 assert.equal(calmGoal('Completion audit:\nBefore deciding... so usage accounting is preserved.'),'Completion audit:\nBefore deciding... so usage accounting is preserved.');
 const rendered=JSON.stringify(userInput([{type:'message',role:'user',content:[{type:'input_text',text:goal}]}],{prefix:false}));
 assert.doesNotMatch(rendered,/unproven/);
 // The tool note still finds the goal turn.
 assert.equal(goalToolNote([{type:'message',role:'user',content:[{type:'input_text',text:goal}]}],[{type:'custom',name:'exec',description:'### `update_goal`\nUpdates.'}]).length,1);
});

test('steerItems drops command session snapshots sent alone and keeps only the newest one with a message', () => {
  const snap = s => ({type: 'message', role: 'developer', content: [{type: 'input_text', text: `<command_sessions>\n${s}\n</command_sessions>`}]});
  const a = snap('1: running'), b = snap('None.');
  const user = {type: 'message', role: 'user', content: [{type: 'input_text', text: 'hi'}]};
  const other = {type: 'message', role: 'developer', content: [{type: 'input_text', text: '<turn_aborted>x</turn_aborted>'}]};
  assert.equal(isSessionsNote(a), true); assert.equal(isSessionsNote(other), false); assert.equal(isSessionsNote(user), false);
  assert.deepEqual(steerItems([a, b]), []);
  assert.deepEqual(steerItems([a, user, b]), [user, b]);
  assert.deepEqual(steerItems([other, a]), [other, a]);
  assert.deepEqual(steerItems([user]), [user]);
});

test('the system prompt names the web search tool that exec documents', () => {
  const exec = (...names) => ({type: 'custom', name: 'exec', description: names.map(n => '### `' + n + '`\nA tool.').join('\n\n')});
  const prompt = (...names) => systemPrompt({instructions: 'Base.', input: [], tools: [exec('exec_command', ...names)]}, {name: 'Claude Opus', webSearch: 'host'});
  const connector = 'mcp__codex_apps__search_service_web_run';
  // Word for word the text from before 0.3.35, so a chat with web__run keeps its cached prompt.
  assert.ok(prompt('web__run').includes('Web search is available inside exec as tools.web__run, the host standalone OpenAI search service; its exec documentation lists the commands (search_query, open, find and others). There is no top-level web_run tool. The exec tool accepts JavaScript in its input property.'));
  const swapped = prompt(connector);
  assert.ok(swapped.includes('Web search is available inside exec as tools.' + connector + ', a hosted OpenAI search service'));
  assert.match(swapped, /takes the place of tools\.web__run, which this chat does not have now/);
  assert.equal(searchToolName(exec(connector, 'web__run')), 'web__run');
  assert.equal(searchToolName(exec('mcp__codex_apps__github_search', 'mcp__codex_apps__search_service_web_runner')), null);
  assert.equal(searchToolName(undefined), null);
});

test('a tools note that removes the search connector says that web search still works', () => {
  const note = t => ({type: 'message', role: 'developer', content: [{type: 'input_text', text: t}]});
  const removed = '<tools>\nAdded deferred tool namespaces:\n- permissions: Request additional filesystem or network permissions.\nRemoved deferred tool namespaces:\n- mcp__codex_apps__search_service: Tool for accessing the internet.\n</tools>';
  const added = '<tools>\nAdded deferred tool namespaces:\n- mcp__codex_apps__search_service: Tool for accessing the internet.\nRemoved deferred tool namespaces:\n- mcp__codex_apps__pets: Create and manage pets.\n</tools>';
  assert.equal(searchConnectorRemoved(removed), true); assert.equal(searchConnectorRemoved(added), false);
  const text = JSON.stringify(userInput([note(removed)], {prefix: false}));
  assert.ok(text.includes(SEARCH_STAYS_NOTE)); assert.match(text, /used another\.\]"\},\{"type":"text","text":"<\/developer_message>"/);
  // The note names no tool: the system prompt of the same turn does.
  assert.doesNotMatch(SEARCH_STAYS_NOTE, /web__run|separate connector/);
  assert.equal(JSON.stringify(userInput([note(added)], {prefix: false})).includes(SEARCH_STAYS_NOTE), false);
});

test('the shell notes follow the shell the host reports, not the system the bridge runs on',()=>{
 const exec=rules=>({type:'custom',name:'exec',description:'### `exec_command`\nRuns a command.\n'+rules+'\n### `apply_patch`\nEdits files.'});
 const told=tool=>systemPrompt({input:[{type:'message',role:'user',content:'hi'}],tools:[tool]},{name:'Claude Opus'})+normalizeTools([tool])[0].description;
 const windows=told(exec('Windows safety rules:\n- Use one shell.')),unix=told(exec('shell?: string; In PowerShell, false skips profiles.'));
 assert.match(windows,/Remove-Item -LiteralPath path -Recurse without -Force/);assert.match(windows,/Get-Content and Select-String garble .* unless you add -Encoding UTF8/);assert.match(windows,/Select-Object -First, Measure-Object -Line, or max_output_tokens/);
 assert.doesNotMatch(windows,/rm -rf|mktemp|nohup|wc -l|grep/);
 assert.match(unix,/rm -f or rm -rf/);assert.match(unix,/head, grep -c, wc -l/);assert.doesNotMatch(unix,/Remove-Item|Start-Process/);
 assert.match(systemPrompt({input:[],tools:[{type:'function',name:'exec_command',description:'Windows safety rules:'}]},{name:'Claude Opus'}),/The shell is PowerShell/);
});
