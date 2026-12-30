import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execSync} from 'node:child_process';
import {timingSafeEqual, createHmac} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {zstdDecompressSync, gunzipSync, inflateSync} from 'node:zlib';
import {Session, idleEligible, planBlockedUntil, ranOnKey} from './session.mjs';
import {createSearchHandler, pickerSearch} from './search.mjs';
import {createImageHandler, IMAGE_ROUTES} from './images.mjs';
import {createGateway, gatewayPath, BRIDGE_CHECKPOINT, GATEWAY_UPSTREAM} from './gateway.mjs';
import {digest, openCheckpoint, sealCheckpoint, checkpointText, validateRequestOptions, runModelFor, helperModelFor, isTitleRequest, outputSchema, ResponseStream, PREDICTION_SOURCE, SUGGESTIONS_SOURCE, predictionInput, isCheckpointCall} from './protocol.mjs';
import {loadModels, effortFor, labelFor} from './models.mjs';
import {parseJson, MAX_REQUEST_BYTES} from './large-json.mjs';
import {keep, memo, listDigest} from './history-memo.mjs';
import {host} from './platform/index.mjs';
import {findClaude} from './platform/find-claude.mjs';
import {keyBudget} from './key-budget.mjs';
import {windowWatcher, runLauncher, WINDOW_POLL_MS} from './window.mjs';
const VERSION=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;
const TOO_LARGE='This chat is over 1 GiB with its images, more than the bridge reads. Continue in a new chat.';
const tooLarge=error=>error.code==='ERR_BUFFER_TOO_LARGE'||error instanceof RangeError?Object.assign(new Error(TOO_LARGE),{statusCode:413}):error;
export const DEFAULT_PORT=19480;
export const AUTH_MODES=['claude_login','api_key'];
// The app's own provider retries a reply that ends without a final event, so a
// restart ends it with a failure the app shows instead.
const RESTARTED_MID_REPLY='The Claude bridge restarted while replying. Send a message to continue.';

// ChatGPT desktop 26.1016 shows dictation, read-aloud and image generation only
// while config.toml selects its own `openai` provider, which cannot carry a
// custom header. New chats in the separate window therefore reach the bridge
// through openai_base_url with this key in the path; chats started on the
// claude_bridge provider keep the header. scripts/sync_runtime.py derives the
// same key.
export const providerKey=token=>createHmac('sha256',token).update('claude-for-chatgpt-desktop app provider v1').digest('base64url');
// /k/<key>/v1/... becomes /v1/...; null for a wrong key or another route.
export function keyedPath(pathname,key) {
  const match=/^\/k\/([^/]*)(\/v1\/.*)$/.exec(pathname);
  if(!match)return null;
  const actual=Buffer.from(match[1]),expected=Buffer.from(key);
  return actual.length===expected.length&&timingSafeEqual(actual,expected)?match[2]:null;
}

// CLAUDE_BIN wins; otherwise the first executable `claude` on PATH, then the
// usual install locations, which a LaunchAgent's short PATH can miss.
export {findClaude};

// A host tool call in a thread that is archived, deleted or left after a Stop
// never returns. Claude Code waited on it until the bridge restarted, holding
// the session active and blocking idle installs: 3 times from October 1 to 12,
// 2026, for up to 24 hours. The app sends the bridge nothing, but it writes the
// end of the turn to the chat's history file within milliseconds, also when the
// chat is archived or the app quits. So a session that waits is ended once its
// chat's history says so. Without a history file to read, the wait limit ends
// it: the longest real wait from September 24 to October 13 was 45 minutes over
// 28,722 calls. A result that arrives later is sent to the resumed session.
const STOP_CHECK_MS=30000,HISTORY_TAIL=4*1024*1024;
const isWaiting=session=>!!session.child&&!session.stream&&!session.accepting&&!session.exiting;
// Whether the history file has a turn ended by the desktop since the given time.
// A tool's output can hold the same words, so only the desktop's own event counts.
export async function turnAborted(file,since) {
  const handle=await fs.promises.open(file,'r');
  try {
    const {size}=await handle.stat(),length=Math.min(size,HISTORY_TAIL),buffer=Buffer.alloc(length);
    const {bytesRead}=await handle.read(buffer,0,length,size-length);
    for(const line of buffer.toString('utf8',0,bytesRead).split('\n').reverse()) {
      if(!line.includes('"turn_aborted"'))continue;
      let entry;try{entry=JSON.parse(line);}catch{continue;}
      if(entry.type==='event_msg'&&entry.payload?.type==='turn_aborted')return Date.parse(entry.timestamp)>=since;
    }
    return false;
  } finally {await handle.close();}
}
async function leftByDesktop(bridge,session) {
  // Finding the files walks every chat's folder, so a turn does it once, and
  // again after the chat was archived, which moves them.
  const known=session.histories??[];
  const files=known.length&&known.every(file=>fs.existsSync(file))?known:bridge.histories(session.record.thread);
  // The chat had a history file while this call ran, and it was deleted.
  if(!files.length)return known.length>0;
  session.histories=files;
  for(const file of files)try{if(await turnAborted(file,session.lastUsed))return true;}catch{}
  return false;
}
export async function evictIdleSessions(bridge,now=Date.now()) {
  for(const [key,session] of bridge.sessions) {
    if(isWaiting(session)&&now-session.lastUsed>=bridge.toolWaitMs) {
      session.log('host_tool_abandoned',{waited_ms:now-session.lastUsed});
      session.cancel('The desktop never returned a tool result.');await session.exiting;continue;
    }
    if(isWaiting(session)&&now-session.lastUsed>=STOP_CHECK_MS) {
      const {child,lastUsed}=session,left=await leftByDesktop(bridge,session);
      // The next message can arrive while the file is read.
      if(left&&session.child===child&&session.lastUsed===lastUsed&&isWaiting(session)) {
        session.log('host_turn_left',{waited_ms:now-lastUsed});
        session.cancel('The desktop ended the turn.');await session.exiting;
      }
      continue;
    }
    if(session.child||session.accepting||session.exiting||session.stream||session.idleJob||now-session.lastUsed<300000)continue;
    bridge.sessions.delete(key);
    await session.mcp?.close();
  }
}

// Claude Code 2.1.299 compacts a conversation of 200K tokens or more once it
// has been idle for 90% of its one-hour cache lifetime, and uses the summary
// on the next message only if the cache has expired by then. The bridge runs
// each turn as its own Claude Code process, so it does the same between
// turns. In the separate-window bridge's log from October 23 to November 6,
// 2026, 37 turns at 200K tokens or more resumed a cold cache and wrote 11.1M
// tokens to it again. Subagent threads and threads that moved on to a new
// context are never compacted: 257 of 397 such idle sessions were one of those.
export const IDLE_COMPACTION={minTokens:200000,afterMs:3240000,lateMs:3360000,maxJobs:2};
// seenAt: when the turn ended. A stopped turn can end after its last request
// to the API, once the desktop has sent it more.
const candidateOf=record=>({thread:record.thread,cacheAt:record.cacheAt,seenAt:record.inflight&&record.stop?.at||record.cacheAt,model:record.model,auth:record.auth});
export function idleScheduler(bridge,options={}) {
  const idle={...IDLE_COMPACTION,...options,candidates:new Map(),threadSeen:new Map(),jobs:new Set()};
  idle.note=session=>{
    if(idleEligible(session.record,idle.minTokens))idle.candidates.set(session.key,candidateOf(session.record));
    else idle.candidates.delete(session.key);
  };
  // Candidates survive a restart in the session records. A thread whose newest
  // record is another session has moved on.
  idle.restore=(now=Date.now())=>{
    if(!idle.minTokens)return;
    const records=[];
    for(const name of fs.readdirSync(bridge.stateDir)) {
      if(!/^[0-9a-f]{64}\.json$/.test(name))continue;
      const file=path.join(bridge.stateDir,name);
      try{const mtime=fs.statSync(file).mtimeMs;if(now-mtime<=idle.lateMs)records.push({mtime,record:JSON.parse(fs.readFileSync(file,'utf8'))});}catch{}
    }
    for(const {record} of records) {
      if(!record.key||!idleEligible(record,idle.minTokens))continue;
      if(!records.some(other=>other.record.thread===record.thread&&other.record.key!==record.key&&other.mtime>candidateOf(record).seenAt))idle.candidates.set(record.key,candidateOf(record));
    }
  };
  return idle;
}
export async function idleCompactions(bridge,now=Date.now()) {
  const idle=bridge.idle;
  if(!idle?.minTokens)return;
  for(const [key,candidate] of idle.candidates) {
    if(now<candidate.cacheAt+idle.afterMs)continue;
    // A plan limit that resets while the cache is still warm: the compaction
    // waits for the reset. One that resets later is skipped below.
    const model=!ranOnKey(bridge,candidate.auth)&&bridge.models.get(candidate.model);
    const blocked=model?planBlockedUntil(bridge,model):0;
    if(blocked>now&&blocked<=candidate.cacheAt+idle.lateMs)continue;
    if(idle.jobs.size>=idle.maxJobs)break;
    idle.candidates.delete(key);
    const skip=reason=>bridge.log('idle_compaction_skipped',{session:digest(key).slice(0,12),reason});
    // The Mac slept or the bridge was down past the point where a compaction
    // would still find the cache warm.
    if(now-candidate.cacheAt>idle.lateMs){skip('lapsed');continue;}
    if((idle.threadSeen.get(candidate.thread)??0)>(candidate.seenAt??candidate.cacheAt)){skip('thread_moved_on');continue;}
    let session=bridge.sessions.get(key);
    if(!session){session=new Session(bridge,key);bridge.sessions.set(key,session);}
    const job=session.idleCompact(candidate).catch(error=>session.log('idle_compaction_failed',{message:error.message})).finally(()=>idle.jobs.delete(job));
    idle.jobs.add(job);
  }
  // Only a candidate from the last lateMs can still fire.
  for(const [thread,at] of idle.threadSeen)if(now-at>idle.lateMs)idle.threadSeen.delete(thread);
}

// The runtime's optional settings.json: {"idleCompaction": false} turns idle
// compaction off, as in Claude Code, "idleCompactMinTokens" moves its
// threshold, to no less than 100K, and {"reopenWindow": false} leaves the
// separate window closed after an app update. The bridge reads it at start.
export function readSettings(file) {
  try{const settings=JSON.parse(fs.readFileSync(file,'utf8'));return settings&&typeof settings==='object'?settings:{};}
  catch(error){if(error.code!=='ENOENT')process.stderr.write(`settings.json ignored: ${error.message}\n`);return {};}
}
export function idleSettings(file) {
  const settings=readSettings(file);
  return settings.idleCompaction===false?{minTokens:0}:Number.isFinite(settings.idleCompactMinTokens)?{minTokens:Math.max(100000,settings.idleCompactMinTokens)}:{};
}

// Two optional settings name a command that prints a credential, such as one
// that reads it from the macOS Keychain. The bridge runs the command each time
// it starts Claude Code, so a renewed credential applies at once, and keeps
// the output in memory only. "authTokenCommand" prints a `claude setup-token`
// token for Claude Code to use in place of its saved login.
// "limitApiKeyCommand" prints an Anthropic API key that runs a model while a
// plan limit holds. A command that fails counts as no credential. How much the
// key may cost is set beside it (see key-budget.mjs).
export function commandAuth(settings,log=()=>{}) {
  const read=name=>{
    const command=settings[name];
    if(typeof command!=='string'||!command.trim())return undefined;
    return ()=>{
      try{return execSync(command,{encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:5000,windowsHide:true}).trim()||null;}
      catch(error){log('credential_command_failed',{setting:name,code:error.status??error.code??null});return null;}
    };
  };
  return {token:read('authTokenCommand'),limitKey:read('limitApiKeyCommand')};
}

// The desktop names each thread's rollout file, its history across context
// windows, after the thread id. A thread can continue in a second file named
// <thread>_<id>.
export function findRollouts(codexHome,thread,folder='sessions') {
  if(!codexHome||!thread)return [];
  const found=[];
  const walk=dir=>{
    for(const entry of fs.readdirSync(dir,{withFileTypes:true})) {
      const file=path.join(dir,entry.name);
      if(entry.isDirectory())walk(file);
      else if(entry.name.startsWith('rollout-')&&(entry.name.endsWith(`-${thread}.jsonl`)||entry.name.includes(`-${thread}_`)&&entry.name.endsWith('.jsonl')))found.push(file);
    }
  };
  try{walk(path.join(codexHome,folder));}catch{return [];}
  return found.sort((a,b)=>path.basename(a).localeCompare(path.basename(b)));
}

export function pruneResponseCache(directory,now=Date.now()) {
  const entries=fs.readdirSync(directory).map(name=>{const file=path.join(directory,name);return {file,name,stat:fs.statSync(file)};}).filter(x=>x.stat.isFile()).sort((a,b)=>b.stat.mtimeMs-a.stat.mtimeMs);
  let bytes=0;
  for(const {file,name,stat} of entries) {
    bytes+=stat.size;
    if(!name.endsWith('.sealed')||now-stat.mtimeMs>86400000||bytes>256*1024*1024)fs.unlinkSync(file);
  }
}

export function pruneToolSets(directory,now=Date.now()) {
  if(!fs.existsSync(directory))return;
  for(const name of fs.readdirSync(directory)){const file=path.join(directory,name);if(now-fs.statSync(file).mtimeMs>86400000)fs.unlinkSync(file);}
}

// auth.mode claude_login runs the user's own `claude` login untouched; api_key
// passes auth.apiKey() to Claude Code as ANTHROPIC_API_KEY. auth.token and
// auth.limitKey are the optional commands of commandAuth. The bridge never
// reads Claude Code's own saved credentials.
// gatewayKey turns on picker mode, where the app's own OpenAI provider is
// pointed at /g/<gatewayKey>/backend-api/codex (see gateway.mjs).
// codexHome is the separate window's profile and pickerHome the normal one.
export async function startBridge({stateDir,codexHome=null,pickerHome=null,token,port=DEFAULT_PORT,claude=null,models=loadModels(),auth={mode:'claude_login'},webSearch=false,gatewayKey=null,gatewayUpstream=GATEWAY_UPSTREAM,log=()=>{},searchUpstream,searchTimeoutMs,imagesUpstream,imagesTimeoutMs,sleepGraceMs=300000,toolWaitMs=7200000,exitGraceMs=15000,initWaitMs=10000,titleStallMs=12000,idleCompaction={},keyLimits={}}) {
  if(!AUTH_MODES.includes(auth?.mode))throw new Error(`Unknown auth mode ${auth?.mode}. Use one of: ${AUTH_MODES.join(', ')}.`);
  if(auth.mode==='api_key'&&typeof auth.apiKey!=='function')throw new Error('API key mode needs an apiKey function.');
  // Claude Code runs in claudeCwd and is handed files under stateDir, so a
  // relative state folder would resolve against the wrong directory.
  stateDir=path.resolve(stateDir);
  fs.mkdirSync(stateDir,{recursive:true,mode:0o700});
  const claudeCwd=path.join(stateDir,'empty-workspace');fs.mkdirSync(claudeCwd,{recursive:true,mode:0o700});
  const cacheDir=path.join(stateDir,'response-cache');fs.mkdirSync(cacheDir,{recursive:true,mode:0o700});
  const toolSetDir=path.join(stateDir,'tool-sets');
  pruneResponseCache(cacheDir);pruneToolSets(toolSetDir);
  const cacheTimer=setInterval(()=>{try{pruneResponseCache(cacheDir);pruneToolSets(toolSetDir);}catch(error){log('cache_cleanup_error',{message:error.message});}},900000);cacheTimer.unref();
  // resolvedModels maps a catalog slug to the model Claude Code last started
  // for it, which later processes pin their internal model choices to.
  // planBlocks: when the plan accepts requests again (see notePlanBlock).
  // planLimits: until when a model at its limit runs on auth.limitKey.
  const bridge={stateDir,token,claudeCwd,log,auth,models,webSearch:!!webSearch,searchUpstream,searchTimeoutMs,resolvedModels:new Map(),planBlocks:new Map(),planLimits:new Map(),keyBudget:keyBudget(keyLimits,path.join(stateDir,'key-spend.json'),log),sleepGraceMs,toolWaitMs,exitGraceMs,initWaitMs,titleStallMs,sessions:new Map(),url:`http://127.0.0.1:${port}`};
  // startedModels keeps the same record across restarts, for the names the
  // picker shows only.
  const startedFile=path.join(stateDir,'started-models.json');
  let started={};
  try{started=JSON.parse(fs.readFileSync(startedFile,'utf8'));}catch{}
  bridge.startedModels=new Map(Object.entries(started).filter(([slug,id])=>models.get(slug)&&typeof id==='string'));
  bridge.modelStarted=(slug,id)=>{
    if(bridge.startedModels.get(slug)===id)return;
    bridge.startedModels.set(slug,id);
    try{const temp=startedFile+'.tmp';fs.writeFileSync(temp,JSON.stringify(Object.fromEntries(bridge.startedModels),null,2),{mode:0o600});host.replaceFile(temp,startedFile);}
    catch(error){log('started_models_persist_error',{message:error.message});}
  };
  bridge.label=model=>labelFor(model,bridge.startedModels.get(model.slug));
  // Looked up on first use, so a bridge without Claude Code fails per request
  // with an install hint. The service passes the path it found at startup.
  let claudePath=claude;
  Object.defineProperty(bridge,'claude',{get:()=>claudePath??=findClaude()});
  bridge.idle=idleScheduler(bridge,idleCompaction);
  try{bridge.idle.restore();}catch(error){log('idle_restore_error',{message:error.message});}
  const sessionTimer=setInterval(()=>evictIdleSessions(bridge).then(()=>idleCompactions(bridge)).catch(error=>log('session_cleanup_error',{message:error.message})),60000);sessionTimer.unref();
  // The desktop retains its ordinary account Authorization header. Authenticate
  // the local hop separately. Only standalone search forwards desktop auth,
  // directly to OpenAI; model inference and Claude never receive that token.
  const authenticated=req=>{const actual=Buffer.from(req.headers['x-claude-bridge-key']??req.headers.authorization??'');const expected=Buffer.from(req.headers['x-claude-bridge-key']?token:`Bearer ${token}`);return actual.length===expected.length&&timingSafeEqual(actual,expected);};
  const appKey=providerKey(token);
  const json=(res,status,data)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(data));};
  const headerFile=path.join(stateDir,'search-header-names.json');
  let capturedHeaders=fs.existsSync(headerFile);
  const search=createSearchHandler({token,log,upstream:searchUpstream,timeoutMs:searchTimeoutMs,headerNames:names=>{
    if(capturedHeaders)return;
    fs.writeFileSync(headerFile,JSON.stringify(names),{mode:0o600});capturedHeaders=true;
    log('search_header_names',{names});
  }});
  const images=createImageHandler({token,log,upstream:imagesUpstream,timeoutMs:imagesTimeoutMs});
  const readBody=async req=>{
    const chunks=[];let size=0;
    for await(const chunk of req){size+=chunk.length;if(size>MAX_REQUEST_BYTES)throw Object.assign(new Error(TOO_LARGE),{statusCode:413});chunks.push(chunk);}
    return Buffer.concat(chunks);
  };
  const decode=(bytes,encoding)=>{
    try {
      if(encoding==='zstd')return zstdDecompressSync(bytes,{maxOutputLength:MAX_REQUEST_BYTES});
      if(encoding==='gzip')return gunzipSync(bytes,{maxOutputLength:MAX_REQUEST_BYTES});
      if(encoding==='deflate')return inflateSync(bytes,{maxOutputLength:MAX_REQUEST_BYTES});
    } catch(error){throw tooLarge(error);}
    if(encoding&&encoding!=='identity')throw new Error(`Unsupported content encoding ${encoding}`);
    return bytes;
  };
  // The chat's history files, for the note a checkpoint ends with. A chat can
  // have a copy in each profile, and only the one the request came from grows.
  const transcripts=(thread,picker)=>{
    for(const home of picker?[pickerHome,codexHome]:[codexHome,pickerHome]){const files=findRollouts(home,thread);if(files.length)return files;}
    return [];
  };
  // A stopped turn is looked up in both profiles, archived chats included.
  bridge.histories=thread=>[pickerHome,codexHome].flatMap(home=>['sessions','archived_sessions'].flatMap(folder=>findRollouts(home,thread,folder)));
  // A checkpoint written by GPT is encrypted by OpenAI and cannot be read here.
  const checkpointMessage=memo(x=>({type:'message',id:x.id,role:'user',content:[{type:'input_text',text:String(x.encrypted_content??'').startsWith(BRIDGE_CHECKPOINT)
    ?checkpointText(x.encrypted_content,token)
    :'<context_checkpoint>Earlier conversation was compacted by another model. Its summary is encrypted for that model and is not available here; the messages kept after it follow. Ask the user if something important is missing.</context_checkpoint>'}]}));
  // One Claude request: from the separate window (/v1/responses), or from the
  // app's own OpenAI provider in picker mode, over HTTP or WebSocket.
  async function serveClaude(req,res,body) {
    const metadata=JSON.parse(req.headers['x-codex-turn-metadata']??'{}');
    const source=typeof metadata.thread_source==='string'?metadata.thread_source.slice(0,64):undefined;
    const listed=models.get(body.model);
    // One of the desktop's helpers asked for an OpenAI model by name.
    const asked=listed??helperModelFor(body,metadata,models);
    if(!asked) {
      bridge.log('unknown_model',{model:String(body.model).slice(0,64),source,structured:!!outputSchema(body)});
      return json(res,400,{error:{message:`Unknown model ${body.model}. This bridge serves ${models.list.map(m=>m.slug).join(', ')}. There is no fallback model.`}});
    }
    if(!Array.isArray(body.input)||body.stream!==true)return json(res,400,{error:{message:'Streaming Responses requests with an input array are required.'}});
    keep(body.input);
    // The call that asked the desktop to compact first, and its answer, are
    // the bridge's own (see CHECKPOINT_CALL). Claude never sees them.
    if(body.input.some(isCheckpointCall))body={...body,input:body.input.filter(x=>!isCheckpointCall(x)),__bridge_checkpoint_asked:true};
    // Remote compaction, which the app uses with its own provider, ends the
    // input with a compaction_trigger item.
    const kind=metadata.request_kind==='compaction'||body.input.at(-1)?.type==='compaction_trigger'?'compaction':metadata.request_kind??'turn';
    // In picker mode the tool list is the one GPT gets, which can include
    // tools OpenAI runs on its servers. Claude cannot use those.
    // GPT's web search is one of them. Where the app offers it, Claude gets
    // the bridge's own search tool, which uses the same ChatGPT sign-in.
    let searching=null;
    if((req.gateway||req.appProvider)&&Array.isArray(body.tools)) {
      const hosted=body.tools.filter(t=>!['function','custom','namespace'].includes(t.type));
      if(hosted.length){body={...body,tools:body.tools.filter(t=>!hosted.includes(t))};log('hosted_tools_omitted',{types:hosted.map(t=>t.type)});}
      if(req.gateway)searching=pickerSearch(hosted,req.headers,token);
    }
    validateRequestOptions(kind==='compaction'?{...body,tools:[]}:body);
    // A chat title runs on the catalog's title model, and a guess at the
    // user's next message, or the home screen's suggestions, on its prediction
    // model. The response names the model the desktop asked for. See
    // predictionInput and SUGGESTIONS_SOURCE.
    const prediction=kind!=='compaction'&&source===PREDICTION_SOURCE;
    const suggesting=kind!=='compaction'&&source===SUGGESTIONS_SOURCE;
    const model=kind==='compaction'?asked:prediction||suggesting?models.prediction??asked:runModelFor(body,asked,models);
    if((prediction||suggesting)&&model.efforts.includes('low'))body={...body,reasoning:{...body.reasoning,effort:'low'}};
    if(prediction){searching=null;body={...body,tools:[],__bridge_prediction:true};}
    // A title is written from the chat's first message and needs no tools.
    // The app sends the chat's tools with the request, and on November 20,
    // 2026 Haiku ran three host commands (a web search, a tool list and a
    // curl) before it wrote a title, 20 of the 30 s the app waits.
    if(kind!=='compaction'&&isTitleRequest(body)){body.tools=[];body.__bridge_title=true;}
    effortFor(model,body.reasoning?.effort);
    const thread=req.headers['thread-id']??req.headers['session-id']??req.headers.session_id??body.prompt_cache_key;
    if(!thread)return json(res,400,{error:{message:'A stable desktop thread identifier is required.'}});
    const cacheFile=path.join(cacheDir,digest([thread,metadata.context_window_id,metadata.turn_id,kind,{...body,input:null},listDigest(body.input)])+'.sealed');
    let frames=null;
    if(fs.existsSync(cacheFile)&&Date.now()-fs.statSync(cacheFile).mtimeMs<=86400000)try{frames=openCheckpoint(fs.readFileSync(cacheFile,'utf8'),token);}catch{}
    if(frames){bridge.log('response_replayed',{thread});res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});res.end(frames);return;}
    const checkpoints=body.input.filter(x=>x.type==='compaction'||x.type==='context_compaction');
    const checkpointKey=checkpoints.length?digest(checkpoints.at(-1).encrypted_content):'none';
    body={...body,input:body.input.map(x=>!['compaction','context_compaction'].includes(x.type)?x:checkpointMessage(x))};
    if(prediction)body.input=predictionInput(body.input);
    if(kind==='compaction') {body.__bridge_compaction=true;body.tools=[];body.__bridge_transcript=transcripts(thread,!!req.gateway);body.__bridge_turn_key=[thread,metadata.context_window_id??'default','turn',checkpointKey].join(':');}
    body.__bridge_picker=!!req.gateway;body.__bridge_model=model;body.__bridge_thread=thread;body.__bridge_kind=kind;
    // The app marks requests from a subagent's thread, which is rarely resumed once its work is done.
    body.__bridge_subagent=!!(req.headers['x-openai-subagent']||req.headers['x-codex-parent-thread-id']);
    bridge.idle.threadSeen.set(thread,Date.now());
    // Kept in memory with the request only, never written to disk.
    if(searching&&kind!=='compaction')body.__bridge_search={...searching,thread,model:body.model};
    // The app's own provider, which picker mode uses too, retries a failure it
    // reads as transient. That ran a failed turn up to 12 times, so the bridge
    // marks its failures as final.
    if(req.appProvider||req.gateway)body.__bridge_final_errors=true;
    const key=[thread,metadata.context_window_id??'default',kind,checkpointKey].join(':');
    bridge.log('request',{thread,model:model.slug,...(model!==asked?{[prediction?'prediction_for':suggesting?'suggestions_for':'title_for']:asked.slug}:{}),...(listed?{}:{helper_for:String(body.model).slice(0,64)}),source,request_kind:kind,picker:req.gateway??false,app_provider:!!req.appProvider,window:metadata.window_number,tools:body.tools?.length,items:body.input.length,...(body.__bridge_subagent?{subagent:true}:{})});
    if(!bridge.sessions.has(key))bridge.sessions.set(key,new Session(bridge,key));
    await bridge.sessions.get(key).accept(body,res,frames=>{
      try{const temp=cacheFile+'.tmp';fs.writeFileSync(temp,sealCheckpoint(frames,token),{mode:0o600});host.replaceFile(temp,cacheFile);}
      catch(error){bridge.log('cache_persist_error',{message:error.message});}
    });
  }
  const gateway=gatewayKey?createGateway({bridge,key:gatewayKey,upstream:gatewayUpstream,serve:serveClaude,log}):null;
  const server=http.createServer(async(req,res)=>{
    let url=null;
    try {
      if(req.headers.origin)return json(res,403,{error:{message:'Browser-origin requests are not allowed.'}});
      url=new URL(req.url,bridge.url);
      // Picker mode: the path carries the key, because the app's built-in
      // provider cannot add headers.
      if(url.pathname.startsWith('/g/')) {
        const sub=gateway?gatewayPath(url.pathname,gatewayKey):null;
        // 403, not 401: a 401 starts the app's ChatGPT login recovery, and an
        // app or CLI still running with a key from before a reinstall gets this.
        if(sub===null)return json(res,403,{error:{message:'Bridge authentication required.'}});
        const raw=['GET','HEAD'].includes(req.method)?null:await readBody(req);
        let decoded=null;
        // Compaction requests carry Claude's checkpoints too, which OpenAI can't read.
        if(req.method==='POST'&&(sub==='/responses'||sub==='/responses/compact')&&raw)try{decoded=parseJson(decode(raw,req.headers['content-encoding']));}catch{}
        return await gateway.handleHttp(req,res,sub,url,raw,decoded);
      }
      // The separate window's new chats. A wrong key is refused with 403: a 401
      // would make the app's provider treat its ChatGPT login as expired.
      if(url.pathname.startsWith('/k/')) {
        const rest=keyedPath(url.pathname,appKey);
        if(rest===null)return json(res,403,{error:{message:'Bridge authentication required.'}});
        url.pathname=rest;req.appProvider=true;
      } else if(!authenticated(req))return json(res,401,{error:{message:'Bridge authentication required.'}});
      if(url.pathname==='/health')return json(res,200,{status:'ok',version:VERSION,models:models.list.map(m=>m.slug),auth:auth.mode,web_search:bridge.webSearch,picker:!!gateway,app_provider:true,sessions:bridge.sessions.size,
        active_sessions:[...bridge.sessions.values()].filter(x=>x.child||x.accepting).length,active_relays:gateway?.active()??0,idle_compactions:bridge.idle.jobs.size,
        // The Claude plan's use, as Claude Code last reported it: percent of each window and when it resets.
        plan_use:bridge.planUse?{status:bridge.planUse.status,at:new Date(bridge.planUse.at).toISOString(),windows:bridge.planUse.windows}:null,
        // What the key of limitApiKeyCommand has cost in this credit cycle, by the bridge's own count.
        key_budget:bridge.keyBudget?{spent_usd:Math.round(bridge.keyBudget.spent()*100)/100,limit_usd:bridge.keyBudget.limit,renews:bridge.keyBudget.cycle().end.toISOString()}:null});
      if(url.pathname==='/v1/models')return json(res,200,{object:'list',data:models.list.map(m=>({id:m.slug,object:'model',owned_by:'anthropic',display_name:bridge.label(m)}))});
      if(req.method==='POST'&&url.pathname==='/v1/alpha/search') {
        if(!bridge.webSearch)return json(res,404,{error:{message:'Web search is turned off for this bridge. Run setup again with --web-search to turn it on.'}});
        return await search(req,res,{keyed:!!req.appProvider});
      }
      // Only the token opens this, not the key in the app's own config.toml.
      if(req.method==='POST'&&url.pathname==='/shutdown'&&host.localShutdown&&bridge.shutdown&&!req.appProvider){res.on('finish',()=>bridge.shutdown());return json(res,202,{status:'stopping'});}
      if(req.method==='POST'&&IMAGE_ROUTES.has(url.pathname))return await images(req,res,IMAGE_ROUTES.get(url.pathname),{keyed:!!req.appProvider});
      let body;
      if(req.method==='POST') {
        const bytes=decode(await readBody(req),req.headers['content-encoding']);
        // Name the endpoint when a desktop feature posts a non-JSON body, so an
        // unsupported route can be identified from the log.
        try{body=parseJson(bytes);}
        catch(error){
          if(tooLarge(error)!==error)throw tooLarge(error);
          bridge.log('unsupported_body',{path:url.pathname,content_type:req.headers['content-type']?.split(';')[0],bytes:bytes.length});
          return json(res,url.pathname==='/v1/responses'?400:404,{error:{message:`Unsupported non-JSON request to ${url.pathname}`}});
        }
      }
      if(url.pathname.startsWith('/mcp/')) {
        const id=url.pathname.split('/')[2];const session=[...bridge.sessions.values()].find(x=>x.id===id);
        if(!session?.transport)return json(res,404,{error:{message:'Unknown tool relay session.'}});
        return await session.transport.handleRequest(req,res,body);
      }
      if(req.method!=='POST'||url.pathname!=='/v1/responses'){
        bridge.log('unsupported_endpoint',{path:url.pathname,fields:body?Object.keys(body):[],stream:body?.stream});
        return json(res,404,{error:{message:`Unsupported endpoint ${url.pathname}`}});
      }
      return await serveClaude(req,res,body);
    } catch(error) {
      bridge.log('request_error',{message:error.message});
      const status=error.statusCode??(error.code==='ERR_BUFFER_TOO_LARGE'?413:500);
      // The app's provider retries a 5xx and a stream that ends without a
      // result, so a failed turn there ends as a final response.failed.
      if(req.appProvider&&url?.pathname==='/v1/responses'&&status>=500&&!res.writableEnded) {
        const failed={type:'response.failed',response:{object:'response',status:'failed',output:[],error:{code:'invalid_prompt',message:error.message}}};
        if(!res.headersSent){const stream=new ResponseStream(res);stream.final=true;stream.fail(error.message);}
        else{res.write(`event: response.failed\ndata: ${JSON.stringify(failed)}\n\n`);res.end();}
      }
      else if(!res.headersSent)json(res,status,{error:{message:error.message}});
      else if(!res.writableEnded){res.write(`event: error\ndata: ${JSON.stringify({type:'error',message:error.message})}\n\n`);res.end();}
    }
  });
  // The line says what opened the socket: the route without its key, the
  // thread when a header names one, and the names of the other headers.
  const STANDARD_UPGRADE_HEADERS=new Set(['host','connection','upgrade','authorization','user-agent','origin','accept','accept-encoding','accept-language','cache-control','pragma','x-claude-bridge-key']);
  const upgradeInfo=req=>{
    const pathname=String(req.url??'').split('?')[0];const keyed=pathname.startsWith('/k/');const h=req.headers;
    const thread=h['thread-id']??h['session-id']??h.session_id;
    const others=Object.keys(h).filter(x=>!STANDARD_UPGRADE_HEADERS.has(x)&&!x.startsWith('sec-websocket-')).slice(0,24);
    return {provider:keyed?'app':'bridge',path:(keyed?pathname.replace(/^\/k\/[^/]*/,''):pathname).slice(0,64),...(thread?{thread:String(thread).slice(0,64)}:{}),
      ...(h['x-openai-subagent']||h['x-codex-parent-thread-id']?{subagent:true}:{}),...(h['user-agent']?{agent:String(h['user-agent']).slice(0,80)}:{}),...(others.length?{headers:others}:{})};
  };
  // An error here, before any key is checked, would end the whole bridge.
  server.on('upgrade',(req,socket,head)=>{
    // Node removes its own socket error listener before 'upgrade', so a client
    // that resets the connection would otherwise crash the bridge.
    socket.on('error',()=>{});
    try {
      const url=new URL(req.url,bridge.url);
      // The app's own provider opens a WebSocket first. 426 makes it switch the
      // chat to HTTP at once, without a retry or a notice.
      if(url.pathname.startsWith('/k/')){log('websocket_refused',upgradeInfo(req));socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');return;}
      // The app can try a WebSocket on the window provider first. A missing
      // route makes it fall back to HTTP; a refusal would read as a login error.
      if(!url.pathname.startsWith('/g/')){socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');return;}
      const sub=gateway&&!req.headers.origin?gatewayPath(url.pathname,gatewayKey):null;
      if(sub===null){socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');return;}
      gateway.handleUpgrade(req,socket,head,sub,url);
    } catch(error) {
      log('upgrade_error',{message:error.message});
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
  });
  server.requestTimeout=0;server.timeout=0;
  // Node closes an idle keep-alive socket after 5 s plus a 1 s buffer. Claude
  // Code reuses its MCP sockets and sent a tool call on one just as it closed,
  // about 6 s after the previous result: the call failed with ECONNRESET while
  // the desktop already ran it, and the session was rebuilt from the
  // transcript. Clients on this local port close their own idle sockets.
  server.keepAliveTimeout=0;
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});
  bridge.url=`http://127.0.0.1:${server.address().port}`;
  // A session stopped before Claude Code's init waits for it, so all are stopped before any is awaited.
  bridge.close=async()=>{clearInterval(cacheTimer);clearInterval(sessionTimer);gateway?.close();const all=[...bridge.sessions.values()];for(const s of all){if(s.stream?.final&&!s.stream.finished)s.stream.fail(RESTARTED_MID_REPLY);s.cancel('Bridge shutting down.');s.cancelIdle();}for(const s of all){await s.exiting;await s.idleJob;await s.mcp?.close();}server.closeAllConnections();await new Promise(r=>server.close(r));};
  log('bridge_ready',{url:bridge.url,version:VERSION,node:process.versions.node,pid:process.pid,models:models.list.map(m=>m.slug),auth:auth.mode,web_search:bridge.webSearch,picker:!!gateway});return bridge;
}

// The service starts this file by the runtime folder's path as setup saved it,
// which can go through a symlink. import.meta.url never does.
const started=()=>{try{return fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url);}catch{return false;}};
if(started()) {
  const runtime=process.env.CLAUDE_BRIDGE_RUNTIME;
  if(!runtime)throw new Error('Set CLAUDE_BRIDGE_RUNTIME to a private runtime directory.');
  const token=fs.readFileSync(path.join(runtime,'token'),'utf8').trim();
  const mode=process.env.CLAUDE_BRIDGE_AUTH??'claude_login';
  if(mode==='api_key'&&!process.env.ANTHROPIC_API_KEY)throw new Error('CLAUDE_BRIDGE_AUTH=api_key needs ANTHROPIC_API_KEY in the bridge environment.');
  const auth=mode==='api_key'?{mode,apiKey:()=>process.env.ANTHROPIC_API_KEY}:{mode};
  // Picker mode is on once scripts/picker.py has created the gateway key.
  const keyFile=path.join(runtime,'gateway-key');
  const gatewayKey=fs.existsSync(keyFile)?fs.readFileSync(keyFile,'utf8').trim():null;
  // Its state file names the profile it changed.
  let pickerHome=path.join(os.homedir(),'.codex');
  try{pickerHome=JSON.parse(fs.readFileSync(path.join(runtime,'picker.json'),'utf8')).codex_home??pickerHome;}catch{}
  const log=(event,data)=>process.stdout.write(JSON.stringify({time:new Date().toISOString(),event,...data})+'\n');
  const settings=readSettings(path.join(runtime,'settings.json'));
  Object.assign(auth,commandAuth(settings,log));
  const bridge=await startBridge({stateDir:path.join(runtime,'sessions'),codexHome:path.join(runtime,'codex'),pickerHome,token,port:Number(process.env.CLAUDE_BRIDGE_PORT??DEFAULT_PORT),claude:findClaude(),auth,
    webSearch:process.env.CLAUDE_BRIDGE_WEB_SEARCH==='1',gatewayKey,gatewayUpstream:process.env.CLAUDE_BRIDGE_GATEWAY_UPSTREAM||GATEWAY_UPSTREAM,idleCompaction:idleSettings(path.join(runtime,'settings.json')),keyLimits:settings,log});
  fs.writeFileSync(path.join(runtime,'bridge.pid'),String(process.pid),{mode:0o600});
  // After an app update closes the separate window, the launcher opens it
  // again (see window.mjs). Picker mode has no such window to watch.
  let launch={};
  try{launch=JSON.parse(fs.readFileSync(path.join(runtime,'launch.json'),'utf8'));}catch{}
  const {app}=launch;
  if(host.separateWindow&&app&&launch.window!==false&&settings.reopenWindow!==false){
    const userData=path.join(runtime,'user-data');
    const watcher=windowWatcher({app,userData,launch:()=>runLauncher(fileURLToPath(new URL('../scripts/launch.py',import.meta.url))),log});
    const tick=()=>{if(fs.existsSync(userData))watcher.tick();};
    setInterval(tick,WINDOW_POLL_MS).unref();tick();
  }
  let stopping=null;
  const stop=()=>stopping??=bridge.close().then(()=>process.exit(0));
  for(const signal of host.STOP_SIGNALS)process.on(signal,stop);
  bridge.shutdown=stop;
  // Started by the Windows service, which has gone if its channel closes.
  if(process.channel)process.on('disconnect',stop);
}
