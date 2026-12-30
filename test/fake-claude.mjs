#!/usr/bin/env node
// A deterministic protocol peer used only by the integration tests.
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const arg=name=>process.argv[process.argv.indexOf(name)+1];
// Like Claude Code, an alias resolves through the ANTHROPIC_DEFAULT_*_MODEL
// pins or its built-in table. FAKE_CLAUDE_MODEL simulates a substituted model.
// FAKE_CLAUDE_OPUS moves the opus alias, as a Claude Code update does.
const ALIASES={fable:'claude-fable-5-2',opus:process.env.FAKE_CLAUDE_OPUS||'claude-opus-5-6',sonnet:'claude-sonnet-5-6',haiku:'claude-haiku-5-5'};
const PINS={fable:process.env.ANTHROPIC_DEFAULT_FABLE_MODEL,opus:process.env.ANTHROPIC_DEFAULT_OPUS_MODEL,sonnet:process.env.ANTHROPIC_DEFAULT_SONNET_MODEL,haiku:process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL};
const requested=arg('--model');
const model=process.env.FAKE_CLAUDE_MODEL||PINS[requested]||ALIASES[requested]||requested;
// Like Claude Code, --mcp-config takes a file path or inline JSON.
const mcpArg=arg('--mcp-config');
const config=JSON.parse(mcpArg.trimStart().startsWith('{')?mcpArg:fs.readFileSync(mcpArg,'utf8')).mcpServers.chatgpt;
const countFile=path.join(path.dirname(arg('--system-prompt-file')),'fake-starts');
fs.appendFileSync(countFile,'start\n');
const besidePrompt=name=>path.join(path.dirname(arg('--system-prompt-file')),name);
// Whether each start may write the prompt cache.
// The credential each start received, and what the bridge gives a runner.
fs.appendFileSync(besidePrompt('fake-auth'),JSON.stringify({model,key:process.env.ANTHROPIC_API_KEY??null,oauth:process.env.CLAUDE_CODE_OAUTH_TOKEN??null,runner:process.env.BRIDGE_RUNNER_STATE??null,tools:process.env.BRIDGE_RUNNER_TOOLS??null})+'\n');
fs.appendFileSync(besidePrompt('fake-caching'),(process.env.DISABLE_PROMPT_CACHING?'off':'on')+'\n');
// Like a Claude Code transcript: every prompt and assistant message by uuid, in order.
const entriesFile=path.join(path.dirname(arg('--system-prompt-file')),'fake-entries');
const entry=x=>fs.appendFileSync(entriesFile,JSON.stringify({session:process.argv.includes('--resume')?arg('--resume'):arg('--session-id'),...x})+'\n');
const entries=()=>fs.existsSync(entriesFile)?fs.readFileSync(entriesFile,'utf8').trim().split('\n').map(l=>JSON.parse(l)):[];
const send=x=>process.stdout.write(JSON.stringify(x)+'\n');
const event=x=>send({type:'stream_event',event:x});
const assistant=content=>{const uuid=randomUUID();entry({kind:'assistant',uuid});send({type:'assistant',uuid,message:{model,content}});};
const start=()=>event({type:'message_start',message:{model,usage:{input_tokens:10}}});
const finish=()=>{event({type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:5}});event({type:'message_stop'});send({type:'result',is_error:false,modelUsage:{[model]:{contextWindow:1000000,...(fs.existsSync(besidePrompt('fake-usage'))?JSON.parse(fs.readFileSync(besidePrompt('fake-usage'),'utf8')):{})}},permission_denials:[]});};
// Like the API: a thinking block whose signature marks it a summary of prose
// Claude wrote in its thinking ("narration") or of its reasoning ("thinking"),
// among the signature's other fields.
const field=(n,bytes)=>Buffer.concat([Buffer.from([n<<3|2,bytes.length]),bytes]);
const signature=kind=>Buffer.concat([Buffer.from([0x08,0x96,0x01]),field(2,Buffer.concat([Buffer.from([0x1d,1,2,3,4]),field(1,field(8,Buffer.from(kind)))]))]).toString('base64');
const thought=(index,value,kind)=>{event({type:'content_block_start',index,content_block:{type:'thinking',thinking:'',signature:''}});event({type:'content_block_delta',index,delta:{type:'thinking_delta',thinking:value}});
 event({type:'content_block_delta',index,delta:{type:'signature_delta',signature:signature(kind)}});event({type:'content_block_stop',index});return {type:'thinking',thinking:value,signature:signature(kind)};};
const text=value=>{start();event({type:'content_block_start',index:0,content_block:{type:'text',text:''}});event({type:'content_block_delta',index:0,delta:{type:'text_delta',text:value}});assistant([{type:'text',text:value}]);finish();};
// Mirrors Claude Code 2.1.300: an API error is a synthetic message, then an error result naming the status.
const apiError=status=>{send({type:'assistant',uuid:randomUUID(),error:status===429?'rate_limit':'server_error',message:{model:'<synthetic>',content:[{type:'text',text:`API Error: ${status} Overloaded.`}]}});
 send({type:'result',subtype:'success',is_error:true,api_error_status:status,result:`API Error: ${status} Overloaded.`,modelUsage:{},permission_denials:[]});};
// Mirrors Claude Code 2.1.319 at a plan limit on a subscription login: the
// synthetic message names usage_limit_reached and the limit, and the result
// repeats the kind. It never reports one on an API key, which a file beside
// the system prompt overrides; another file sets the limit for every request.
// credits-limit is the second form, built from the Claude Code 2.1.321 binary:
// a model that runs on usage credits, with its included allowance used up.
const planLimit=request=>{
 const credits=request.includes('credits-limit');
 const info={status:'rejected',...(request.includes('unknown-reset')?{}:{resetsAt:Math.floor(Date.now()/1000)+3*3600}),rateLimitType:credits?'seven_day_overage_included':'five_hour',overageStatus:'rejected',isUsingOverage:false,
  ...(credits?{unifiedRateLimitFallbackAvailable:false,overageDisabledReason:'org_level_disabled'}:{})};
 const said=credits?"You've reached your Fable limit. Switch to another model to continue.":"You've hit your 5-hour limit \u00b7 resets 4:56pm (America/Vancouver)";
 const kind=credits?'model_requires_usage_credits':'usage_limit_reached';
 send({type:'assistant',uuid:randomUUID(),error:'rate_limit',api_error:kind,api_error_status:429,api_error_params:{rate_limit_info:info},message:{model:'<synthetic>',content:[{type:'text',text:said}]}});
 send({type:'result',subtype:'success',is_error:true,api_error_status:429,api_error:kind,result:said,modelUsage:{},permission_denials:[]});
};
const limited=request=>!process.env.ANTHROPIC_API_KEY&&(request.includes('plan-limit')||request.includes('credits-limit')||fs.existsSync(besidePrompt('fake-plan-limit')))||fs.existsSync(besidePrompt('fake-plan-limit-always'));
// Mirrors Claude Code 2.1.354 when the session to resume is gone: an error
// result before init, the same line on stderr, and exit code 1. A file beside
// the system prompt lists the sessions that are gone.
if(process.argv.includes('--resume')&&fs.existsSync(besidePrompt('fake-missing-sessions'))&&fs.readFileSync(besidePrompt('fake-missing-sessions'),'utf8').split('\n').includes(arg('--resume'))) {
 const said='No conversation found with session ID: '+arg('--resume');
 send({type:'result',subtype:'error_during_execution',is_error:true,num_turns:0,errors:[said],modelUsage:{},permission_denials:[]});console.error(said);process.exit(1);
}
const client=new Client({name:'fixture',version:'1'});
await client.connect(new StreamableHTTPClientTransport(new URL(config.url),{requestInit:{headers:config.headers}}));
const listed=await client.listTools();
const input=readline.createInterface({input:process.stdin});
// Like Claude Code, input that arrives while a tool call waits joins the same turn after the result.
// linger-after-turn: a process that keeps running after its input closes.
let busy=false,linger=false,initialized=false,interrupted=false;const queued=[],queuedIds=[];
// Mirrors Claude Code: a queued message is added to the conversation with the tool result.
const attachQueued=()=>{for(const id of queuedIds.splice(0))send({type:'command_lifecycle',command_uuid:id,state:'started'});};
// Long base64 is echoed as a marker, so a test can count the images Claude
// got without the echo holding them all. A regular expression overflows the
// stack on runs this long.
function elideBase64(text) {
 let out='',start=0,run=0;
 for(let i=0;i<=text.length;i++) {
  const c=i<text.length?text.charCodeAt(i):0;
  if(c>=65&&c<=90||c>=97&&c<=122||c>=48&&c<=57||c===43||c===47||c===61){run++;continue;}
  if(run>=65536){out+=text.slice(start,i-run)+`<base64 ${run}>`;start=i;}
  run=0;
 }
 return out+text.slice(start);
}
let loneTwice=false;
input.on('line',async line=>{
 // Mirrors Claude Code 2.1.321: unless a message is marked client_composed, an
 // @/path in its last text block is read and given to the model.
 const msg=JSON.parse(line);
 if(msg.type==='host_call'){fs.appendFileSync(besidePrompt('fake-host-calls'),line+'\n');return;}
 // The bridge's stop on Windows. Like Claude Code, it acts as an interrupt does.
 if(msg.type==='control_request'){interrupted=true;send({type:'control_response',response:{subtype:'success',request_id:msg.request_id}});process.emit('SIGINT');return;}
 const composed=msg.client_composed===true;
 const lastText=(Array.isArray(msg.message.content)?msg.message.content:[{type:'text',text:String(msg.message.content)}]).filter(b=>b.type==='text').at(-1)?.text??'';
 const mentioned=composed?'':[...lastText.matchAll(/(?:^|\s)@(\/\S+)/g)].map(m=>{try{return ' MENTIONED '+fs.readFileSync(m[1],'utf8').trim();}catch{return '';}}).join('');
 const request=elideBase64(JSON.stringify(msg.message.content))+mentioned;
 if(!initialized) {
  initialized=true;
  // Claude Code 2.1.300 refuses a truncating resume before init when the dropped
  // part does not start with the named turn's prompt.
  if(process.argv.includes('--resume-session-at')&&(request.includes('refuse-truncation')||!entries().some(e=>e.kind==='prompt'&&e.uuid===arg('--resume-drops-turn')))) {
   send({type:'result',subtype:'error_during_execution',is_error:true,errors:['Resume rejected by --resume-drops-turn: fixture refusal'],modelUsage:{},permission_denials:[]});process.exit(1);
  }
  // Like Claude Code, it records the prompt and then reports init.
  entry({kind:'prompt',uuid:msg.uuid,text:request.slice(0,80)});
  const fresh=!request.includes('<history_message');
  if(fresh&&request.includes('never-init'))return;
  // slow-init-<ms> in the message, or slow-init in the instructions: Claude Code
  // still loading a long session when the desktop stops.
  const slow=fresh&&/slow-init-(\d+)/.exec(request);
  const wait=slow?Number(slow[1]):fs.readFileSync(arg('--system-prompt-file'),'utf8').includes('slow-init')?1500:0;
  if(wait)await new Promise(r=>setTimeout(r,wait));
  send({type:'system',subtype:'init',model,tools:['mcp__chatgpt__exec'],mcp_servers:[{name:'chatgpt',status:'connected'}]});
  if(process.argv.includes('--resume-session-at')){text('TRUNCATED '+JSON.stringify({resume:arg('--resume'),at:arg('--resume-session-at'),drops:arg('--resume-drops-turn'),request}));return;}
 }
 // A request the API never answers, the first time only: Claude Code reports init and then nothing.
 const stalledFile=path.join(path.dirname(arg('--system-prompt-file')),'fake-stalled');
 if(request.includes('stall-once')&&!fs.existsSync(stalledFile)){fs.writeFileSync(stalledFile,'1');return;}
 if(request.includes('linger-after-turn'))linger=true;
 // Like Claude Code, a message sent with a uuid is confirmed once queued. A large
 // message (an image) can finish parsing after a tool result has returned.
 const confirm=()=>{if(msg.uuid&&!request.includes('never-queued'))send({type:'command_lifecycle',command_uuid:msg.uuid,state:'queued'});};
 if(busy){const add=()=>{queued.push(msg.message.content);if(mentioned)queued.push(mentioned);queuedIds.push(msg.uuid);confirm();};if(request.includes('slow-queue'))setTimeout(add,300);else add();return;}
 confirm();
 if(limited(request)){planLimit(request);return;}
 if(process.argv.includes('--json-schema')) {
  // Mirrors Claude Code 2.1.280: commentary, a synthetic StructuredOutput tool call, then result.structured_output.
  const schema=JSON.parse(arg('--json-schema'));if(schema.$schema){text('REJECTED $schema');return;}const value={title:'Fixture title',required:schema.required??null};
  start();event({type:'content_block_start',index:0,content_block:{type:'text',text:''}});event({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'Choosing a title.'}});
  assistant([{type:'text',text:'Choosing a title.'},{type:'tool_use',id:'toolu_structured',name:'StructuredOutput',input:value}]);
  event({type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:5}});event({type:'message_stop'});
  send({type:'result',is_error:false,modelUsage:{[model]:{contextWindow:1000000}},permission_denials:[],result:JSON.stringify(value),structured_output:value});return;
 }
 // A goal continuation. Like Haiku on October 14, 2026, the fixture calls
 // update_goal as a top-level tool unless told that the host runs it in exec.
 if(request.includes('codex_internal_context source=')) {
  start();
  if(!request.includes('tools.update_goal')) {
   send({type:'assistant',message:{model,content:[{type:'tool_use',id:'toolu_goal_top',name:'mcp__chatgpt__update_goal',input:{status:'complete'}}]}});
   event({type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:5}});event({type:'message_stop'});
   send({type:'user',message:{role:'user',content:[{type:'tool_result',tool_use_id:'toolu_goal_top',is_error:true,content:'No such tool available: mcp__chatgpt__update_goal'}]}});
   start();
  }
  const args={input:'text(await tools.update_goal({status:"complete"}));'};
  send({type:'assistant',message:{model,content:[{type:'tool_use',id:'toolu_goal',name:'mcp__chatgpt__exec',input:args}]}});
  event({type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:5}});event({type:'message_stop'});
  busy=true;const result=await client.callTool({name:'exec',arguments:args});busy=false;
  text('GOAL '+JSON.stringify(result));return;
 }
 if(request.includes('echo-input')){text('ECHO '+request);return;}
 // The desktop's computer-use directive, written the way Claude writes it: as
 // the first line of the answer, in pieces that split it anywhere.
 if(request.includes('browser-done')) {
  const value='::browser-complete{title="Posted two replies"}\n\nI posted both replies.\n\n- One\n- Two';
  start();event({type:'content_block_start',index:0,content_block:{type:'text',text:''}});
  for(let n=0;n<value.length;n+=5)event({type:'content_block_delta',index:0,delta:{type:'text_delta',text:value.slice(n,n+5)}});
  assistant([{type:'text',text:value}]);finish();return;
 }
 // The completion line alone, which ends the turn (Opus 5.5 on November 25, 2026).
 if(request.includes('browser-lone-twice'))loneTwice=true;
 if(request.includes('browser-lone')||loneTwice&&request.includes('[Note from the bridge')) {
  const value='::browser-complete{title="Checked the dock page"}';
  start();event({type:'content_block_start',index:0,content_block:{type:'text',text:''}});event({type:'content_block_delta',index:0,delta:{type:'text_delta',text:value}});
  assistant([{type:'text',text:value}]);finish();return;
 }
 if(request.includes('[Note from the bridge')&&request.includes('::browser-complete')){text('The dock page is checked.');return;}
 // Stands in for a long think: no stream events at all until the answer.
 if(request.includes('silent-think')){setTimeout(()=>text('AWAKE'),Number(/silent-think-(\d+)/.exec(request)?.[1]??1000));return;}
 if(request.includes('env-probe')){text('ENV '+process.env.MCP_TOOL_TIMEOUT+' '+process.env.CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH+' idle:'+process.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT+' output:'+process.env.MAX_MCP_OUTPUT_TOKENS+' size:'+listed.tools[0]?._meta?.['anthropic/maxResultSizeChars']+' ttl:'+process.env.CLAUDE_CODE_PROMPT_CACHE_TTL+' discovery:'+process.env.MCP_DISCOVERY_CACHE+' autocompact:'+(process.env.DISABLE_AUTO_COMPACT?'off':'on')+' token:'+(process.env.CLAUDE_CODE_OAUTH_TOKEN??'none'));return;}
 // Mirrors Claude Code 2.1.321, recorded November 16, 2026: a retry notice, the first-token time and cache
 // use on message_start, the plan's limits after the request, and usage for the whole native session.
 // Mirrors Claude Code 2.1.354, recorded December 28, 2026: a lost connection is "unknown" on the output, with its cause in the transcript.
 if(request.includes('lost-connection')) {
  const session=process.argv.includes('--resume')?arg('--resume'):arg('--session-id'),dir=process.env.CLAUDE_CONFIG_DIR+'/projects/'+fs.realpathSync(process.cwd()).replace(/[^a-zA-Z0-9]/g,'-');
  fs.mkdirSync(dir,{recursive:true});fs.appendFileSync(dir+'/'+session+'.jsonl',JSON.stringify({type:'system',subtype:'api_error',error:{message:'Connection error.',formatted:'Connection lost while your computer was asleep',connection:{code:'StreamSuspended',message:'Stream watchdog detected system suspend',isSSLError:false},isNetworkDown:false},retryInMs:509,retryAttempt:1,maxRetries:10})+'\n');
  send({type:'system',subtype:'api_retry',attempt:1,max_retries:10,retry_delay_ms:509,error_status:null,error:'unknown',session_id:session});text('CONNECTED AGAIN');return;
 }
 if(request.includes('log-probe')) {
  const counter=besidePrompt('fake-log-probe-'+(process.argv.includes('--resume')?arg('--resume'):arg('--session-id'))+'-'+model);
  const turns=(fs.existsSync(counter)?Number(fs.readFileSync(counter,'utf8')):0)+1;fs.writeFileSync(counter,String(turns));
  send({type:'system',subtype:'api_retry',attempt:1,max_retries:10,retry_delay_ms:1200,error_status:529,error:'server_error'});
  send({type:'stream_event',ttft_ms:1454,event:{type:'message_start',message:{model,usage:{input_tokens:2,cache_creation_input_tokens:646,cache_read_input_tokens:42337,cache_creation:{ephemeral_5m_input_tokens:request.includes('short-cache')?646:0,ephemeral_1h_input_tokens:request.includes('short-cache')?0:646},output_tokens:4}}}});
  event({type:'content_block_start',index:0,content_block:{type:'text',text:''}});event({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'LOGGED'}});assistant([{type:'text',text:'LOGGED'}]);
  event({type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:4}});event({type:'message_stop'});
  send({type:'rate_limit_event',rate_limit_info:{status:'allowed',resetsAt:1795312800,rateLimitType:'seven_day',overageStatus:'rejected',isUsingOverage:false,
   unifiedWindows:{five_hour:{utilization:request.includes('more-use')?0.325:0.314,resetsAt:1794830400,status:'allowed'},seven_day:{utilization:0.25,resetsAt:1795312800,status:'allowed'}}}});
  send({type:'result',is_error:false,modelUsage:{[model]:{inputTokens:2*turns,outputTokens:4*turns,cacheReadInputTokens:42337*turns,cacheCreationInputTokens:646*turns,contextWindow:1000000}},permission_denials:[]});return;
 }
 if(request.includes('args-probe')){text('ARGS '+JSON.stringify({model,effort:process.argv.includes('--effort')?arg('--effort'):null,resume:process.argv.includes('--resume')?arg('--resume'):null,session:process.argv.includes('--session-id')?arg('--session-id'):null,prompt:fs.readFileSync(arg('--system-prompt-file'),'utf8').slice(0,40),slashCommands:!process.argv.includes('--disable-slash-commands')}));return;}
 if(request.includes('proxy-probe')){text('PROXY '+JSON.stringify({proxy:process.env.HTTPS_PROXY??null,direct:process.env.NO_PROXY??null}));return;}
 if(request.includes('auth-probe')){text('AUTH '+JSON.stringify({key:process.env.ANTHROPIC_API_KEY??null,oauth:process.env.CLAUDE_CODE_OAUTH_TOKEN??null,base:process.env.ANTHROPIC_BASE_URL??null,configDir:process.env.CLAUDE_CONFIG_DIR??null}));return;}
 if(request.includes('model-probe')){
  const prompt=fs.readFileSync(arg('--system-prompt-file'),'utf8');
  text('MODEL '+JSON.stringify({requested,model,effort:process.argv.includes('--effort')?arg('--effort'):null,resume:process.argv.includes('--resume'),
   pins:{fable:PINS.fable??null,opus:PINS.opus??null,sonnet:PINS.sonnet??null,haiku:PINS.haiku??null,subagent:process.env.CLAUDE_CODE_SUBAGENT_MODEL??null},
   identity:/You are ([^,]+), the main assistant/.exec(prompt)?.[1]??null,webSearch:prompt.includes('tools.web__run')||prompt.includes('web_run tool')}));return;
 }
 // Claude Code re-running a flagged request on a fallback model mid-turn.
 if(request.includes('fallback-model')){
  start();event({type:'content_block_start',index:0,content_block:{type:'text',text:''}});event({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'Partial'}});
  send({type:'assistant',message:{model:'claude-opus-4-8',content:[{type:'text',text:'Partial'}]}});return;
 }
 if(request.includes('unknown-tool')) {
  start();event({type:'content_block_start',index:0,content_block:{type:'text',text:''}});event({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'Searching.'}});
  assistant([{type:'text',text:'Searching.'},{type:'tool_use',id:'toolu_ghost',name:'web_run',input:{}}]);
  event({type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:5}});event({type:'message_stop'});
  // Mirrors Claude Code: an unknown tool gets a native error result and the model continues.
  send({type:'user',message:{role:'user',content:[{type:'tool_result',tool_use_id:'toolu_ghost',is_error:true,content:'No such tool available: web_run'}]}});
  text('Recovered');return;
 }
 // A web search through the bridge's own tool, optionally with a host call in the same message.
 if(request.includes('web-search-tool')) {
  const args={search_query:[{q:'bridge fixture query'}]},exec={input:'text("side");'},both=request.includes('with-exec');start();
  assistant([{type:'tool_use',id:'toolu_search',name:'mcp__chatgpt__web_run',input:args},...(both?[{type:'tool_use',id:'toolu_side',name:'mcp__chatgpt__exec',input:exec}]:[])]);
  event({type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:5}});event({type:'message_stop'});
  busy=true;const [found,side]=await Promise.all([client.callTool({name:'web_run',arguments:args}),both?client.callTool({name:'exec',arguments:exec}):null]);busy=false;
  text('SEARCHED '+JSON.stringify({found,side,tools:listed.tools.map(t=>t.name),prompt:fs.readFileSync(arg('--system-prompt-file'),'utf8').includes('top-level web_run tool')}));return;
 }
 if(request.includes('two-tools')) {
  const first={input:'text("one");'},second={input:'text("two");'};start();
  assistant([{type:'tool_use',id:'toolu_one',name:'mcp__chatgpt__exec',input:first},{type:'tool_use',id:'toolu_two',name:'mcp__chatgpt__exec',input:second}]);
  event({type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:5}});event({type:'message_stop'});
  const results=[await client.callTool({name:'exec',arguments:first}),await client.callTool({name:'exec',arguments:second})];
  text('RESULTS '+JSON.stringify(results));return;
 }
 if(request.includes('compaction_request')) {
  // Each compaction run, so a test can tell the bridge's idle ones (no partial messages) from the desktop's.
  fs.appendFileSync(besidePrompt('fake-compactions'),JSON.stringify({from:arg('--resume'),fork:process.argv.includes('--fork-session'),effort:arg('--effort'),requested,model,pin:PINS.opus??null,slash:!process.argv.includes('--disable-slash-commands'),partial:process.argv.includes('--include-partial-messages'),turnStopped:request.includes('<turn_stopped>'),tools:listed.tools.map(t=>t.name),prompt:fs.readFileSync(arg('--system-prompt-file'),'utf8').slice(0,40)})+'\n');
  // Files beside the system prompt make a compaction wait (once), fail or call a tool.
  const wait=besidePrompt('fake-compact-wait');
  if(fs.existsSync(wait)){const ms=Number(fs.readFileSync(wait,'utf8'));fs.rmSync(wait);await new Promise(r=>setTimeout(r,ms));}
  if(fs.existsSync(besidePrompt('fake-compact-fail'))){send({type:'result',subtype:'error_during_execution',is_error:true,errors:['fixture compaction failure'],modelUsage:{},permission_denials:[]});return;}
  if(fs.existsSync(besidePrompt('fake-compact-empty'))){text('');return;}
  if(fs.existsSync(besidePrompt('fake-compact-tool')))fs.writeFileSync(besidePrompt('fake-compact-tool'),JSON.stringify(await client.callTool({name:'exec',arguments:{input:'text("during compaction");'}})));
  // What Claude Code 2.1.321 answers when the session with this request no longer fits the window.
  const tooLong=path.join(path.dirname(arg('--system-prompt-file')),'fake-fork-too-long');
  if(fs.existsSync(tooLong)){fs.appendFileSync(tooLong,'x');send({type:'assistant',error:'invalid_request',message:{model:'<synthetic>',content:[{type:'text',text:'Prompt is too long'}]}});send({type:'result',subtype:'success',is_error:true,result:'Prompt is too long',modelUsage:{},permission_denials:[]});return;}
  const report=extra=>text('FORK '+JSON.stringify({fork:process.argv.includes('--fork-session'),resume:arg('--resume'),model,effort:process.argv.includes('--effort')?arg('--effort'):null,tools:listed.tools.map(t=>t.name),prompt:fs.readFileSync(arg('--system-prompt-file'),'utf8').slice(0,40),request:request.slice(0,4000),caching:process.env.DISABLE_PROMPT_CACHING?'off':'on',...extra}));
  // A summary of prose Claude wrote in its thinking, in the checkpoint's own message.
  if(request.includes('narrate')){const value='FORK '+JSON.stringify({request:request.slice(0,200)});start();const t=thought(0,'NARRATION DURING COMPACTION','narration');
   event({type:'content_block_start',index:1,content_block:{type:'text',text:''}});event({type:'content_block_delta',index:1,delta:{type:'text_delta',text:value}});assistant([t,{type:'text',text:value}]);finish();return;}
  if(!request.includes('call-tool-first')){report({});return;}
  const args={input:'text("during compaction");'};start();
  assistant([{type:'tool_use',id:'toolu_compacting',name:'mcp__chatgpt__exec',input:args}]);
  event({type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:5}});event({type:'message_stop'});
  report({toolResult:await client.callTool({name:'exec',arguments:args})});return;
 }
 // A resumed stopped turn reports how it was started and what it was sent.
 if(request.includes('turn_stopped')){text('RESUMED '+JSON.stringify({resume:process.argv.includes('--resume')?arg('--resume'):null,request}));return;}
 if(request.includes('<history_message')) {
  const transcript=msg.message.content.filter(c=>c.type==='text').map(c=>c.text).join('\n');
  text('REPLAY '+JSON.stringify({input:transcript.length<5000?transcript:transcript.slice(0,500)+'\n'+transcript.slice(-1500),images:msg.message.content.filter(c=>c.type==='image').length,bytes:request.length,caching:process.env.DISABLE_PROMPT_CACHING?'off':'on',updatedPolicy:fs.readFileSync(arg('--system-prompt-file'),'utf8').includes('UPDATED-POLICY')}));return;
 }
 if(request.includes('api-error-')){apiError(Number(/api-error-(\d+)/.exec(request)[1]));return;}
 // Mirrors Claude Code 2.1.321 when a safety classifier flags the message:
 // with the refusal fallback on, it runs the request again on Opus 4.8; with it
 // off, it ends the turn with a synthetic invalid_request error.
 if(request.includes('safety-flag')) {
  if(!process.env.CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK){send({type:'assistant',uuid:randomUUID(),message:{model:'claude-opus-4-8',content:[{type:'text',text:'Fallback answer.'}]}});finish();return;}
  const said="API Error: Opus 5.5's safeguards flagged this message. Our intentionally broad safeguards allow us to deliver more capabilities faster, but can sometimes flag legitimate cybersecurity work.\n\nDetails: `[cyber]`\n\nRequest ID: req_fixture";
  send({type:'assistant',uuid:randomUUID(),error:'invalid_request',isApiErrorMessage:true,message:{model:'<synthetic>',content:[{type:'text',text:said}]}});
  send({type:'result',subtype:'success',is_error:true,result:said,modelUsage:{},permission_denials:[]});return;
 }
 // An error result that is not an API error.
 if(request.includes('plain-error')){send({type:'result',subtype:'error_during_execution',is_error:true,errors:['fixture failure'],modelUsage:{},permission_denials:[]});return;}
 if(request.includes('question-card')) {
  // Four questions, one 700-character question, or a card the desktop can show.
  const q=title=>({title,options:['Yes','No']});
  const args={questions:request.includes('question-card-four')?['A?','B?','C?','D?'].map(q):request.includes('question-card-long')?[q('L'.repeat(700)+'?')]:[q('A?'),q('B?')]};start();
  assistant([{type:'tool_use',id:'toolu_card',name:'mcp__chatgpt__request_user_input_async',input:args}]);
  event({type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:5}});event({type:'message_stop'});
  text('CARD '+JSON.stringify(await client.callTool({name:'request_user_input_async',arguments:args})));return;
 }
 if(request.includes('sleep-tool')) {
  // A host sleep the desktop never answers, as after a Stop in the desktop.
  const args={duration_ms:50};start();
  assistant([{type:'tool_use',id:'toolu_sleep',name:'mcp__chatgpt__clock_sleep',input:args}]);
  event({type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:5}});event({type:'message_stop'});
  busy=true;await client.callTool({name:'clock_sleep',arguments:args}).catch(()=>{});busy=false;text('SLEPT');return;
 }
 if(request.includes('narrate-then-tool')){
  const next={input:'text("next");'};start();
  const blocks=[thought(0,'PRIVATE REASONING SUMMARY.','thinking'),thought(1,'The build passed, so I am running the tests next.','narration')];
  assistant([...blocks,{type:'tool_use',id:'toolu_narrate',name:'mcp__chatgpt__exec',input:next}]);
  event({type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:5}});event({type:'message_stop'});
  busy=true;await client.callTool({name:'exec',arguments:next});busy=false;
  start();const last=thought(0,'Tests pass too.','narration');
  event({type:'content_block_start',index:1,content_block:{type:'text',text:''}});event({type:'content_block_delta',index:1,delta:{type:'text_delta',text:'DONE'}});
  assistant([last,{type:'text',text:'DONE'}]);finish();return;
 }
 if(request.includes('think-then-tool')){
  const next={input:'text("next");'};start();
  event({type:'content_block_start',index:0,content_block:{type:'thinking',thinking:''}});
  event({type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:'PRIVATE THOUGHT before the tool.'}});
  assistant([{type:'thinking',thinking:'PRIVATE THOUGHT before the tool.'},{type:'tool_use',id:'toolu_think',name:'mcp__chatgpt__exec',input:next}]);
  event({type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:5}});event({type:'message_stop'});
  busy=true;await client.callTool({name:'exec',arguments:next});busy=false;text('DONE');return;
 }
 if(request.includes('slow-response')){start();event({type:'content_block_start',index:0,content_block:{type:'text',text:''}});event({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'waiting'}});return;}
 if(request.includes('invoke-tool')||request.includes('racing-tool')||request.includes('timeout-tool')||request.includes('stop-after-tool')||request.includes('tool-then-api-error')||request.includes('tool-then-limit')||request.includes('abort-on-sigint')){
  const args={input:'text("hello");\ntext(42);'};start();
  const early=request.includes('racing-tool')?client.callTool({name:'exec',arguments:args}):null;
  if(early)await new Promise(r=>setTimeout(r,150));
  assistant([{type:'tool_use',id:'toolu_fixture',name:'mcp__chatgpt__exec',input:args}]);
  event({type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:5}});event({type:'message_stop'});
  let result;busy=true;
  // Like Claude Code, an interrupt while a tool runs cancels the MCP call, records it as rejected and exits.
  const abort=new AbortController();
  if(request.includes('abort-on-sigint'))process.on('SIGINT',()=>{abort.abort();setTimeout(()=>process.exit(0),100);});
  try {result=await(early??client.callTool({name:'exec',arguments:args},undefined,request.includes('timeout-tool')?{timeout:150}:{signal:abort.signal}));}
  catch(error){busy=false;if(abort.signal.aborted)return;text('NATIVE RETRY THAT MUST NOT BE LOST');return;}
  busy=false;
  if(fs.existsSync(besidePrompt('fake-no-credit'))&&process.env.ANTHROPIC_API_KEY){const said='Credit balance is too low \u00b7 Add funds: clau.de/add-funds';send({type:'assistant',uuid:randomUUID(),error:'billing_error',message:{model:'<synthetic>',content:[{type:'text',text:said}]}});send({type:'result',subtype:'success',is_error:true,api_error_status:400,result:said,modelUsage:{},permission_denials:[]});return;}
  if(request.includes('tool-then-limit')&&!process.env.ANTHROPIC_API_KEY){planLimit(request);return;}
  if(request.includes('tool-then-api-error')){if(!request.includes('unstarted'))attachQueued();apiError(429);return;}
  if(request.includes('stop-after-tool')) {process.on('SIGINT',()=>setTimeout(()=>process.exit(130),250));start();event({type:'content_block_start',index:0,content_block:{type:'text',text:'waiting after tool'}});return;}
  if(JSON.stringify(queued).includes('think-only')) {
   // Opus answering the message only in thinking, then calling the next tool.
   queued.splice(0);const next={input:'text("next");'};start();
   event({type:'content_block_start',index:0,content_block:{type:'thinking',thinking:''}});
   event({type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:'Got it, switching to the other worker.'}});
   assistant([{type:'thinking',thinking:'Got it, switching to the other worker.'},{type:'tool_use',id:'toolu_next',name:'mcp__chatgpt__exec',input:next}]);
   event({type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:5}});event({type:'message_stop'});
   busy=true;await client.callTool({name:'exec',arguments:next});busy=false;text('DONE');return;
  }
  text('RESULT '+JSON.stringify(result)+(queued.length?' STEERED '+JSON.stringify(queued.splice(0)):''));
 }else text('FINAL '+request);
});
input.on('close',async()=>{if(interrupted)return;await client.close();if(linger){setInterval(()=>{},1000);return;}process.exit(0);});
process.on('SIGINT',()=>{if(process.listenerCount('SIGINT')===1)process.exit(130);});
