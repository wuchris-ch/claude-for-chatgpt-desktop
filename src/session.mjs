import {createInterface} from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {ListToolsRequestSchema, CallToolRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {digest, thinkingKind, isCheckpoint, isAgentsRefresh, normalizeTools, mcpResult, systemPrompt, userInput, fitReplay, fitReplayBytes, replayEstimate, replayImageNote, asPrompt, mergeText, steeringPrompt, isResult, isCallResult, isHostCall, isIncoming, newNotes, inputKey, historyItems, historyStamp, historyMarks, historyDifference, extendsHistory, historyEnd, afterStop, stoppedTurnNote, resumeAfterStop, resampledSteer, userStopped, userTurn, timeNote, goalToolNote, otherModelTurns, otherModelAfterStop, OTHER_MODEL_NOTE, outputSchema, ResponseStream, CompactionStream, COMPACTION_REQUEST, COMPLETION_ONLY, COMPLETION_CONTINUE_NOTE, checkpointPrompt, checkpointWithLater, compactLimit, afterWithdrawn, steerItems, loudLines, PLAN_LIMIT_ERRORS, planLimitNote, isSafetyFlag, safetyFlagNote, API_FAILED, CLAUDE_EXITED, PLAN_RESET, NO_CREDIT, noCreditNote, keyBudgetNote} from './protocol.mjs';
import {effortFor, labelFor, startedModelMatches} from './models.mjs';
import {boundToolImages, assertModelInputFits} from './image-history.mjs';
import {fitImages} from './fit-images.mjs';
import {host} from './platform/index.mjs';
import {retryCause, resultProblem} from './diagnostics.mjs';
import {SlowCommands} from './slow.mjs';
import {WEB_RUN_TOOL, runSearch, searchAction, searchContext} from './search.mjs';

// The desktop already sized each tool result for the model. Past its own
// per-tool limit, Claude Code saves a result to a file and tells Claude to page
// through it with a Read tool the bridge does not provide. MAX_MCP_OUTPUT_TOKENS
// in the spawn environment lifts the matching token cap.
const MAX_RESULT_CHARS=1000000;
// Claude Code caches prompts for an hour on a subscription.
const CACHE_TTL_MS=3600000;
// Claude Code deletes a transcript its cleanupPeriodDays after its last use,
// 30 days by default, and then answers a resume with this error before init.
const NO_SESSION=/No conversation found with session ID/i;

// Tool lists are stored by content so a compaction can list exactly the tools
// the session it forks ran with: tool definitions are part of the cached prompt.
export function saveToolSet(stateDir,tools) {
  const id=digest(tools);const dir=path.join(stateDir,'tool-sets');const file=path.join(dir,`${id}.json`);
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  if(fs.existsSync(file)){const now=new Date();fs.utimesSync(file,now,now);}
  else{fs.writeFileSync(file+'.tmp',JSON.stringify(tools),{mode:0o600});host.replaceFile(file+'.tmp',file);}
  return id;
}

// How long a mid-turn message may wait for Claude Code to confirm it queued,
// and the longest thought shown when Claude answered one only in thinking.
const STEER_CONFIRM_MS=5000,ACK_THINKING_MAX=600;
// Claude Code records a turn's input just before it reports init: a median of
// 0.43 s and 3.0 s at the 99th percentile over 2,137 starts in the
// separate-window bridge's log from September 24 to October 14, 2026. A Stop
// before then waits this long for init.
const INIT_WAIT_MS=10000;
// The desktop accepted an async question card with four questions, one of them
// 1,100 characters long, and drew nothing, so the user never saw it. Its other
// question cards allow three; GPT's questions stay under about 460 characters.
const CARD_MAX_QUESTIONS=3,CARD_MAX_TITLE=600;
function cardProblem(tool,args) {
  if(tool.originalName!=='request_user_input_async')return null;
  const questions=Array.isArray(args?.questions)?args.questions:[];
  if(questions.length>CARD_MAX_QUESTIONS)return `the desktop shows at most ${CARD_MAX_QUESTIONS} questions in a card and silently drops a larger one. Ask at most ${CARD_MAX_QUESTIONS} now and the rest in a later card.`;
  if(questions.some(q=>String(q?.title??'').length>CARD_MAX_TITLE))return `keep each question under ${CARD_MAX_TITLE} characters so the desktop shows the card. Put long lists in a visible message or a file and refer to them.`;
  return null;
}
// Inherited variables are cleared so the user's shell or service environment
// cannot change the account, endpoint or model. CLAUDE_CONFIG_DIR stays: it
// only says where Claude Code keeps its own login and settings.
const KEEP_ENV=new Set(['CLAUDE_CONFIG_DIR']);
const modelChanged=(actual,expected)=>new Error(`Claude Code answered with ${actual} instead of ${expected}. Its safety classifiers can re-run a flagged request on a fallback model; the bridge stops rather than change models silently. Rephrase the request or pick another model.`);
// A turn that Claude Code 2.1.299 would compact while idle: a finished turn
// of a main thread, without structured output, that reached minTokens. The
// size is the one the desktop shows, which counts what older idle summaries
// replaced. A turn that already started from an idle checkpoint is not: the
// desktop compacts it at its next request, from that checkpoint.
// Nor is a guess at the user's next message, which nothing resumes.
// A turn stopped after it reached the API (a Stop, an API error such as a
// plan limit, a restart) counts too, at the size and cache time of its last
// request. One paused for a compaction goes on in a new context window.
const idleState=record=>!record.inflight&&!record.stop||!!record.inflight&&!!record.stop?.cacheAt&&record.stop.cacheAt===record.cacheAt&&record.stop.reason!=='compacted_mid_turn';
export const idleEligible=(record,minTokens)=>!!minTokens&&record.kind==='turn'&&record.started&&idleState(record)&&!record.subagent&&!record.prediction&&!record.structured&&!record.compactDue&&!!record.cacheAt&&(record.contextTokens??0)+(record.summarized??0)>=minTokens;
// Claude Code reports a native session's usage so far, and a fork carries
// its parent's. The difference is what one run used.
const nativeUsage=u=>u?{cache_read:u.cacheReadInputTokens??0,cache_write:u.cacheCreationInputTokens??0,input:u.inputTokens??0,output:u.outputTokens??0}:null;
const usageSince=(now,before)=>now&&before&&Object.keys(now).every(k=>now[k]>=before[k])?Object.fromEntries(Object.keys(now).map(k=>[k,now[k]-before[k]])):{};
// The last reported total of each model a native session ran, by model id.
// Records from before 0.3.35 kept only the last model's.
const ZERO_USAGE={cache_read:0,cache_write:0,input:0,output:0};
const usageBy=record=>({...(record.nativeUsage&&record.activeModel?{[record.activeModel]:record.nativeUsage}:{}),...record.nativeUsageBy});
// A compaction that takes longer than this is stopped, and a request waits
// this long at most for a stopped one to exit.
const IDLE_COMPACT_TIMEOUT_MS=900000,IDLE_CANCEL_WAIT_MS=10000;
// Flags every Claude Code run of a session shares. A run that reads the
// session's prompt cache also sends the same prompt, tools, model and effort.
function claudeArgs(claudeModel,effort,mcpFile,systemFile) {
  return ['-p','--model',claudeModel,...(effort?['--effort',effort]:[]),'--input-format','stream-json','--output-format','stream-json','--verbose',
    '--tools','','--strict-mcp-config','--mcp-config',mcpFile,'--allowedTools','mcp__chatgpt__*','--permission-mode','dontAsk',
    '--setting-sources','','--system-prompt-snapshot','off','--system-prompt-file',systemFile];
}
// When the plan rejects requests: by model, and under '*' for the 5-hour and
// weekly limits, which hold for every model. An idle compaction skips a model
// at its limit, where it could only fail: 9 failed that way in the
// separate-window bridge from November 8 to December 17, 2026. A limit Claude
// Code gives no reset time for is tried again after an hour. A request the
// plan allows lifts the block.
const PLAN_RETRY_MS=3600000;
const ACCOUNT_LIMITS=new Set(['five_hour','seven_day']);
export function notePlanBlock(bridge,model,info,now=Date.now()) {
  const resetsAt=(info?.resetsAt??0)*1000,until=resetsAt>now?resetsAt:now+PLAN_RETRY_MS;
  const key=ACCOUNT_LIMITS.has(info?.rateLimitType)?'*':model.claude_model;
  bridge.planBlocks.set(key,Math.max(bridge.planBlocks.get(key)??0,until));
  return until;
}
export const planBlockedUntil=(bridge,model)=>Math.max(bridge.planBlocks?.get('*')??0,bridge.planBlocks?.get(model.claude_model)??0);
// With limitApiKeyCommand set, a model that ran into a plan limit runs on that
// API key until the limit resets, in bridge.planLimits.
const planLimited=(bridge,model)=>(bridge.planLimits.get(model.claude_model)??0)>Date.now();
// A key that has spent its budget (key-budget.mjs) counts as no key.
const limitKey=(bridge,model)=>planLimited(bridge,model)&&model.api_key!==false&&!bridge.keyBudget?.used()?bridge.auth.limitKey?.()??null:null;
// Whether a session's last turn ran on an API key. The subscription and a key
// have separate prompt caches. Records from before 0.3.38 do not say.
export const ranOnKey=(bridge,auth)=>(auth??bridge.auth.mode)==='api_key';
const runnerOf=model=>model?.runner??null;
const sameRunner=(a,b)=>runnerOf(a)?.name===runnerOf(b)?.name;
// Starts Claude Code, or the program that takes its place for this model.
function startAgent(bridge,model,args,options) {
  const runner=runnerOf(model);
  return runner?host.spawnClaude(process.execPath,[runner.command,...args],options):host.spawnClaude(bridge.claude,args,options);
}
// pinned is the model id every internal model choice is set to, or null.
// follow is the family of an alias entry whose own choice stays open: set, the
// variable would also decide what the alias starts, and a bridge that keeps
// running would hold a chat on the old release after Claude Code is updated.
// Returns the environment and the credential it uses.
function claudeEnv(bridge,model,pinned,follow=null) {
  const env={...process.env};
  for(const given of Object.keys(env)){const name=host.envName(given);if((name.startsWith('ANTHROPIC_')||name.startsWith('CLAUDE_')||name.startsWith('CODEX_'))&&!KEEP_ENV.has(name))delete env[given];}
  // Claude Code reaches the bridge's tools at 127.0.0.1. With a proxy set and
  // no exception for that address, it would ask the proxy for them.
  const names=Object.keys(env).filter(name=>name.toUpperCase()==='NO_PROXY');
  const direct=[...new Set([...names.flatMap(name=>env[name].split(/[\s,]+/)),'127.0.0.1','localhost'])].filter(Boolean).join(',');
  for(const name of names)delete env[name];
  env.NO_PROXY=direct;if(process.platform!=='win32')env.no_proxy=direct;
  // A runner signs in by itself. It gets a folder of its own and no Claude credential.
  const runner=runnerOf(model);
  if(runner) {
    env.BRIDGE_RUNNER_STATE=path.join(bridge.stateDir,runner.name);fs.mkdirSync(env.BRIDGE_RUNNER_STATE,{recursive:true,mode:0o700});
    return {env,auth:runner.name};
  }
  if(pinned)Object.assign(env,{ANTHROPIC_DEFAULT_FABLE_MODEL:pinned,ANTHROPIC_DEFAULT_OPUS_MODEL:pinned,ANTHROPIC_DEFAULT_SONNET_MODEL:pinned,ANTHROPIC_DEFAULT_HAIKU_MODEL:pinned,CLAUDE_CODE_SUBAGENT_MODEL:pinned});
  if(follow)delete env[`ANTHROPIC_DEFAULT_${follow.toUpperCase()}_MODEL`];
  Object.assign(env,{CLAUDE_CODE_DISABLE_AUTO_MEMORY:'1',DISABLE_AUTOUPDATER:'1',
    // When a safety classifier flags a message, Claude Code otherwise runs it
    // again on an older model (Opus 4.8 for cyber, Opus 5 for biology), and the
    // bridge then stops the turn rather than change models. Without the retry
    // the turn ends with an API error the bridge explains.
    CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK:'1',
    // The bridge's cache timing (CACHE_TTL_MS, the idle compaction) assumes
    // the one-hour prompt cache. Claude Code picks that by itself only on a
    // subscription within its limits: it uses 5 minutes on an API key, on
    // usage credits, and for any model a rollout flag names (Claude Code
    // 2.1.321, env-vars docs). The API bills one-hour cache writes at a
    // higher rate, and a chat left for more than 5 minutes is not written
    // again in full.
    CLAUDE_CODE_PROMPT_CACHE_TTL:'1h',
    // The app compacts a chat, from the size the bridge reports. Since 2.1.334
    // Claude Code also compacts by itself, near 367K tokens by default, in the
    // middle of a turn and with nothing shown in the app, unless the user has
    // turned that off in their own Claude Code.
    DISABLE_AUTO_COMPACT:'1',
    // A rollout can turn on the MCP discovery cache, which lists a server's
    // tools from an earlier run and connects it at the first tool call. The
    // relay is a new server with its own tool list on every run.
    MCP_DISCOVERY_CACHE:'0',
    // The desktop owns tool timeouts and yields. Claude Code's ~60 s MCP default
    // otherwise abandons long host tools while the desktop keeps running them.
    MCP_TOOL_TIMEOUT:'86400000',
    // Claude Code also aborts an HTTP MCP call after 300 s without a response
    // or progress, so a long clock.sleep or build ended the native session.
    CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT:'0',
    // The desktop sizes tool output for the model. Claude Code's 25k-token cap
    // otherwise moves large results, such as browser snapshots, to a file.
    MAX_MCP_OUTPUT_TOKENS:'200000',
    // Code mode documents every nested tool (shell, apply_patch, web__run, apps)
    // inside the exec description: about 25k chars in December 2026, up to 355k
    // before tool search deferred connector tools. Claude Code cuts MCP
    // descriptions at 2048 chars by default, hiding almost all of it.
    CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH:'4000000'});
  // Login mode runs the user's own Claude Code login. API key mode hands
  // Claude Code the configured key, which it then uses instead of a login.
  if(bridge.auth.mode==='api_key') {
    const key=bridge.auth.apiKey();
    if(!key)throw new Error('API key mode is on, but no ANTHROPIC_API_KEY is available to the bridge.');
    env.ANTHROPIC_API_KEY=key;return {env,auth:'api_key'};
  }
  const key=limitKey(bridge,model);
  if(key){env.ANTHROPIC_API_KEY=key;return {env,auth:'api_key'};}
  const token=bridge.auth.token?.()??null;
  if(token)env.CLAUDE_CODE_OAUTH_TOKEN=token;
  return {env,auth:token?'auth_token':'claude_login'};
}
export class Session {
  constructor(bridge, key) {
    this.bridge = bridge; this.key = key; this.id = digest(key); this.file = path.join(bridge.stateDir, `${this.id}.json`);
    this.record = this.load();
    this.pending = new Map(); this.nativeCalls = []; this.results = new Map(); this.textIndices = []; this.narration = new Set(); this.tools = [];this.callWaiters=new Set();this.queued=new Map();this.steers=new Map();this.ack=null;
    this.lastUsed=Date.now();this.slow=new SlowCommands();
  }
  // A record that cannot be read is set aside, and the thread is imported
  // again from the desktop's history instead of failing every request.
  load() {
    try {if(fs.existsSync(this.file))return JSON.parse(fs.readFileSync(this.file,'utf8'));}
    catch(error) {host.replaceFile(this.file,this.file+'.unreadable');this.log('session_record_unreadable',{message:error.message});}
    return {claudeId: randomUUID(), seen: [], started: false};
  }
  save() {
    const temp = this.file+'.tmp'; fs.writeFileSync(temp, JSON.stringify(this.record), {mode:0o600}); host.replaceFile(temp,this.file);
  }
  log(event, detail={}) {this.bridge.log(event, {session:this.id.slice(0,12), ...detail});}
  async setupMcp() {
    const previous=this.mcp;this.mcp=null;
    if(previous)await previous.close();
    this.mcp = new Server({name:'chatgpt-tool-relay',version:'0.1.0'}, {capabilities:{tools:{listChanged:true}}});
    const relay=this.mcp;
    this.transport = new StreamableHTTPServerTransport({sessionIdGenerator:randomUUID, enableJsonResponse:true});
    this.mcp.setRequestHandler(ListToolsRequestSchema, async()=>({tools:this.tools.map(({name,description,inputSchema})=>({name,description,inputSchema,_meta:{'anthropic/maxResultSizeChars':MAX_RESULT_CHARS}}))}));
    this.mcp.setRequestHandler(CallToolRequestSchema, async(req,extra)=> {
      const {name, arguments: args={}} = req.params;
      if(this.idleJob&&!this.child)return {isError:true,content:[{type:'text',text:'Not run: the host is compacting this conversation.'}]};
      if(runnerOf(this.runModel)) {
        // Claude Code answers an unknown tool name itself. A runner's agent may send it on.
        if(!this.tools.some(t=>t.name===name)){this.log('unknown_tool',{name});return {isError:true,content:[{type:'text',text:`Unknown tool ${name}. The host's tools are: ${this.tools.map(t=>t.name).join(', ')}.`}]};}
        // An agent's own stream can report a call with its long strings cut
        // short. This request holds the whole call, so the runner gets a copy
        // to report the call from.
        if(this.mcp===relay&&this.child?.stdin.writable)this.child.stdin.write(JSON.stringify({type:'host_call',name,arguments:args})+'\n');
      }
      let call;
      try {
        call = await this.matchCall(name,args,extra.signal);
        if(extra.signal.aborted)throw new Error('Tool request cancelled.');
        if(this.results.has(call.id)) return this.takeResult(call.id);
        if(call.tool.local) return await this.runLocal(call,extra.signal);
        return await new Promise((resolve,reject)=> {
          const abort = ()=> {this.pending.delete(call.id);reject(new Error('Tool request cancelled.'));};
          extra.signal.addEventListener('abort',abort,{once:true});
          this.pending.set(call.id,()=> {extra.signal.removeEventListener('abort',abort);resolve(this.takeResult(call.id));});
        });
      } catch(error) {
        // Claude Code cancels a call the host is running when it is
        // interrupted from outside, as by a restart that signals it before
        // the bridge. It records the call as rejected, so the turn is saved
        // as stopped and the host's result goes to the resumed session.
        if(this.mcp===relay&&!this.stopping) {
          const waiting=extra.signal.aborted&&call?.emitted&&!this.stream&&this.ready&&this.record.inflight;
          if(waiting&&this.child)this.cancel(CLAUDE_EXITED);
          // The bridge closing the relay after Claude Code exited on its own,
          // which already saved the turn.
          else if(!(waiting&&this.record.stop))this.fail('Tool relay interrupted: '+error.message);
        }
        throw error;
      }
    });
    await this.mcp.connect(this.transport);
  }
  // A search Claude runs through the bridge. The desktop shows it like one
  // of GPT's own searches, and Claude gets the result directly.
  async runLocal(call,signal) {
    this.showSearch(call);
    // A Stop, a reset or a failure ends a running search too: Claude Code
    // cancels its MCP call only when its own turn is interrupted.
    this.searchAbort??=new AbortController();
    const result=await runSearch({auth:this.searchAuth,commands:call.args,upstream:this.bridge.searchUpstream,timeoutMs:this.bridge.searchTimeoutMs,signal:AbortSignal.any([signal,this.searchAbort.signal])});
    call.done=true;if(call.shown!=null)call.shownIn.searchDone(call.shown);
    this.log('bridge_search',{status:result.status,commands:result.commands});
    return {content:result.content,...(result.ok?{}:{isError:true})};
  }
  // Shown when Claude's message ends, before any host tool call in the same
  // message completes the response, or when the search starts, if sooner.
  showSearch(call) {
    if(call.shown!=null||call.done||!this.stream||this.stream.finished)return;
    const index=this.stream.searchStarted(searchAction(call.args));
    if(index!=null){call.shown=index;call.shownIn=this.stream;}
  }
  async matchCall(name,args,signal) {
    // stdout and HTTP are independent transports. Either may arrive first.
    const deadline=Date.now()+3000;
    while(true) {
      const call=this.nativeCalls.find(c=>!c.claimed&&c.tool.name===name&&digest(c.args)===digest(args));
      if(signal.aborted)throw new Error('Tool request cancelled.');
      if(call){call.claimed=true;return call;}
      const remaining=deadline-Date.now();
      if(remaining<=0)throw new Error(`Unmatched native tool call ${name}; refusing duplicate or untracked execution.`);
      await new Promise(resolve=>{
        const done=()=>{clearTimeout(timer);signal.removeEventListener('abort',done);this.callWaiters.delete(done);resolve();};
        const timer=setTimeout(done,remaining);this.callWaiters.add(done);signal.addEventListener('abort',done,{once:true});
      });
    }
  }
  async reset(reason,detail={}) {
    this.log(reason,{source:'desktop_transcript',...detail});
    const child=this.child;
    if(child){this.cancel(reason);await this.exiting;}
    this.pending.clear();this.results.clear();this.nativeCalls=[];this.slow.reset();this.resumeItems=null;this.otherAfterStop=null;this.truncate=null;
    this.record={claudeId:randomUUID(),seen:[],started:false,recoveredFrom:this.record.claudeId,lastReplyAt:this.record.lastReplyAt};this.save();
  }
  // A stopped turn leaves a consistent native transcript. Claude Code keeps the
  // partial answer and marks unanswered tool calls as interrupted, even after
  // SIGKILL, so resuming it keeps the prompt cache. Rebuilding from the desktop
  // transcript rewrote the cache, 70k to 495k tokens per Stop. A turn that
  // ended with an API error or because Claude Code exited is saved the same way.
  async resumeOrRecover(body) {
    const stop=!body.__bridge_compaction&&this.record.stop;
    this.resumeItems=stop?afterStop(body.input,this.record.history,stop.seen,this.record.delivered):null;
    this.otherAfterStop=this.resumeItems?otherModelAfterStop(body.input,this.record.history):null;
    const settled=this.record.settled;
    // A message sent before Claude's first word of a turn makes the desktop
    // sample again with both messages. Resumed, Claude Code puts a synthetic
    // "No response requested." reply after the first message. In the
    // separate-window bridge on November 9, 2026, Opus took it as its own
    // refusal and opened with an apology for a reply the user never saw. The
    // turn starts again instead, holding both messages: back to the last
    // completed turn, or in a new session when there is none. Without a point
    // to go back to, it resumes, and the note says the synthetic reply was not
    // Claude's.
    if(this.resumeItems&&!this.otherAfterStop&&stop.answered===false&&!stop.sent&&resampledSteer(this.resumeItems,stop.reason)) {
      if(!this.record.started){this.resumeItems=null;await this.reset('unanswered_turn_restarted');return;}
      const added=settled&&this.record.prompt?afterWithdrawn(body.input,settled.history,this.record.seen):null;
      if(added) {
        this.resumeItems=null;this.truncate={at:settled.at,prompt:this.record.prompt};this.record.history=settled.history;
        this.log('unanswered_turn_restarted',{source:'native_session',items:added.length});
        return;
      }
    }
    if(this.resumeItems){this.log('stopped_turn_resumed',{reason:stop.reason,items:this.resumeItems.length,steer:!this.otherAfterStop&&resampledSteer(this.resumeItems,stop.reason),other_model_items:this.otherAfterStop?.after.length??0});return;}
    // A request that no longer contains the stopped turn, as when the user
    // edits or withdraws its message, rebuilt the session 9 times in the
    // separate-window bridge's log from October 5 to 13, 2026. When the request
    // still extends the conversation as it stood before that turn, Claude Code
    // resumes there and drops the turn, so Claude sees what the desktop shows,
    // from the cache. Claude Code refuses if anything else would be dropped. A
    // turn that reached the host with a tool call, and so may also hold
    // mid-turn messages, is rebuilt instead.
    const added=stop&&settled&&this.record.prompt&&!stop.sent&&!this.record.delivered?.length?afterWithdrawn(body.input,settled.history,this.record.seen):null;
    if(added) {
      this.truncate={at:settled.at,prompt:this.record.prompt};this.record.history=settled.history;
      this.log('withdrawn_turn_dropped',{reason:stop.reason,items:added.length});
      return;
    }
    await this.reset('interrupted_turn_recovery');
  }
  // When agent or user messages arrive while a response streams, the desktop
  // drops that response's tool calls, which never ran, and samples again with
  // the messages appended. Claude is still waiting on those calls, so answer
  // them and pass the messages on instead of rebuilding the whole session.
  supersededCalls(input) {
    const stamp=this.record.historyWithoutCalls;
    if(!this.child||!stamp||!extendsHistory(input,stamp))return null;
    const calls=this.nativeCalls.filter(c=>!c.tool.local&&!this.record.delivered?.includes(c.id));
    if(!calls.length||input.some(x=>calls.some(c=>c.id===x.call_id)))return null;
    const added=historyItems(input).slice(stamp.length);
    return added.length&&added.every(isIncoming)?calls:null;
  }
  supersede(call) {
    call.emitted=true;
    this.record.delivered ??= []; this.record.delivered.push(call.id);
    this.results.set(call.id,{isError:true,content:[{type:'text',text:'Not run: new messages arrived while you were responding, so the host dropped this call. The messages follow. Call the tool again if you still need it.'}]});
    this.pending.get(call.id)?.();
    this.log('tool_superseded',{call_id:call.id});
  }
  // Claude Code reads stdin in chunks, so a message with an image could still
  // be parsing when the tool result returned over MCP. Claude then took its next
  // step without the message. Releasing the result only after Claude Code
  // reports the message queued keeps them together.
  steer(fresh) {
    const sent=this.sendMidTurn(mergeText(steeringPrompt(fresh)),fresh.map(inputKey));
    const refreshes=fresh.filter(isAgentsRefresh).length;
    this.log('user_steering',{messages:fresh.length,...(refreshes?{agents_refresh:refreshes}:{})});
    if(fresh.some(x=>x.type==='message'&&x.role==='user'&&!isAgentsRefresh(x)))this.ack={thinking:''};
    return sent;
  }
  // keys name the desktop's messages in it, which are sent again if a stop comes first.
  sendMidTurn(content,keys=[]) {
    const uuid=randomUUID();
    this.child.stdin.write(JSON.stringify({type:'user',uuid,client_composed:true,message:{role:'user',content},session_id:this.record.claudeId,parent_tool_use_id:null})+'\n');
    this.steers.set(uuid,keys);
    return new Promise(resolve=>{
      const timer=setTimeout(()=>{if(this.queued.delete(uuid)){this.log('steering_unconfirmed',{});resolve();}},STEER_CONFIRM_MS);timer.unref();
      this.queued.set(uuid,{keys,release:()=>{clearTimeout(timer);this.queued.delete(uuid);resolve();}});
    });
  }
  // New messages for Claude in input order: the given user and agent messages
  // plus developer notes the desktop added after the recorded history.
  withNotes(input,fresh,stamp) {
    const notes=newNotes(input,stamp);if(!notes.length)return fresh;
    const add=new Set([...fresh,...notes]);return steerItems(input.filter(x=>add.has(x)));
  }
  // A compaction at a turn boundary forks the thread's native session with
  // the same system prompt, tools and effort, so the prompt cache covers the
  // conversation. Importing it as text into a fresh session rewrote the whole
  // cache, up to 459k tokens per compaction. Anything that does not line up
  // keeps the import.
  async compactionFork(input,turnKey) {
    const id=digest(turnKey);
    const live=[...this.bridge.sessions.values()].find(x=>x.id===id);
    await live?.stopIdle('desktop_compaction');
    // A turn that just completed may still be closing its process.
    if(live?.exiting&&!live.stream)await live.exiting;
    // The desktop compacts in the middle of a turn after running its tool calls,
    // then continues in a new context and never answers the waiting session.
    // Stopping that session, as Stop does, lets the fork read the conversation
    // from the cache instead of importing it at the auto-compact limit.
    let used=null;
    if(live?.child&&!live.stream&&!live.accepting){used=live.lastUsed;live.cancel('compacted_mid_turn');await live.exiting;}
    if(live&&(live.child||live.accepting||live.stream))return {reason:'turn_in_progress'};
    const read=file=>{try{return fs.readFileSync(path.join(this.bridge.stateDir,file),'utf8');}catch{return null;}};
    const record=JSON.parse(read(`${id}.json`)??'null'),prompt=read(`${id}.system.txt`);
    // A turn that was stopped can be forked like a completed one.
    if(!(record?.started||record?.stop)||record.inflight&&!record.stop)return {reason:'no_completed_turn'};
    // A checkpoint the bridge already wrote answers the compaction without
    // Claude: the one this turn started from after an idle compaction, or one
    // written while the thread was idle whose cache has since expired. What the
    // conversation did after it is added to it. A turn stopped where its
    // checkpoint was written counts as finished there.
    const idle=record.idle?.checkpoint&&!used&&(!record.inflight||record.stop?.cacheAt===record.idle.cacheAt)&&record.idle.cacheAt===record.cacheAt&&Date.now()-record.idle.at>CACHE_TTL_MS?{history:record.history,checkpoint:record.idle.checkpoint}:null;
    const due=record.compactDue??idle;
    if(due&&extendsHistory(input,due.history)) {
      const later=input.slice(historyEnd(input,due.history));
      return {from:id.slice(0,12),checkpoint:checkpointWithLater(due.checkpoint,later),later:later.length,source:record.compactDue?'turn':'idle'};
    }
    const model=this.bridge.models.get(record.model);
    if(!model||record.effort===undefined||!record.toolSet||!prompt||digest(prompt)!==record.instructions)return {reason:'session_settings_unknown'};
    if(runnerOf(model))return {reason:'runner_unsupported'};
    if(!extendsHistory(input,record.history))return {reason:'history_differs'};
    const tools=read(path.join('tool-sets',`${record.toolSet}.json`));
    if(!tools)return {reason:'tool_list_missing'};
    const extra=record.inflight?afterStop(input,record.history,record.stop.seen,record.delivered):input.slice(historyEnd(input,record.history));
    // The record was last saved when the session's turn ended or was stopped. A
    // turn stopped just now last used the cache at its latest response.
    // A chat saved on a replaced model runs its replacement, which has no cache yet.
    const cold=model.slug!==record.model||Date.now()-(used??fs.statSync(path.join(this.bridge.stateDir,`${id}.json`)).mtimeMs)>CACHE_TTL_MS;
    // A summary from Claude Code's /compact, written before 0.3.35, stands in
    // for the conversation once the cache has expired.
    const summary=!used&&cold&&!record.inflight&&record.idle?.claudeId&&record.idle.cacheAt===record.cacheAt&&Date.now()-record.idle.at>CACHE_TTL_MS?record.idle:null;
    return {from:id.slice(0,12),claudeId:summary?.claudeId??record.claudeId,idle:!!summary,model,activeModel:record.activeModel??null,ranModels:record.ranModels??[],usage:usageBy(record),effort:record.effort,prompt,tools:JSON.parse(tools),extra,cold,stopped:record.inflight?record.stop:null};
  }
  // A chat that comes back after the cache expired, with an idle checkpoint
  // waiting, gets the call that asks the desktop to compact first (see
  // CHECKPOINT_CALL), and Claude does not start. The record stays as the idle
  // compaction left it, which is what compactionFork reads to answer that
  // compaction from the checkpoint, and the conditions here are its
  // conditions for an idle checkpoint. A desktop that answers the call
  // without compacting sends the turn again, and it starts from the
  // checkpoint as before.
  compactFirst({body,model}) {
    const idle=this.record.idle;
    if(!idle?.checkpoint||!this.record.started||this.record.inflight||this.resumeItems||this.truncate||runnerOf(model))return false;
    if(idle.cacheAt!==this.record.cacheAt||Date.now()-idle.at<=CACHE_TTL_MS)return false;
    if(body.__bridge_checkpoint_asked||body.__bridge_kind!=='turn'||!userTurn(body.input))return false;
    this.log('idle_compaction_used',{before:idle.before,after:idle.after,idle_minutes:Math.round((Date.now()-idle.cacheAt)/60000),compact_first:true});
    this.askToCompact(model);
    return true;
  }
  // A chat whose native session is gone is rebuilt from the desktop's
  // transcript, which can be far larger than what Claude last held: in the
  // separate-window bridge on December 22, 2026 one such turn wrote 460k tokens
  // to the cache for a chat Claude last held at 107k, and the desktop compacted
  // a minute into it. At the size an idle chat is compacted at, the desktop
  // compacts first instead, from a replay that writes no cache, and Claude
  // starts in the new context window. The mark stays until a turn starts, so a Stop in between
  // changes nothing.
  compactBeforeRebuild({body,model}) {
    const minTokens=this.bridge.idle?.minTokens;
    if(!this.record.lost||!minTokens||runnerOf(model)||body.__bridge_subagent)return false;
    if(body.__bridge_checkpoint_asked||body.__bridge_kind!=='turn'||!userTurn(body.input))return false;
    const estimate=replayEstimate(body.input);
    if(estimate<minTokens)return false;
    this.log('rebuild_compact_first',{estimate});
    this.askToCompact(model);
    return true;
  }
  askToCompact(model) {
    const limit=compactLimit(model)+1;
    this.stream.checkpointCall();this.stream.complete({input_tokens:limit,output_tokens:0,total_tokens:limit});
    this.releaseResponse();
  }
  // The desktop's compaction gets a checkpoint the bridge already has, with no
  // Claude run and no wait.
  answerFromCheckpoint(context,found) {
    const {body,activeStream}=context;
    if(this.stream!==activeStream||activeStream.finished)return;
    this.log('compaction_from_checkpoint',{from:found.from,source:found.source,later_items:found.later,chars:found.checkpoint.length});
    Object.assign(this.record,{key:this.key,thread:body.__bridge_thread,kind:'compaction',subagent:!!body.__bridge_subagent,structured:false,started:true,inflight:false,stop:null});this.save();
    this.stream.text(0,found.checkpoint);
    this.completeStream();
    this.releaseCompactedTurn();
  }
  // After a compaction in the middle of a turn, the desktop continues in a new
  // context window and never answers the old session's pending tool call, so
  // that Claude process waited until the bridge restarted.
  releaseCompactedTurn() {
    const turn=this.turnKey&&this.bridge.sessions.get(this.turnKey);
    if(turn?.child&&!turn.stream&&!turn.accepting)turn.cancel('compacted_mid_turn');
  }
  // The config holds the bridge token, which any local user could read from
  // the process list if it were passed inline.
  writeMcpConfig() {
    const file=path.join(this.bridge.stateDir,`${this.id}.mcp.json`);
    fs.writeFileSync(file,JSON.stringify({mcpServers:{chatgpt:{type:'http',url:`${this.bridge.url}/mcp/${this.id}`,headers:{Authorization:`Bearer ${this.bridge.token}`}}}}),{mode:0o600});
    return file;
  }
  // Claude writes the checkpoint a desktop compaction would ask for, on a fork
  // of the native session while the cache is still warm. The session itself
  // does not change. A turn after the cache has expired starts from the
  // checkpoint, and the desktop's compaction that follows gets the same one.
  async idleCompact(candidate) {
    const r=this.record;
    const skip=reason=>this.log('idle_compaction_skipped',{reason});
    if(this.child||this.stream||this.accepting||this.exiting||this.idleJob)return skip('busy');
    if(r.cacheAt!==candidate.cacheAt||!idleEligible(r,this.bridge.idle?.minTokens))return skip('session_changed');
    const read=file=>{try{return fs.readFileSync(path.join(this.bridge.stateDir,file),'utf8');}catch{return null;}};
    const model=this.bridge.models.get(r.model),prompt=read(`${this.id}.system.txt`),tools=r.toolSet?read(path.join('tool-sets',`${r.toolSet}.json`)):null;
    // An entry that names a full model id runs exactly that model.
    if(model&&!model.family)r.activeModel??=model.claude_model;
    if(!model||!r.activeModel||r.effort===undefined||!prompt||digest(prompt)!==r.instructions||!tools)return skip('session_settings_unknown');
    // The cache belongs to the replaced model, so a summary would cost a full write.
    if(model.slug!==r.model)return skip('model_replaced');
    if(runnerOf(model))return skip('runner_unsupported');
    // The plan rejects every request until its limit resets.
    const onKey=ranOnKey(this.bridge,r.auth);
    if(!onKey&&planBlockedUntil(this.bridge,model)>Date.now())return skip('plan_limit');
    if(onKey!==(this.bridge.auth.mode==='api_key'||!!limitKey(this.bridge,model)))return skip('credential_changed');
    const stop=r.stop;
    let finished;this.idleJob=new Promise(resolve=>{finished=resolve;});this.idleCancelled=false;
    const started=Date.now();
    try {
      this.tools=JSON.parse(tools);await this.setupMcp();
      const result=await this.runIdleCompaction(model,r);
      if(r!==this.record||r.cacheAt!==candidate.cacheAt||r.stop!==stop||r.inflight&&!stop||this.child)return skip('session_changed');
      r.idle={checkpoint:result.checkpoint,cacheAt:r.cacheAt,at:result.at,before:result.before,after:result.after,...(stop?{stopped:stop.reason}:{})};this.save();
      this.log('idle_compacted',{before:result.before,after:result.after,idle_minutes:Math.round((started-r.cacheAt)/60000),ms:Date.now()-started,...(stop?{stopped:stop.reason}:{}),...result.usage});
    } catch(error) {this.log('idle_compaction_failed',{message:error.message.slice(0,300)});}
    finally {this.idleJob=null;this.idleChild=null;this.lastUsed=Date.now();finished();}
  }
  // The request is the one a desktop compaction sends, so the checkpoint is
  // the same. Claude Code's own /compact keeps the latest messages beside its
  // summary, which the desktop's checkpoint cannot hold.
  runIdleCompaction(model,r) {
    if(this.idleCancelled)return Promise.reject(new Error('cancelled'));
    const systemFile=path.join(this.bridge.stateDir,`${this.id}.system.txt`);
    // The flags of a turn, so the request reads the session's cache.
    const args=[...claudeArgs(model.claude_model,r.effort,this.writeMcpConfig(),systemFile),'--disable-slash-commands','--resume',r.claudeId,'--fork-session'];
    // An alias is pinned to the model the session last ran, whose cache this reads.
    const {env,auth}=claudeEnv(this.bridge,model,r.activeModel);
    const child=startAgent(this.bridge,model,args,{cwd:this.bridge.claudeCwd,env,stdio:['pipe','pipe','pipe']});
    this.idleChild=child;
    return new Promise((resolve,reject)=>{
      let at=null,ok=false,problem='',stderr='',usage=null,message,text='';
      const timer=setTimeout(()=>{problem='timed out';host.stopClaude(child,'SIGTERM');},IDLE_COMPACT_TIMEOUT_MS);timer.unref();
      createInterface({input:child.stdout}).on('line',line=>{
        let m;try{m=JSON.parse(line);}catch{return;}
        if(m.type==='rate_limit_event'&&auth!=='api_key')this.notePlanUse(m.rate_limit_info,model);
        if(m.type==='system'&&m.subtype==='init') {
          if(m.model!==r.activeModel){problem=`Claude Code started ${m.model} instead of ${r.activeModel}.`;host.stopClaude(child,'SIGTERM');}
          // Claude Code sends the request, which reads the cache, right after init.
          at??=Date.now();
        }
        // Only the last message is the checkpoint. Claude Code sends each block of a message as its own event.
        if(m.type==='assistant'&&m.message?.model!=='<synthetic>') {
          if(m.message?.id!==message){message=m.message?.id;text='';}
          text+=(m.message?.content??[]).filter(c=>c.type==='text').map(c=>c.text).join('');
        }
        if(m.type==='result') {
          const models=Object.keys(m.modelUsage??{});
          if(models.some(x=>x!==r.activeModel&&!(r.ranModels??[]).includes(x)))problem=`Unexpected model usage: ${models.join(', ')}`;
          usage=usageSince(nativeUsage(m.modelUsage?.[r.activeModel]),usageBy(r)[r.activeModel]);
          if(auth==='api_key')this.spendOnKey(r.activeModel,usage);
          if(m.is_error)problem||=String(m.errors?.join(' ')||m.result||'Claude Code reported an error.');
          if(!m.is_error&&!text.trim())problem||='Claude returned an empty checkpoint.';
          ok=!m.is_error&&!problem;child.stdin.end();
        }
      });
      child.stderr.on('data',chunk=>{stderr=(stderr+chunk.toString()).slice(-2000);});
      child.on('error',error=>{clearTimeout(timer);reject(error);});
      child.on('close',(code,signal)=>{
        clearTimeout(timer);
        if(ok)resolve({checkpoint:text.trim(),at:at??Date.now(),before:r.contextTokens??null,after:Math.ceil(text.trim().length/4),usage});
        else reject(new Error(this.idleCancelled?'cancelled':problem||stderr.trim()||`Claude Code exited (${code??signal}) without a checkpoint.`));
      });
      child.stdin.on('error',()=>{});
      // A stopped turn gets the note a desktop compaction of it gets.
      const content=[...(r.stop?stoppedTurnNote([],r.stop):[]),{type:'text',text:COMPACTION_REQUEST}];
      child.stdin.write(JSON.stringify({type:'user',uuid:randomUUID(),client_composed:true,message:{role:'user',content},session_id:r.claudeId,parent_tool_use_id:null})+'\n');
    });
  }
  cancelIdle() {this.idleCancelled=true;if(this.idleChild)host.stopClaude(this.idleChild,'SIGTERM');}
  // A stopped compaction exits within a second or two; nothing waits on one for long.
  async stopIdle(reason) {
    const job=this.idleJob;if(!job)return;
    this.log('idle_compaction_cancelled',{reason});this.cancelIdle();
    await Promise.race([job,new Promise(resolve=>setTimeout(resolve,IDLE_CANCEL_WAIT_MS).unref())]);
  }
  takeResult(id) {const r=this.results.get(id);this.results.delete(id);this.pending.delete(id);return r;}
  // items are every output the desktop recorded for one call, in order.
  deliverResult(items) {
    const id=items[0].call_id;
    if(!this.nativeCalls.some(c=>c.id===id)) throw new Error(`Unknown tool result ${id}; cannot safely continue this tool cycle.`);
    if(this.record.delivered?.includes(id)) return;
    const result={content:items.flatMap(item=>mcpResult(item.output).content)};
    this.record.delivered ??= []; this.record.delivered.push(id);
    this.results.set(id,result);this.pending.get(id)?.();
    const problem=resultProblem(items.map(item=>item.output));
    this.log('tool_result',{call_id:id,...(items.length>1?{outputs:items.length}:{}),...(problem?{problem}:{})});
  }
  async accept(body,res,onComplete) {
    // The cache is warm while an idle compaction runs, so the turn resumes the
    // full conversation and the summary is not needed.
    await this.stopIdle('new_request');
    // A Stop and a quick resend reach the bridge while the stopped request is
    // still waiting for the previous turn's process to exit. That request ends
    // on its own once it sees the Stop, so the resend waits for it.
    while(this.accepting)await this.acceptance;
    this.accepting=true;
    let accepted;this.acceptance=new Promise(resolve=>{accepted=resolve;});
    this.lastUsed=Date.now();
    // The desktop can stop or disconnect while the request is still being set up.
    let gone=!!res.destroyed;const left=()=>{gone=true;};res.once('close',left);
    try {await this.acceptRequest(body,res,onComplete,()=>gone);}
    catch(error){if(this.stream?.res===res)this.fail(error.message);throw error;}
    finally {this.accepting=false;accepted();res.off('close',left);}
  }
  async acceptRequest(body,res,onComplete,gone) {
    if(this.exiting) await this.exiting;
    if(this.stream && !this.stream.finished) throw new Error('This conversation already has an active response.');
    this.stopping=false;this.resumeItems=null;this.otherAfterStop=null;this.truncate=null;
    // A killed process cannot restore an in-flight MCP promise. A stopped turn
    // resumes its native session. Anything else recovers from the host's
    // authoritative transcript in a new one, preserving observed tool results
    // rather than silently rerunning the old call.
    if(!this.child&&this.record.inflight)await this.resumeOrRecover(body);
    let superseded=null;
    if((this.record.started||this.child)&&!extendsHistory(body.input,this.record.history)) {
      superseded=this.supersededCalls(body.input);
      if(!superseded)await this.reset('history_branch_rebuilt',historyDifference(body.input,this.record.history,this.record.historyMarks));
    }
    const model=body.__bridge_model;
    // The desktop keeps one model for a turn. A different model while a
    // native process waits on a tool result restarts from the transcript.
    if(this.child&&this.record.model!==model.slug)await this.reset('model_changed');
    // Claude Code and a runner keep separate native sessions. A chat that moves
    // from one to the other starts again from the desktop's transcript.
    if(this.record.model&&(this.record.started||this.resumeItems)&&!sameRunner(this.bridge.models.get(this.record.model),model))await this.reset('runner_changed');
    // The first process to start an alias reports its version, which renames
    // the model. A process keeps the name it started with, or its next tool
    // result would look like changed instructions and rebuild the session.
    const label=()=>this.child&&this.label?this.label:labelFor(model,this.bridge.startedModels?.get(model.slug));
    // In picker mode the bridge runs Claude's searches itself, with the app's
    // ChatGPT sign-in from this request, kept in memory only.
    const searching=body.__bridge_search;
    if(searching)this.searchAuth={...searching,context:searchContext(body.input)};
    const webSearch=searching?'bridge':this.bridge.webSearch&&!body.__bridge_picker?'host':false;
    let name=label(),prompt=systemPrompt(body,{name,webSearch});
    if(this.child&&this.record.instructions!==digest(prompt)){await this.reset('instructions_changed');name=label();prompt=systemPrompt(body,{name,webSearch});}
    // Stop during host tool execution has no open model HTTP stream to abort.
    // A subsequent user message without results abandons that waiting cycle.
    // The desktop now records the stopped call as "aborted by user" and notes
    // the Stop with <turn_aborted>, so that note ends the cycle too.
    if(this.child&&!superseded&&(userStopped(newNotes(body.input,this.record.history))||!body.input.some(x=>isResult(x)&&this.nativeCalls.some(c=>c.id===x.call_id)&&!this.record.delivered?.includes(x.call_id))&&
      (body.input.some(x=>isIncoming(x)&&!this.pendingSeen.includes(inputKey(x)))||newNotes(body.input,this.record.history).length))) {
      this.cancel('tool_cycle_interrupted');await this.exiting;await this.resumeOrRecover(body);
    }
    // A turn keeps the credential it started with. At a plan limit it moves to
    // the API key, and the limit can reset long before the turn ends: on
    // December 24, 2026 one ran on the key for 100 minutes after the reset,
    // until the key had no credit. So a turn goes back to the plan with the
    // next tool results, as a stopped turn resumes. It leaves the key the same
    // way once the key's budget is spent, and the plan then says when it resets.
    if(this.child&&!superseded&&this.leavesKey(body)) {
      this.log(planLimited(this.bridge,this.runModel)?'limit_key_budget_spent':'plan_limit_reset',{model:model.slug});
      this.cancel(PLAN_RESET);await this.exiting;await this.resumeOrRecover(body);
    }
    const originalInput=body.input;
    await fitImages(originalInput,{log:(event,fields)=>this.log(event,fields)});
    const bounded=boundToolImages(originalInput,this.record.imageCutoff??0,this.record.userImageCutoff??0,Buffer.byteLength(JSON.stringify({...body,input:[]})));
    if((bounded.cutoff!==(this.record.imageCutoff??0)||bounded.userCutoff!==(this.record.userImageCutoff??0))&&(this.child||this.record.started||this.resumeItems))await this.reset('image_history_bounded');
    this.record.imageCutoff=bounded.cutoff;this.record.userImageCutoff=bounded.userCutoff;
    body={...body,input:bounded.input};
    // The app shows a failed HTTP request with its status and address, and tries
    // it five more times. As a failed response it shows the message alone.
    try{assertModelInputFits(body);}
    catch(error) {
      if(body.__bridge_compaction)throw error;
      this.log('request_too_large',{message:error.message});
      if(this.child)this.cancel('request_too_large');
      const stream=new ResponseStream(res,body.model??model.slug);stream.final=true;stream.fail(error.message);return;
    }
    // A new inference request with no new user message can be regeneration.
    // Exact transport retries have already been handled by the response cache.
    if(!this.child&&this.record.started&&!this.resumeItems&&!body.input.some(x=>isIncoming(x)&&!this.record.seen.includes(inputKey(x))))await this.reset('regeneration_rebuilt');
    const tools=[...normalizeTools(body.tools),...(searching?[WEB_RUN_TOOL]:[])];
    if(new Set(tools.map(t=>t.name)).size!==tools.length) throw new Error('Tool names collide after MCP name normalization.');
    this.tools=tools;
    if(tools.length&&!body.__bridge_compaction)this.record.toolSet=saveToolSet(this.bridge.stateDir,tools);
    this.sequential=body.parallel_tool_calls===false;
    // A chat title runs on the catalog's title model. The response names the
    // model the desktop asked for, so the desktop sees no change of model.
    const named=body.model??model.slug;
    this.stream=body.__bridge_compaction?new CompactionStream(res,this.bridge.token,named,body.__bridge_transcript):new ResponseStream(res,named);this.textIndices=[];this.narration.clear();this.usage={input_tokens:0,output_tokens:0,total_tokens:0};
    this.stream.onComplete=onComplete;this.stream.final=!!body.__bridge_final_errors;
    this.streamInput=originalInput;
    const activeStream=this.stream;
    const context=this.current={body,originalInput,model,name,prompt,activeStream};
    res.on('close',()=> {if(!activeStream.finished && this.stream===activeStream)this.cancel('Desktop cancelled or disconnected.');});
    if(gone()){this.cancel('Desktop cancelled or disconnected.');return;}
    if(this.child) {
      await this.mcp.sendToolListChanged().catch(()=>{});
      if(superseded) {
        const fresh=this.withNotes(body.input,body.input.filter(x=>isIncoming(x)&&!this.pendingSeen.includes(inputKey(x))),this.record.historyWithoutCalls);
        this.pendingSeen.push(...fresh.map(inputKey));
        await this.steer(fresh);
        if(this.stream!==activeStream)return;
        for(const call of superseded)this.supersede(call);
        return;
      }
      const results=body.input.filter(isResult).filter(x=>this.nativeCalls.some(c=>c.id===x.call_id));
      if(!results.length) throw new Error('Claude is waiting for a tool result, but the next request supplied none.');
      const fresh=this.withNotes(body.input,body.input.filter(x=>isIncoming(x)&&!this.pendingSeen.includes(inputKey(x))),this.record.history);
      if(fresh.length) {
        this.pendingSeen.push(...fresh.map(inputKey));
        await this.steer(fresh);
        // Stopped while the message waited: the results go to the resumed session.
        if(this.stream!==activeStream)return;
      } else {
        const slow=this.slow.note(this.nativeCalls.filter(c=>results.some(x=>x.call_id===c.id)&&!this.record.delivered?.includes(c.id)),this.activeModel);
        if(slow) {
          this.log('slow_note',{});
          await this.sendMidTurn([{type:'text',text:slow}]);
          if(this.stream!==activeStream)return;
        }
      }
      // Code mode's notify() records extra outputs for the same exec call.
      for(const id of new Set(results.map(x=>x.call_id)))this.deliverResult(results.filter(x=>x.call_id===id));
      // With parallel_tool_calls=false, calls from one Claude message are
      // relayed one per response. Claude waits on the held call's MCP result.
      const held=this.nativeCalls.find(c=>!c.emitted);
      if(held)this.emitCalls([held]);
      return;
    }
    await this.launch(context);
  }
  // Starts Claude Code for the request's turn.
  async launch(context) {
    const {body,originalInput,model,name,prompt,activeStream}=context;
    this.completionNudged=false;
    this.turnKey=body.__bridge_turn_key;
    // A fork that no longer fits the model's window, or whose session is gone,
    // is not tried again: the checkpoint is written from a replay of the
    // transcript that fits.
    let fork=body.__bridge_compaction&&!context.noFork&&!this.record.started&&body.__bridge_turn_key?await this.compactionFork(originalInput,body.__bridge_turn_key):null;
    if(fork?.reason){this.log('compaction_import',{reason:fork.reason});fork=null;}
    if(fork?.checkpoint)return this.answerFromCheckpoint(context,fork);
    if(fork){this.tools=fork.tools;this.log('compaction_fork',{from:fork.from,extra_items:fork.extra.length,cold:fork.cold,stopped:fork.stopped?.reason??null,...(fork.idle?{idle_summary:true}:{})});}
    if(!body.__bridge_compaction&&(this.compactFirst(context)||this.compactBeforeRebuild(context)))return;
    delete this.record.lost;
    await this.setupMcp();
    const users=body.input.filter(isIncoming);
    const key=inputKey;
    const fresh=users.filter(x=>!this.record.seen.includes(key(x)));
    let input;
    if(fork) {
      input=[...(fork.stopped?stoppedTurnNote(fork.extra,fork.stopped):[]),...(fork.extra.length?userInput(fork.extra,{replay:true,prefix:false}):[]),{type:'text',text:COMPACTION_REQUEST}];
    } else if(this.resumeItems&&this.otherAfterStop) {
      const {before,after}=this.otherAfterStop;const stopped=new Set(before);
      input=[...resumeAfterStop(this.resumeItems.filter(x=>stopped.has(x)),this.record.stop,{more:true}),{type:'text',text:OTHER_MODEL_NOTE},...userInput(after,{replay:true,prefix:false}),...replayImageNote(after,{otherModel:true})];
    } else if(this.resumeItems) {
      input=resumeAfterStop(this.resumeItems,this.record.stop);
    } else if(this.record.started) {
      if(!fresh.length) throw new Error('No new user input. Replaying a completed request would duplicate the turn.');
      const other=otherModelTurns(body.input,this.record.history);
      if(other)this.log('other_model_turns',{items:other.length});
      input=other?[{type:'text',text:OTHER_MODEL_NOTE},...userInput(other,{replay:true,prefix:false}),...replayImageNote(other,{otherModel:true})]:userInput(this.withNotes(body.input,fresh,this.record.history),{prefix:false});
    } else {
      // A compacted context is history too, even when the compaction kept only
      // the user's messages.
      const replay=body.input.some(x=>x.role==='assistant'||isCallResult(x)||['function_call','custom_tool_call'].includes(x.type)&&!isHostCall(x)||isCheckpoint(x));
      const maxBytes=runnerOf(model)?.replay_bytes;
      const fitted=!replay?{items:body.input}:maxBytes?fitReplayBytes(body.input,maxBytes):fitReplay(body.input);
      input=[...userInput(fitted.items,{replay}),...(replay?replayImageNote(fitted.items):[])];
      if(replay)this.log('history_import',{reason:'new_or_compacted_context',...(fitted.outputs||fitted.dropped?{estimate:fitted.before,fitted:fitted.after,outputs_left_out:fitted.outputs,items_left_out:fitted.dropped}:{}),...(fitted.bytes!==undefined?{bytes:fitted.bytes}:{})});
    }
    // A message the desktop resent mid-response is a mid-turn message, which gets no time note.
    const steered=!fork&&this.resumeItems&&!this.otherAfterStop&&resampledSteer(this.resumeItems,this.record.stop?.reason);
    // A goal continuation names update_goal, which code mode runs only inside exec.
    if(!body.__bridge_compaction)input=[...input,...goalToolNote(body.input,body.tools)];
    if(!body.__bridge_compaction&&!steered&&userTurn(body.input))input=[...input,timeNote(Date.now(),this.record.lastReplyAt)];
    this.pendingSeen=[...new Set([...this.record.seen,...users.map(key)])];
    // A fork keeps the session's model and effort: changing either misses the cache.
    const runModel=fork?.model??model;
    const effort=fork?fork.effort:effortFor(runModel,body.reasoning?.effort);
    // Switching Claude models between turns resumes the same native session
    // on the new model. Its first request cannot reuse the old model's cache.
    const previous=this.record.model;
    if(!fork&&(this.record.started||this.resumeItems)&&previous&&previous!==runModel.slug)this.log('model_switched',{from:previous,to:runModel.slug});
    const systemFile=path.join(this.bridge.stateDir,`${this.id}.system.txt`);
    fs.writeFileSync(systemFile,fork?.prompt??prompt,{mode:0o600});
    const mcpFile=this.writeMcpConfig();
    // Once per bridge run for each distinct prompt.
    const promptKey=digest(fork?.prompt??prompt);
    if(!this.bridge.loudSeen?.has(promptKey)){
      (this.bridge.loudSeen??=new Set()).add(promptKey);
      const loud=loudLines(fork?.prompt??prompt);
      if(loud.length)this.log('prompt_loud',{count:loud.length,lines:loud.slice(0,5)});
    }
    this.record.instructions=promptKey;this.record.effort=effort;this.record.model=runModel.slug;
    this.schema=outputSchema(body);
    // Claude Code 2.1.300 resumes at a given entry and drops what follows. It
    // refuses when the dropped part holds anything but the named turn, such as
    // a queued message or another turn.
    const truncate=this.truncate;this.truncate=null;
    // Once Claude Code has reported the model an alias starts, the other
    // internal model choices are pinned to it, so one model does all the work.
    // A fork that reads a warm cache runs the exact model that wrote it.
    const warm=fork&&!fork.cold?fork.activeModel:null;
    const {env,auth}=claudeEnv(this.bridge,runModel,warm??this.bridge.resolvedModels.get(runModel.slug)??(runModel.family?null:runModel.claude_model),warm?null:runModel.family);
    // A checkpoint written while the thread was idle replaces the conversation
    // only once the cache it was written from has expired. Until then the
    // full conversation costs no more to resume. Another model or credential
    // cannot read that cache, so its turn starts from the checkpoint at once: a chat that
    // changed model 55 minutes after its summary wrote 270k tokens again.
    const idle=!fork&&this.record.idle;let fromCheckpoint=false;
    if(idle) {
      delete this.record.idle;
      // An alias that moved to a new release is another model too.
      const now=this.bridge.resolvedModels.get(runModel.slug);
      const cacheLost=previous&&previous!==runModel.slug||now&&this.record.activeModel&&now!==this.record.activeModel?'model':ranOnKey(this.bridge,this.record.auth)!==(auth==='api_key')?'credential':null;
      // A stopped turn resumes after a checkpoint written where it stopped.
      const stoppedHere=!!this.resumeItems&&!!this.record.stop?.cacheAt&&this.record.stop.cacheAt===idle.cacheAt&&!!idle.checkpoint;
      const reason=this.resumeItems&&!stoppedHere||truncate||!this.record.started||idle.cacheAt!==this.record.cacheAt?'session_changed':!cacheLost&&Date.now()-idle.at<=CACHE_TTL_MS?'cache_warm':null;
      // compact_first_ignored: the desktop answered the call from compactFirst without compacting.
      const used=()=>this.log('idle_compaction_used',{before:idle.before,after:idle.after,idle_minutes:Math.round((Date.now()-idle.cacheAt)/60000),...(cacheLost?{cache_lost:cacheLost}:{}),...(idle.checkpoint?{}:{summary:'claude_code'}),...(stoppedHere?{stopped:this.record.stop.reason}:{}),...(body.__bridge_checkpoint_asked?{compact_first_ignored:true}:{})});
      if(reason)this.log('idle_compaction_discarded',{reason});
      else if(!idle.checkpoint) {
        // A summary from Claude Code's /compact, written before 0.3.35: the
        // turn resumes it, and the desktop's transcript still holds what it
        // replaced, which the reported size counts.
        this.record.claudeId=idle.claudeId;this.record.turnEnd=null;
        this.record.summarized=(this.record.summarized??0)+Math.max(0,(idle.before??0)-(idle.after??0));
        used();
      } else {
        // The turn runs in a new native session that starts from the
        // checkpoint. The desktop's transcript still holds everything the
        // checkpoint replaced, so the desktop is told it is full and compacts
        // at its next request, and that compaction gets the same checkpoint.
        // The desktop then shows the compaction, and its count of the chat
        // and Claude's agree again.
        fromCheckpoint=true;
        this.record.compactDue={history:this.record.history,checkpoint:idle.checkpoint};
        this.record.claudeId=randomUUID();this.record.turnEnd=null;this.record.ranModels=[];this.record.nativeUsageBy={};delete this.record.nativeUsage;
        input=[{type:'text',text:checkpointPrompt(idle.checkpoint)},...input];
        used();
      }
    }
    const args=[...claudeArgs(runModel.claude_model,effort,mcpFile,systemFile),'--include-partial-messages','--disable-slash-commands',
      ...(this.schema?['--json-schema',JSON.stringify(this.schema)]:[]),
      ...(fork?['--resume',fork.claudeId,'--fork-session']:[(this.record.started||this.resumeItems)&&!fromCheckpoint?'--resume':'--session-id',this.record.claudeId]),
      ...(truncate?['--resume-session-at',truncate.at,'--resume-drops-turn',truncate.prompt]:[])];
    // Nothing reads a fork's cache afterwards. Once the session's own cache
    // has expired, writing one costs twice the plain input price for the whole
    // conversation, 441k tokens in one compaction of an idle thread.
    // A checkpoint written from a replay runs in a session of its own that
    // has one request.
    // A guess at the user's next message runs once.
    if(fork?.cold||body.__bridge_compaction&&!fork||body.__bridge_prediction)env.DISABLE_PROMPT_CACHING='1';
    if(this.stream!==activeStream)return;
    // Claude Code carries a session's usage totals across --resume and forks,
    // so models the session ran on before are expected in them.
    if(fork){this.record.ranModels=[...new Set([...(this.record.ranModels??[]),...fork.ranModels])];this.record.nativeUsageBy=fork.usage;}
    this.runModel=runModel;this.activeModel=null;this.label=name;this.auth=auth;
    // The tools in full, for an agent that keeps their descriptions out of its prompt.
    if(runnerOf(runModel)){env.BRIDGE_RUNNER_TOOLS=path.join(this.bridge.stateDir,`${this.id}.runner-tools.json`);fs.writeFileSync(env.BRIDGE_RUNNER_TOOLS,JSON.stringify(this.tools.map(({name,description,inputSchema})=>({name,description,inputSchema}))),{mode:0o600});}
    this.child=startAgent(this.bridge,runModel,args,{cwd:this.bridge.claudeCwd,env,stdio:['pipe','pipe','pipe']});
    this.stopping=false;
    const child=this.child;this.stderr='';this.nativeCalls=[];this.slow.reset();this.ready=false;this.forked=!!fork;
    this.steers.clear();this.ack=null;this.deferredStop=null;this.lastAssistant=null;this.apiError=null;this.refusal=null;this.truncating=!!truncate;this.apiStarted=false;this.apiContext=null;this.planLimit=null;this.limitError=null;this.limitRetry=false;this.titleStalled=false;this.forkTooLong=false;
    // Where a withdrawn turn returns to: the end of the last completed turn.
    // A truncating resume keeps the same point.
    if(!truncate)this.record.settled=!fork&&this.record.started&&!this.record.inflight&&this.record.turnEnd?{history:this.record.history,at:this.record.turnEnd}:null;
    // Claude Code keeps the uuid of a stream-json message as its transcript entry's uuid.
    const promptId=randomUUID();this.record.prompt=fork?null:promptId;
    // Until a response completes, the native session has seen this request's input.
    if(!fork){this.record.history=historyStamp(originalInput);this.record.historyMarks=historyMarks(originalInput);this.record.historyWithoutCalls=null;}
    Object.assign(this.record,{key:this.key,thread:body.__bridge_thread,kind:body.__bridge_compaction?'compaction':body.__bridge_kind,subagent:!!body.__bridge_subagent,structured:!!this.schema,...(body.__bridge_prediction?{prediction:true}:{})});
    // Whether Claude has started any reply in this turn, across the runs that resume it.
    if(!fork&&!this.resumeItems)this.record.answered=false;
    this.record.delivered=[];this.record.stop=null;this.record.inflight=true;this.save();
    this.log('claude_start',{model:runModel.slug,claude_model:runModel.claude_model,resume:!!(this.record.started||this.resumeItems)&&!fromCheckpoint,effort,auth,...(fromCheckpoint?{from_checkpoint:true}:{})});
    child.stderr.on('data',chunk=>{this.stderr=(this.stderr+chunk.toString()).slice(-4000);});
    createInterface({input:child.stdout}).on('line',line=>{
      try{this.onEvent(JSON.parse(line));}catch(error){this.fail(error.message);}
    });
    child.on('error',e=>this.fail(e.code==='ENOENT'?'Claude Code was not found. Install it from https://code.claude.com/docs/en/setup, run claude once to sign in, then send your message again.':e.message));
    this.childDone=new Promise(resolve=>child.once('close',(code,signal)=>{
      if(this.child===child)this.child=null;
      // Claude Code no longer has the native session: this request rebuilds.
      const lost=NO_SESSION.test(this.refusal??'')&&!this.ready&&!this.stopping&&this.stream===activeStream&&!activeStream.finished;
      // Claude Code refused to drop the withdrawn turn, or ended before init:
      // this request rebuilds instead.
      const refused=!lost&&!!truncate&&!this.ready&&!this.stopping&&this.stream===activeStream&&!activeStream.finished;
      // The stream is the latest request's, which a tool result may have started.
      const limited=this.limitRetry&&!this.stopping&&!!this.stream&&!this.stream.finished;
      // A title request the bridge stopped because no reply had started.
      const stalled=this.titleStalled&&this.stream===activeStream&&!activeStream.finished;
      // A compaction fork that did not fit the model's window.
      const tooLong=this.forkTooLong&&!this.stopping&&this.stream===activeStream&&!activeStream.finished;
      if(refused)this.log('withdrawn_turn_refused',{code,signal,message:(this.refusal||this.stderr).slice(0,300)});
      else if(limited)this.log('plan_limit_retry',{model:this.runModel.slug});
      else if(stalled||tooLong||lost);
      else if(this.stream&&!this.stream.finished)this.fail(`${runnerOf(this.runModel)?.label??'Claude Code'} exited before completion (${code??signal}). ${this.stderr}`);
      // Claude Code exited on its own while the host ran a tool: 2 of 3 turns
      // cut off by a restart in the separate-window bridge's log, where the
      // restart signalled Claude Code 2.5 s before the bridge. It records the
      // waiting call as failed.
      else if(!this.stopping&&this.ready&&this.record.inflight&&this.nativeCalls.some(c=>c.emitted&&!c.tool.local&&!this.record.delivered?.includes(c.id)))this.saveStop(CLAUDE_EXITED);
      // An exit that is not clean also says whether the bridge asked for it and how Claude Code's stderr ended.
      this.log('claude_exit',{code,signal,...(code||signal?{stopping:!!this.stopping,...(this.stderr.trim()?{stderr:this.stderr.trim().slice(-300)}:{})}:{})});
      this.exiting=null;this.lastUsed=Date.now();resolve();
      if(refused)this.relaunch(context);
      if(lost){context.noFork=true;this.relaunch(context,'native_session_missing');}
      if(limited)this.resumeOnApiKey();
      if(stalled)this.relaunch(context,'title_retry');
      if(tooLong){context.noFork=true;this.relaunch(context,'compaction_too_long');}
    }));
    // The app waits 30 s for a chat's title and then keeps a title cut from
    // the first message. On November 20, 2026 two title requests in a row got
    // no reply from Haiku in that time: Claude Code had sent each request at
    // once and reported no error or retry, and Haiku answered other requests
    // in 3 s that hour. A title request has no history, so one with no reply
    // yet is started again, once. The wait starts at init, when Claude Code
    // sends the request: a slow start is not a stalled reply.
    this.onReady=null;
    if(body.__bridge_title&&!context.titleRetried&&this.bridge.titleStallMs>0)this.onReady=()=>{
      const timer=setTimeout(()=>{
        if(this.child!==child||this.apiStarted||this.stopping||this.stream!==activeStream||activeStream.finished)return;
        this.log('title_stalled',{waited_ms:this.bridge.titleStallMs,model:runModel.slug});
        context.titleRetried=true;this.titleStalled=true;this.stopChild('SIGTERM');
      },this.bridge.titleStallMs);timer.unref();
      this.childDone.finally(()=>clearTimeout(timer));
    };
    child.stdin.on('error',e=>this.fail(`Claude input closed: ${e.message}`));
    // Claude Code otherwise reads an @/path in the last text block of a message
    // and gives the file to the model, with its own tools off and without the
    // app's approval. A user's turn ends with the time note, so it was not read
    // there. A message from another agent, a timer or a rebuilt transcript can
    // end the prompt, and on Claude Code 2.1.321 a path in one was read.
    // client_composed delivers the text as written.
    child.stdin.write(JSON.stringify({type:'user',uuid:promptId,client_composed:true,message:{role:'user',content:mergeText(asPrompt(input))},session_id:this.record.claudeId,parent_tool_use_id:null})+'\n');
  }
  async relaunch(context,reason='interrupted_turn_recovery') {
    const {imageCutoff,userImageCutoff,toolSet}=this.record;
    try {
      await this.reset(reason);
      Object.assign(this.record,{imageCutoff,userImageCutoff,toolSet,...(reason==='native_session_missing'?{lost:true}:{})});this.save();
      if(this.stream===context.activeStream&&!context.activeStream.finished)await this.launch(context);
    } catch(error){if(this.stream===context.activeStream)this.fail(error.message);}
  }
  // The turn that met a plan limit resumes on the API key, in the same response.
  async resumeOnApiKey() {
    const context=this.current;
    try {
      await this.resumeOrRecover({...context.body,input:context.originalInput});
      if(this.stream===context.activeStream&&!context.activeStream.finished)await this.launch(context);
    } catch(error){if(this.stream===context.activeStream)this.fail(error.message);}
  }
  onEvent(msg) {
    if(this.stopping) {
      // A turn stopped before init: Claude Code has now recorded its input.
      if(this.deferredStop&&msg.type==='system'&&msg.subtype==='init') {
        const {reason}=this.deferredStop;this.deferredStop=null;this.ready=true;
        this.saveStop(reason);this.log('stopped_at_init',{reason});this.stopChild('SIGINT');
      }
      return;
    }
    if(msg.type==='command_lifecycle') {
      if(msg.state==='queued')this.queued.get(msg.command_uuid)?.release();
      // Claude Code records a queued message once it adds it to the conversation.
      if(msg.state==='started')this.steers.delete(msg.command_uuid);
      return;
    }
    // Claude Code refuses a truncating resume, and one of a session it no
    // longer has, before init.
    if(msg.type==='result'&&msg.is_error&&!this.ready) {
      const said=String(msg.errors?.join(' ')||msg.result||'');
      if(this.truncating||NO_SESSION.test(said)){this.refusal=said;this.child?.stdin.end();return;}
    }
    if(['assistant','stream_event','result'].includes(msg.type)&&!(msg.type==='result'&&msg.queued_turn_count>0)&&(!this.stream||this.stream.finished)) {
      this.fail('Claude advanced without an active desktop response. Recovering from the desktop transcript on the next request.');
      return;
    }
    if(msg.type==='system'&&msg.subtype==='init') {
      if(!startedModelMatches(this.runModel,msg.model))throw new Error(`Claude Code started ${msg.model} for ${this.runModel.display_name} (${this.runModel.claude_model}). The bridge does not switch models silently.`);
      this.activeModel=msg.model;
      if(!this.forked){this.bridge.resolvedModels.set(this.runModel.slug,msg.model);this.bridge.modelStarted?.(this.runModel.slug,msg.model);}
      const host=msg.mcp_servers?.find(x=>x.name==='chatgpt');
      if(this.tools.length && host?.status!=='connected')throw new Error('Claude could not connect to the desktop tool relay.');
      // Claude Code reports init only after it has recorded the turn's input.
      this.ready=!this.forked;
      this.log('claude_ready',{model:msg.model,tools:msg.tools});
      const armed=this.onReady;this.onReady=null;armed?.();
    }
    if(msg.type==='assistant') {
      if(msg.message.model!=='<synthetic>'&&msg.message.model!==this.activeModel)throw modelChanged(msg.message.model,this.activeModel);
      // Claude Code reports an API error as a synthetic message with the error's kind.
      if(msg.message.model==='<synthetic>'&&msg.error) {
        this.apiError=msg.error;
        if(PLAN_LIMIT_ERRORS.has(msg.api_error)){this.planLimit=msg.api_error_params?.rate_limit_info??{};this.limitError=msg.api_error;}
      }
      else if(msg.uuid){this.lastAssistant=msg.uuid;this.record.answered=true;}
      for(const c of msg.message.content??[])if(c.type==='tool_use') {
        if(this.schema&&c.name==='StructuredOutput')continue;
        const name=c.name.replace(/^mcp__chatgpt__/, '');const tool=this.tools.find(t=>t.name===name);
        // Claude Code itself answers an unknown tool with an error result and the
        // model retries, so a hallucinated name must not end the turn.
        if(!tool){this.log('unknown_tool',{name:c.name});continue;}
        // A compaction fork lists the session's tools only so the cache matches. Nothing runs.
        const compacting=this.stream instanceof CompactionStream;
        const problem=!compacting&&cardProblem(tool,c.input);
        this.nativeCalls.push({id:c.id,args:c.input,tool,emitted:compacting||!!problem||!!tool.local,message:this.messageCount});
        if(compacting) {
          this.results.set(c.id,{isError:true,content:[{type:'text',text:'Not run: the host is compacting this conversation. Reply only with the checkpoint.'}]});
          this.log('compaction_tool_refused',{name:tool.originalName});
        } else if(problem) {
          this.results.set(c.id,{isError:true,content:[{type:'text',text:'Not shown to the user: '+problem}]});
          this.log('question_card_refused',{questions:c.input?.questions?.length,longest:Math.max(0,...(c.input?.questions??[]).map(q=>String(q?.title??'').length))});
        }
        for(const wake of this.callWaiters)wake();
      }
    }
    if(msg.type==='stream_event') {
      const e=msg.event;
      if(e.type==='content_block_start')this.record.answered=true;
      if(e.type==='message_start') {
        this.apiStarted=true;
        this.messageCount=(this.messageCount??0)+1;
        this.currentText=null;this.stopReason=null;this.responseText='';if(this.ack)this.ack.thinking='';this.thoughts=new Map();
        // Only the last message of a compaction is the checkpoint.
        if(this.stream instanceof CompactionStream)this.stream.summary='';
        // The API reads or writes the prompt cache as the request starts.
        this.cacheAt=Date.now();
        const u=e.message.usage??{};
        this.usage.input_tokens=(u.input_tokens??0)+(u.cache_read_input_tokens??0)+(u.cache_creation_input_tokens??0);
        this.usage.input_tokens_details={cached_tokens:u.cache_read_input_tokens??0};
        // The size of the latest request, which a later response of the turn does not reset.
        this.apiContext={input:this.usage.input_tokens,output:0};
        // One line for each request Claude Code sends to the API: the time to
        // the first token as Claude Code measured it, and what the request
        // read from and wrote to the prompt cache. cache_write_5m is the part
        // written with the 5-minute lifetime, which the bridge does not expect.
        const short=u.cache_creation?.ephemeral_5m_input_tokens??0;
        this.outputPaid=0;
        if(this.auth==='api_key')this.spendOnKey(this.activeModel,{input:u.input_tokens,cache_read:u.cache_read_input_tokens,cache_write:u.cache_creation_input_tokens,cache_write_5m:short});
        // A runner can report a request's usage when its response ends (bridge_usage).
        if(!e.message.bridge_runner)this.log('api_request',{model:this.activeModel,auth:this.auth,ttft_ms:msg.ttft_ms,input:u.input_tokens??0,cache_read:u.cache_read_input_tokens??0,cache_write:u.cache_creation_input_tokens??0,...(short?{cache_write_5m:short}:{})});
      }
      if(e.type==='content_block_start'&&e.content_block.type==='text') {
        this.currentText=this.stream.startText();this.textIndices.push(this.currentText);
        if(e.content_block.text){this.stream.text(this.currentText,e.content_block.text);this.responseText+=e.content_block.text;}
      }
      if(e.type==='content_block_delta'&&e.delta.type==='thinking_delta'&&this.ack)this.ack.thinking+=e.delta.thinking;
      if(e.type==='content_block_start'&&e.content_block.type==='thinking')this.thoughts?.set(e.index,{text:e.content_block.thinking??'',signature:e.content_block.signature??''});
      if(e.type==='content_block_delta'&&e.delta.type==='thinking_delta'){const t=this.thoughts?.get(e.index);if(t)t.text+=e.delta.thinking;}
      if(e.type==='content_block_delta'&&e.delta.type==='signature_delta'){const t=this.thoughts?.get(e.index);if(t)t.signature+=e.delta.signature;}
      if(e.type==='content_block_stop') {
        // Prose Claude wrote in its thinking reaches us only as the API's
        // summary of it. Claude Code shows that summary, so the desktop shows
        // it as progress commentary. A checkpoint gets only the summary Claude
        // writes.
        const t=this.thoughts?.get(e.index);this.thoughts?.delete(e.index);const said=t?.text.trim();
        if(said&&!(this.stream instanceof CompactionStream)&&thinkingKind(t.signature)==='narration') {
          const i=this.stream.startText();this.stream.text(i,said);this.textIndices.push(i);this.narration.add(i);this.currentText=null;
          this.log('narration_shown',{chars:said.length});
        }
      }
      if(e.type==='content_block_delta'&&e.delta.type==='text_delta') {
        if(this.currentText==null){this.currentText=this.stream.startText();this.textIndices.push(this.currentText);}
        this.stream.text(this.currentText,e.delta.text);this.responseText+=e.delta.text;
      }
      if(e.type==='message_delta') {this.stopReason=e.delta.stop_reason;this.usage.output_tokens=e.usage?.output_tokens??0;if(this.apiContext)this.apiContext.output=this.usage.output_tokens;
        // The count is of the whole message so far, so a second one adds only what is new.
        if(this.auth==='api_key'){this.spendOnKey(this.activeModel,{output:this.usage.output_tokens-(this.outputPaid??0),prompt:this.apiContext?.input});this.outputPaid=this.usage.output_tokens;}
        const u=e.bridge_usage;
        if(u) {
          this.usage.input_tokens=(u.input_tokens??0)+(u.cache_read_input_tokens??0);this.usage.input_tokens_details={cached_tokens:u.cache_read_input_tokens??0};
          this.log('api_request',{model:this.activeModel,auth:this.auth,input:u.input_tokens??0,cache_read:u.cache_read_input_tokens??0,cache_write:0});
        }
      }
      if(e.type==='message_stop') {
        const calls=this.nativeCalls.filter(x=>!x.emitted);
        // A search the bridge runs is a tool call too, though not the host's.
        const acting=calls.length||this.nativeCalls.some(x=>x.tool.local&&x.message===this.messageCount);
        // Opus sometimes answers a mid-turn message only in thinking, which the
        // desktop never shows. A short thought before the next tool call is that
        // answer, so it is shown as commentary.
        if(this.ack&&acting&&!this.textIndices.length) {
          const said=this.ack.thinking.trim();
          if(said&&said.length<=ACK_THINKING_MAX){const i=this.stream.startText();this.stream.text(i,said);this.textIndices.push(i);this.log('steering_ack_from_thinking',{chars:said.length});}
          else this.log('steering_unanswered',{thinking_chars:said.length});
        }
        if(this.ack&&(acting||this.textIndices.length))this.ack=null;
        // Under a JSON schema, only the validated structured value is the answer.
        for(const i of this.textIndices)this.stream.finishText(i,!this.narration.has(i)&&!calls.length&&this.stopReason!=='tool_use'&&!this.schema);
        this.textIndices=[];this.narration.clear();
        for(const c of this.nativeCalls)if(c.tool.local&&!c.done&&!this.results.has(c.id))this.showSearch(c);
        if(calls.length)this.emitCalls(this.sequential?calls.slice(0,1):calls);
      }
    }
    if(msg.type==='result') {
      // Answers were already checked message by message. Other usage would be
      // Claude Code background work, which the pins above normally prevent.
      const ranBefore=!!this.record.ranModels?.includes(this.activeModel);
      const others=Object.keys(msg.modelUsage??{}).filter(x=>x!==this.activeModel&&!this.record.ranModels?.includes(x));
      if(others.length)this.log('other_model_usage',{models:others});
      if(this.activeModel)this.record.ranModels=[...new Set([...(this.record.ranModels??[]),this.activeModel])];
      if(msg.is_error) {
        // An API error (an overload, a usage limit, an expired login) rebuilt
        // the session 7 times in the separate-window bridge's log from
        // September 24 to October 6, 2026. Claude Code keeps the turn's input
        // and its queued messages and leaves the error message out of the next
        // request, so the turn resumes instead.
        if(this.ready&&this.record.inflight&&!(this.stream instanceof CompactionStream)&&(msg.api_error_status!=null||this.apiError))
          this.saveStop(API_FAILED,{unseen:[...this.steers.values()].flat(),replied:false,status:msg.api_error_status??null});
        const said=msg.result||msg.errors?.join('\n')||`Claude failed: ${msg.subtype}`;
        // The session and the checkpoint request together no longer fit the
        // model's window. Claude Code answers at once, before any request.
        if(this.forked&&this.stream instanceof CompactionStream&&/prompt is too long/i.test(said)) {
          this.forkTooLong=true;
          const child=this.child;this.exiting=this.childDone;child.stdin.end();this.reap(child);
          return;
        }
        if(this.planLimit&&this.auth!=='api_key'&&this.continueAtLimit(said))return;
        const until=this.bridge.planLimits.get(this.runModel.claude_model)??0;
        if(NO_CREDIT.test(said)&&this.auth==='api_key'&&this.bridge.auth.mode!=='api_key'&&until>Date.now()) {
          this.log('limit_key_no_credit',{model:this.runModel.slug,until:new Date(until).toISOString()});
          throw new Error(noCreditNote(this.runModel,until,said));
        }
        if(isSafetyFlag(said)&&!(this.stream instanceof CompactionStream)) {
          this.log('safety_flag',{model:this.runModel.slug});
          throw new Error(safetyFlagNote(this.runModel,this.bridge.models,said));
        }
        throw new Error(said);
      }
      if(msg.permission_denials?.length)throw new Error('Claude tool relay permission denied.');
      if(msg.queued_turn_count>0){this.log('queued_user_turn',{count:msg.queued_turn_count});return;}
      // Claude ended the turn on the browser tool's completion line alone, so
      // the user has no reply. Claude Code takes the note as the next turn in
      // the same process, and the desktop's response stays open for it.
      if(!this.completionNudged&&!runnerOf(this.runModel)&&!this.schema&&this.stream&&!this.stream.finished&&!(this.stream instanceof CompactionStream)&&this.stopReason==='end_turn'&&COMPLETION_ONLY.test(this.responseText??'')&&this.child?.stdin.writable) {
        this.completionNudged=true;this.log('completion_line_continued',{});
        this.child.stdin.write(JSON.stringify({type:'user',uuid:randomUUID(),client_composed:true,message:{role:'user',content:[{type:'text',text:COMPLETION_CONTINUE_NOTE}]},session_id:this.record.claudeId,parent_tool_use_id:null})+'\n');
        return;
      }
      if(this.schema) {
        if(msg.structured_output===undefined)throw new Error('Claude did not return the requested structured output.');
        const i=this.stream.startText();this.stream.text(i,JSON.stringify(msg.structured_output));this.stream.finishText(i,true);
      }
      // What this turn used: a resumed session reports its usage since it began,
      // for each model that ran.
      const total=nativeUsage(msg.modelUsage?.[this.activeModel]);
      const totals=usageBy(this.record);
      const used=usageSince(total,totals[this.activeModel]??(ranBefore?null:ZERO_USAGE));
      this.record.started=true;this.record.inflight=false;this.record.seen=this.pendingSeen;this.record.turnEnd=this.lastAssistant;this.record.auth=this.auth;
      this.record.contextTokens=this.usage.input_tokens+this.usage.output_tokens;this.record.cacheAt=this.cacheAt??Date.now();
      // An idle compaction runs this model again, so it reads this turn's cache.
      this.record.activeModel=this.activeModel;this.record.nativeUsageBy={...totals,...(total?{[this.activeModel]:total}:{})};delete this.record.nativeUsage;this.save();
      this.bridge.idle?.note(this);this.log('turn_complete',{model:this.activeModel,context_window:msg.modelUsage?.[this.activeModel]?.contextWindow,...(Object.keys(used).length?{usage:used}:{})});
      const compacted=this.stream instanceof CompactionStream&&!!this.stream.summary.trim();
      this.completeStream();
      if(compacted)this.releaseCompactedTurn();
      const child=this.child;
      if(child){this.exiting=this.childDone;child.stdin.end();this.reap(child);}
    }
    // Claude Code 2.1.321 names the HTTP status error_status and the kind of error in error.
    if(msg.type==='system'&&msg.subtype==='api_retry'){
      const line={attempt:msg.attempt,max:msg.max_retries,status:msg.error_status??null,error:typeof msg.error==='string'?msg.error.slice(0,40):undefined,delay_ms:msg.retry_delay_ms};
      // Without a status the connection itself failed, and the cause is in the transcript.
      if(line.status!==null)this.log('upstream_retry',line);
      else retryCause(msg,this.bridge.claudeCwd).then(cause=>this.log('upstream_retry',{...line,...cause}));
    }
    // A runner asked its agent to go on, or left the middle of a message out.
    if(msg.type==='system'&&msg.subtype==='runner_continue')this.log('runner_continue',{reason:msg.reason});
    if(msg.type==='system'&&msg.subtype==='runner_input_cut')this.log('runner_input_cut',{bytes:msg.bytes,left_out:msg.left_out});
    if(msg.type==='rate_limit_event'&&this.auth!=='api_key')this.notePlanUse(msg.rate_limit_info);
  }
  // A plan limit (session, weekly, per model, or a used-up model allowance).
  // With limitApiKeyCommand set, the model runs on that key until the limit
  // resets, and this turn resumes there once Claude Code exits. A model the
  // key cannot run stops with a note, and continues on the plan after the reset.
  continueAtLimit(said) {
    const until=notePlanBlock(this.bridge,this.runModel,this.planLimit);
    if(!this.bridge.auth.limitKey)return false;
    const detail={model:this.runModel.slug,limit:this.planLimit.rateLimitType??null,error:this.limitError,until:new Date(until).toISOString()};
    if(this.runModel.api_key===false) {
      this.log('plan_limit_stop',detail);
      throw new Error(planLimitNote(this.runModel,this.bridge.models,this.planLimit,said));
    }
    const budget=this.bridge.keyBudget;
    if(budget?.used()) {
      this.log('limit_key_budget_stop',{...detail,spent_usd:Math.round(budget.spent()*100)/100,budget_usd:budget.limit});
      throw new Error(keyBudgetNote(this.runModel,until,budget,said));
    }
    if(!this.bridge.auth.limitKey())return false;
    this.bridge.planLimits.set(this.runModel.claude_model,until);
    this.log('plan_limit',detail);
    this.limitRetry=true;
    const child=this.child;this.exiting=this.childDone;child.stdin.end();this.reap(child);
    return true;
  }
  // Adds one request's price to what the key has cost. In API key mode the
  // whole bridge runs on a key, and no budget applies.
  spendOnKey(model,usage) {if(this.bridge.auth.mode!=='api_key')this.bridge.keyBudget?.add(model,usage);}
  // Whether this turn runs on the key because of a limit, the limit has reset or
  // the key's budget is spent, and nothing would be lost by restarting the turn:
  // every call has its result.
  leavesKey(body) {
    if(!ranOnKey(this.bridge,this.auth)||this.bridge.auth.mode==='api_key'||planLimited(this.bridge,this.runModel)&&!this.bridge.keyBudget?.used())return false;
    const waiting=this.nativeCalls.filter(c=>!this.record.delivered?.includes(c.id));
    return waiting.length>0&&waiting.every(c=>c.emitted&&!c.tool.local&&body.input.some(x=>isResult(x)&&x.call_id===c.id));
  }
  // Claude Code reports the plan's limits after each request. The log gets a
  // line when a window's use moves by a whole percent or its status changes.
  // A rejected request blocks the subscription, and an allowed one lifts that.
  notePlanUse(info,model=this.runModel) {
    if(!info||typeof info!=='object')return;
    if(model&&info.status==='rejected')notePlanBlock(this.bridge,model,info);
    else if(model&&info.status){this.bridge.planBlocks.delete('*');this.bridge.planBlocks.delete(model.claude_model);}
    const windows={};
    for(const [name,w] of Object.entries(info.unifiedWindows??{}))if(typeof w?.utilization==='number')windows[name]={used:Math.round(w.utilization*100),resets:w.resetsAt??null,status:w.status??null};
    const now={status:info.status??null,windows,at:Date.now()};const last=this.bridge.planUse;
    this.bridge.planUse=now;
    const same=last&&last.status===now.status&&Object.keys(windows).every(k=>last.windows[k]?.used===windows[k].used&&last.windows[k]?.status===windows[k].status);
    if(!same)this.log('plan_use',{status:now.status,type:info.rateLimitType??null,...Object.fromEntries(Object.entries(windows).map(([k,w])=>[k,w.used])),...(info.isUsingOverage?{overage:true}:{})});
  }
  emitCalls(calls) {
    for(const c of calls){c.emitted=true;c.sentAt=Date.now();this.stream.tool(c.tool,c.id,c.args);this.log('tool_call',{name:c.tool.originalName,call_id:c.id});if(c.tool.originalName==='clock.sleep')this.watchSleep(c);}
    this.completeStream();
  }
  // A Stop while the desktop runs a host tool sends the bridge nothing, so
  // Claude Code waited on a stopped clock.sleep indefinitely, holding the
  // session active. A sleep states its length: once that and a grace period
  // pass without a result, the turn is stopped as if the desktop had cancelled
  // it. A result that arrives later is sent to the resumed session.
  watchSleep(call) {
    const ms=Number(call.args?.duration_ms);if(!Number.isFinite(ms)||ms<0)return;
    const child=this.child;
    const timer=setTimeout(()=>{
      if(this.child!==child||this.stream||this.accepting||this.record.delivered?.includes(call.id))return;
      this.log('host_sleep_abandoned',{call_id:call.id,duration_ms:ms});
      this.cancel('The desktop never returned a clock.sleep result.');
    },ms+(this.bridge.sleepGraceMs??300000));
    timer.unref();
  }
  completeStream() {
    if(this.stream?.finished)return;
    this.record.history=historyStamp([...this.streamInput,...this.stream.output]);this.record.historyMarks=historyMarks([...this.streamInput,...this.stream.output]);
    const calls=this.stream.output.filter(x=>['function_call','custom_tool_call'].includes(x.type));
    this.record.historyWithoutCalls=calls.length?historyStamp([...this.streamInput,...this.stream.output.filter(x=>!calls.includes(x))]):null;
    this.record.lastReplyAt=Date.now();this.save();
    // The desktop compacts a thread from the size reported here. Its
    // transcript still holds the turns an idle summary replaced in the native
    // session before 0.3.35, and a rebuild replays them, so they count. A turn
    // that started from an idle checkpoint reports the desktop's limit, so the
    // desktop compacts at its next request.
    const compacting=this.stream instanceof CompactionStream;
    const summarized=compacting?0:this.record.summarized??0;
    const usage={...this.usage,input_tokens:this.usage.input_tokens+summarized};
    if(!compacting&&this.record.compactDue&&this.runModel)usage.input_tokens=Math.max(usage.input_tokens,compactLimit(this.runModel)+1);
    usage.total_tokens=usage.input_tokens+usage.output_tokens;this.stream?.complete(usage);
    this.releaseResponse();
  }
  releaseResponse() {
    if(this.stream&&!this.stream.finished)return;
    if(this.stream){this.stream.onComplete=null;this.stream.frames=[];this.stream.output=[];this.stream.res=null;}
    this.stream=null;this.streamInput=null;this.textIndices=[];this.narration.clear();this.lastUsed=Date.now();
  }
  // Claude Code exits within about 3 s of its input closing (1,919 turns). One
  // that hangs is stopped, or the thread's next request would wait forever.
  reap(child) {
    const grace=this.bridge.exitGraceMs??15000;
    const term=setTimeout(()=>{if(this.child===child){this.log('claude_exit_overdue',{});host.stopClaude(child,'SIGTERM');}},grace);term.unref();
    const kill=setTimeout(()=>{if(this.child===child)host.stopClaude(child,'SIGKILL');},grace+5000);kill.unref();
    this.childDone.finally(()=>{clearTimeout(term);clearTimeout(kill);});
  }
  stopChild(signal) {
    const child=this.child;if(!child)return;
    this.stopping=true;this.exiting=this.childDone;
    host.stopClaude(child,signal);
    const term=setTimeout(()=>{if(this.child===child)host.stopClaude(child,'SIGTERM');},3000);term.unref();
    const kill=setTimeout(()=>{if(this.child===child)host.stopClaude(child,'SIGKILL');},6000);kill.unref();
    this.childDone.finally(()=>{clearTimeout(term);clearTimeout(kill);});
  }
  fail(message) {this.log('error',{message});this.abortSearches();this.stream?.fail(message);this.releaseResponse();this.stopChild('SIGTERM');}
  // What the stopped session saw, so a resume sends only the rest. By default
  // a mid-turn message Claude Code had not yet queued is sent again on resume.
  saveStop(reason,{unseen=[...this.queued.values()].flatMap(q=>q.keys),replied=!!this.stream,...detail}={}) {
    const sent=this.nativeCalls.filter(c=>c.emitted&&!c.tool.local&&!this.record.delivered?.includes(c.id)).length;
    // A turn stopped after it reached the API can be compacted while idle, at
    // the size, cache time and credential of its last request.
    const cacheAt=this.apiStarted&&this.cacheAt&&!(this.stream instanceof CompactionStream)?this.cacheAt:null;
    this.record.stop={reason,seen:this.pendingSeen.filter(k=>!unseen.includes(k)),sent,answered:this.record.answered!==false,...(cacheAt?{cacheAt,at:Date.now()}:{}),...detail};if(replied)this.record.lastReplyAt=Date.now();
    // An idle compaction runs the model that wrote the cache. The totals of the
    // model that ran before are kept under its own id.
    if(cacheAt)Object.assign(this.record,{nativeUsageBy:usageBy(this.record),nativeUsage:undefined,activeModel:this.activeModel??this.record.activeModel,auth:this.auth,cacheAt,contextTokens:(this.apiContext?.input??0)+(this.apiContext?.output??0)});
    this.save();
    if(cacheAt)this.bridge.idle?.note(this);
  }
  abortSearches() {this.searchAbort?.abort();this.searchAbort=null;}
  cancel(reason) {
    this.log('cancel',{reason});this.abortSearches();
    if(this.child&&!this.stopping&&this.record.inflight) {
      if(this.ready)this.saveStop(reason);
      // Claude Code records a turn's input just before it reports init, and a
      // signal before then leaves nothing. In the separate-window bridge's
      // log, 3 Stops before init left the input recorded in 1 and not in 2.
      // Stopping at init leaves it recorded exactly once.
      else if(!this.forked){this.stream?.end();this.releaseResponse();this.deferStop(reason);return;}
    }
    for(const q of [...this.queued.values()])q.release();
    this.stream?.end();this.releaseResponse();this.stopChild('SIGINT');
  }
  deferStop(reason) {
    const child=this.child;this.stopping=true;this.exiting=this.childDone;this.deferredStop={reason};
    const timer=setTimeout(()=>{
      if(this.child!==child||!this.deferredStop)return;
      this.deferredStop=null;this.log('init_overdue',{});this.stopChild('SIGTERM');
    },this.bridge.initWaitMs??INIT_WAIT_MS);timer.unref();
    this.childDone.finally(()=>clearTimeout(timer));
  }
}
