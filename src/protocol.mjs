import {fittedUrl} from './fit-images.mjs';
import {createHash, randomUUID, randomBytes, createCipheriv, createDecipheriv} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {updateJson} from './large-json.mjs';
import {memo, memoRun, listDigest} from './history-memo.mjs';
import {identity, AUTO_COMPACT_SHARE} from './catalog.mjs';

export const digest = value => updateJson(createHash('sha256'), value).digest('hex');
// Ids of items the bridge creates carry a mark that OpenAI's hex ids never
// contain, so the gateway can recognize Claude's items in requests for GPT.
// Older bridges wrote 32 hex digits with no mark. OpenAI's own ids are 50 or
// more, and the engine's have dashes.
export const uid = prefix => `${prefix}_claude${randomUUID().replaceAll('-', '')}`;
export const isBridgeId = id => typeof id === 'string' && /^[a-z]+_(?:claude)?[0-9a-f]{32}$/.test(id);

export function validateRequestOptions(body) {
  const unsupported=[];
  if(body.tool_choice!=null&&body.tool_choice!=='auto'&&!(body.tool_choice==='none'&&!body.tools?.length))unsupported.push('tool_choice other than auto');
  const format=body.text?.format;
  if(format&&!['text','json_schema','json_object'].includes(format.type))unsupported.push(`text.format ${format.type}`);
  if(format?.type==='json_schema'&&(!format.schema||typeof format.schema!=='object'))unsupported.push('text.format json_schema without a schema');
  if(body.max_output_tokens!=null)unsupported.push('max_output_tokens');
  if(unsupported.length)throw Object.assign(new Error('Unsupported request constraint: '+unsupported.join(', ')+'. The bridge will not silently ignore it.'),{statusCode:400});
}

// Claude Code enforces this natively with --json-schema and returns the
// validated value in result.structured_output. Its validator rejects the
// desktop's draft 2020-12 $schema tag, which does not change validation here.
export function outputSchema(body) {
  const format=body.text?.format;
  if(format?.type==='json_schema'){const {$schema,...schema}=format.schema;return schema;}
  if(format?.type==='json_object')return {type:'object'};
  return null;
}

// The desktop names each new chat with a hidden request beside the chat's
// first turn. In a separate window it asks the first model in the picker,
// whatever model the chat uses, for a title, or for a title and a description:
// 6 and 44 of the 50 such requests in the separate-window bridge's transcripts
// on November 9, 2026. From November 7 to 9, 28 of them ran on Fable, each
// reading about 26,000 tokens for about 105 tokens of output, with a median of
// 4 seconds. The desktop gave up on 7 of 71 that week, and a chat it gives up
// on keeps a title cut from its first message.
export function isTitleRequest(body) {
  const properties=outputSchema(body)?.properties;
  return !!properties&&['title','description,title'].includes(Object.keys(properties).sort().join());
}
// The model a request runs on: the catalog's title model for a title request,
// when that model accepts the effort the request asks for.
export function runModelFor(body, asked, models) {
  const title=models.title;
  if(!title||title===asked||!isTitleRequest(body))return asked;
  const effort=body.reasoning?.effort;
  return !title.efforts.length||effort==null||title.efforts.includes(effort)?title:asked;
}

// The desktop's own helpers, such as the line that describes a chat, ask for
// an OpenAI model by name: gpt-6-luna in desktop 26.1111. In the separate
// window a new helper thread never shows this, because the engine replaces a
// model the provider does not list with the provider's default. A helper that
// forks a chat keeps the name, and the bridge refused it. Such a request runs
// on the catalog's title model when its thread source is one of these helpers
// and it asks for a structured answer, which is how they read their result.
// Every other request for a model outside the catalog is still refused, so no
// work the user asked for runs on a model they did not choose. The approvals
// reviewer (codex-auto-review) and the helper that checks the desktop's own
// suggestions are left out on purpose: each is a judgment written for one
// model.
export const HELPER_SOURCES=new Set(['thread_title','thread_description','thread_summary','commit_message','pull_request_message','commit_pull_request_message']);
export function helperModelFor(body, metadata, models) {
  return models.title&&HELPER_SOURCES.has(metadata?.thread_source)&&outputSchema(body)?models.title:null;
}

// After each reply the desktop asks the chat's model to guess the user's next
// message for the composer: a new thread with the whole conversation and a
// closing request for one line of JSON. Each guess imported the chat into a
// fresh session. In the separate-window bridge from December 11 to 17, 2026,
// 137 guesses wrote 25.4M tokens to the prompt cache, one of them 200,292
// tokens for 249 tokens of output, and 51 of the 76 idle compactions that week went to their threads,
// which nothing resumes. A guess runs on the catalog's prediction_model (the
// title model without one), at low effort, from the recent messages only, with
// no tools, images or cache write.
export const PREDICTION_SOURCE='composer_predictions';
// The home screen's suggestions: the app starts a turn with tools on its own
// when a window opens. In the separate window it asks the first model in the
// picker, and on December 22, 2026 that was Fable at medium effort, 60,000
// tokens in 20 seconds. It runs on the prediction model at low effort instead,
// with its tools, since it reads the user's files to find something to suggest.
export const SUGGESTIONS_SOURCE='ambient_suggestions';
export const PREDICTION_CHARS=24000,PREDICTION_MESSAGE_CHARS=4000;
export const PREDICTION_PROMPT='You suggest the next message for the user of ChatGPT Desktop to send. The recent messages of their conversation follow, shortened, and then the desktop\'s request. Reply with only the JSON the request asks for.';
// Context the desktop sends in user messages, which a guess does not need.
const DESKTOP_CONTEXT=/^(# AGENTS\.md instructions|<environment_context>|<user_instructions>|<permissions instructions>)/;
const shortened=(text,max)=>text.length<=max?text:text.slice(0,max/2)+'\n[… '+(text.length-max)+' characters left out …]\n'+text.slice(-max/2);
// The request is the last user message. Before it go the newest user and
// assistant messages that fit PREDICTION_CHARS, each cut to its start and end.
export function predictionInput(input) {
  const last=input.findLastIndex(isUser);
  if(last<0)return input;
  const kept=[];let chars=0;
  for(let i=last-1;i>=0&&chars<PREDICTION_CHARS;i--) {
    const x=input[i];
    if(x.type!=='message'||!['user','assistant'].includes(x.role))continue;
    const blocks=contentBlocks(x.content);
    const images=blocks.filter(c=>c.type==='image').length;
    const text=[...blocks.filter(c=>c.type==='text'&&!DESKTOP_CONTEXT.test(c.text.trimStart())).map(c=>c.text),...(images?['[The message had '+(images===1?'an image':images+' images')+'.]']:[])].join('\n').trim();
    if(!text)continue;
    const short=shortened(text,PREDICTION_MESSAGE_CHARS);
    kept.unshift({type:'message',role:x.role,content:[{type:x.role==='user'?'input_text':'output_text',text:short}]});
    chars+=short.length;
  }
  return [...kept,...input.slice(last).filter(x=>!isDeveloper(x))];
}

// Claude Code ends a turn with an API error that says this when a model's
// safety classifier flags the message and Claude Code does not retry it on
// another model.
export const isSafetyFlag=said=>/safeguards flagged this message/i.test(said??'');
// The bridge keeps the model the user picked, so it names a catalog model to
// switch to instead: Mythos, which is Fable without its added safety measures,
// if the catalog lists it, and otherwise Haiku, which runs without these
// classifiers.
export function safetyFlagNote(model, models, said) {
  const other=[/mythos/,/haiku/].map(kind=>models.list.find(m=>m!==model&&kind.test(m.claude_model))).find(Boolean);
  return `${model.display_name}'s safety filter flagged this message, so it did not reply. The bridge runs only the model you picked, so Claude Code does not retry on an older model. To continue, switch this chat to ${other?.display_name??'another model'} or rephrase the message.\n\n${said}`;
}

// Claude Code reports a plan limit in two forms. usage_limit_reached is the
// session limit, the weekly limit or a limit for one model.
// model_requires_usage_credits is a model that runs on usage credits when its
// included allowance is used up or the plan gives it none (Claude Code 2.1.321).
export const PLAN_LIMIT_ERRORS=new Set(['usage_limit_reached','model_requires_usage_credits']);
const LIMIT_NAMES={five_hour:'the 5-hour session limit',seven_day:'the weekly limit',seven_day_opus:'the weekly Opus limit',seven_day_sonnet:'the weekly Sonnet limit',seven_day_overage_included:'the weekly allowance that Fable and Mythos share'};
// With limitApiKeyCommand set, the bridge continues on that API key at a plan
// limit. A model the key cannot run ("api_key": false) stops instead, and this
// note says why, when the limit resets, and which models continue: the first
// two in the picker that the key can run.
export function planLimitNote(model, models, info, said, {now=Date.now(), timeZone}={}) {
  const at=(info?.resetsAt??0)*1000;
  const part=options=>new Intl.DateTimeFormat('en-US',{timeZone,...options}).format(at).replace(/\u202f/g,' ');
  const resets=at>now?`, which resets ${part({weekday:'long'})} at ${part({hour:'numeric',minute:'2-digit',timeZoneName:'short'})}`:'';
  const others=models.list.filter(m=>m!==model&&m.api_key!==false&&!m.runner).slice(0,2).map(m=>m.display_name);
  return `${model.display_name} reached ${LIMIT_NAMES[info?.rateLimitType]??'a plan limit'}${resets}. The bridge's API key cannot run ${model.display_name}, so the turn stopped. To continue${resets?' before then':''}, switch this chat to ${others.join(' or ')||'another model'}.\n\n${said}`;
}
// The key took over at a plan limit and has no credit left. The API's own
// message names only the key, and the plan works again after the reset.
export const NO_CREDIT = /credit balance is too low/i;
export function noCreditNote(model, until, said, {timeZone}={}) {
  const part=options=>new Intl.DateTimeFormat('en-US',{timeZone,...options}).format(until).replace(/\u202f/g,' ');
  return `${model.display_name} is at your plan's limit until ${part({weekday:'long'})} at ${part({hour:'numeric',minute:'2-digit',timeZoneName:'short'})}, and the API key that took over has no credit left. Send a message after that time to continue on your plan, or add credit to the key.

${said}`;
}
// The bridge has spent what limitApiKeyMonthlyUsd lets it spend on the key (see key-budget.mjs).
export function keyBudgetNote(model, until, budget, said, {timeZone}={}) {
  const part=(at,options)=>new Intl.DateTimeFormat('en-US',{timeZone,...options}).format(at).replace(/\u202f/g,' ');
  const amount='$'+(Number.isInteger(budget.limit)?budget.limit:budget.limit.toFixed(2));
  const why=budget.limit?`the bridge has spent the ${amount} it may use on the API key until ${part(budget.cycle().end,{month:'long',day:'numeric'})}`:'the bridge may spend nothing on the API key';
  return `${model.display_name} is at your plan's limit until ${part(until,{weekday:'long'})} at ${part(until,{hour:'numeric',minute:'2-digit',timeZoneName:'short'})}, and ${why}. Send a message once your plan is back to continue.

${said}`;
}

// A checkpoint belongs to the bridge, not to one model, so a thread can switch
// between Claude models and still continue from it.
export function sealCheckpoint(summary, token) {
  const iv=randomBytes(12), key=createHash('sha256').update(token).digest();
  const cipher=createCipheriv('aes-256-gcm',key,iv);
  const bytes=Buffer.concat([cipher.update(JSON.stringify({version:2,summary}),'utf8'),cipher.final()]);
  return 'claude-bridge-v1:'+Buffer.concat([iv,cipher.getAuthTag(),bytes]).toString('base64url');
}
export function openCheckpoint(value, token) {
  if(!value.startsWith('claude-bridge-v1:'))throw new Error('This checkpoint was created by another provider. Start a new Claude task.');
  const bytes=Buffer.from(value.slice('claude-bridge-v1:'.length),'base64url');
  const decipher=createDecipheriv('aes-256-gcm',createHash('sha256').update(token).digest(),bytes.subarray(0,12));
  decipher.setAuthTag(bytes.subarray(12,28));
  const data=JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]).toString());
  if(![1,2].includes(data.version)||typeof data.summary!=='string')throw new Error('Invalid compaction checkpoint.');
  return data.summary;
}
export const checkpointPrompt = summary => '<context_checkpoint>\n'+summary+'\n</context_checkpoint>\nContinue the existing task from this checkpoint.';

// A checkpoint sealed under another bridge token, as after a reinstall that
// deleted the data folder, cannot be opened. The thread goes on from the
// messages kept after it instead of failing on every request.
export function checkpointText(value, token) {
  try {return checkpointPrompt(openCheckpoint(value, token));}
  catch {return '<context_checkpoint>Earlier conversation was compacted by Claude, but its summary was sealed by an earlier installation of the bridge and cannot be read here; the messages kept after it follow. Ask the user if something important is missing.</context_checkpoint>';}
}

// Codex constrains GPT's apply_patch output with a Lark grammar that an MCP
// schema cannot carry, and documents the tool only as FREEFORM. Without the
// format, Opus left out *** End Patch or sent two patches in one call.
export const APPLY_PATCH_GUIDE=`apply_patch input format. The input is the raw patch text:
*** Begin Patch
*** Update File: path/to/file.py
@@ def a_line_near_the_change():
 unchanged context line (starts with one space)
-line to remove, exactly as it appears in the file
+line to add
 unchanged context line
*** Add File: path/to/new_file.txt
+every line of the new file starts with +
*** Delete File: path/to/old_file.txt
*** End Patch
Rules: the first line is *** Begin Patch and the last line is exactly *** End Patch. Inside an Update File section every line starts with a space, - or +. Context and - lines must match the current file exactly, including indentation. Give about 3 unchanged lines before and after each change and start a new @@ section for each separate place in the file; the @@ text is optional and only helps locate the change. Paths are absolute or relative to the working directory. To rename, put *** Move to: new/path right after the Update File line.`;
// In code mode Opus passes patches and scripts as JavaScript strings. File
// content with backticks or ${...} broke template literals.
// Opus batches several commands per cell. One oversized result (grep on a
// one-line JSON file) pushed the whole cell past its budget and the middle cut
// hid the other commands' results.
export const EXEC_OUTPUT_NOTE='Everything one exec cell prints shares one output budget (max_output_tokens, 10,000 tokens by default), and the host cuts text from the middle when it is exceeded. When a cell runs several commands, keep each result small (head, grep -c, wc -l, or max_output_tokens on each exec_command) and run anything that may print a lot, such as grep on a minified or single-line file, in its own cell, so one large result cannot hide the others.';
export const EXEC_OUTPUT_NOTE_WINDOWS=EXEC_OUTPUT_NOTE.replace('head, grep -c, wc -l,','Select-Object -First, Measure-Object -Line,').replace('such as grep on','such as Select-String on');
export const EXEC_STRING_NOTE='In exec, JavaScript template literals interpret backslashes, backticks and ${...}. When a patch, file body or shell script contains any of them, escape them (\\\\, \\`, \\${) or build the string without a template literal, so the text reaches the tool unchanged.';
// The desktop puts these rules in its shell tool's description when that shell
// is PowerShell. In WSL it runs bash, so the bridge's own system does not tell.
const usesPowerShell=t=>/\bWindows safety rules\b/i.test(t?.description??'');
const APPLY_PATCH_DOC='The `apply_patch` tool can be used to edit files. This is a FREEFORM tool, so do not wrap the patch in JSON.';

function toolDescription(t) {
  const description=t.description??'';
  if(t.type!=='custom')return description;
  if(t.name==='apply_patch')return description+'\n\n'+APPLY_PATCH_GUIDE;
  if(t.name==='exec'&&description.includes('apply_patch')) {
    const withGuide=description.includes(APPLY_PATCH_DOC)?description.replace(APPLY_PATCH_DOC,APPLY_PATCH_DOC+'\n\n'+APPLY_PATCH_GUIDE):description+'\n\n'+APPLY_PATCH_GUIDE;
    return withGuide+'\n\n'+EXEC_STRING_NOTE+'\n\n'+(usesPowerShell(t)?EXEC_OUTPUT_NOTE_WINDOWS:EXEC_OUTPUT_NOTE);
  }
  return description;
}

export function normalizeTools(tools = [], namespace = '') {
  return tools.flatMap(t => {
    if (t.type === 'namespace') return normalizeTools(t.tools, t.name);
    if (!['function', 'custom'].includes(t.type)) {
      throw new Error(`Unsupported provider-native tool: ${t.type}. Expose it through the desktop tool runtime.`);
    }
    const originalName = namespace ? `${namespace}.${t.name}` : t.name;
    const name = originalName.replace(/[^a-zA-Z0-9_-]/g, '_');
    return [{ name, originalName, hostName:t.name, namespace:namespace||undefined, type: t.type, description: toolDescription(t),
      inputSchema: t.type === 'custom'
        ? {type: 'object', properties: {input: {type: 'string', description: 'The exact raw tool input. Do not add code fences.'}}, required: ['input'], additionalProperties: false}
        : t.parameters ?? {type: 'object', properties: {}},
    }];
  });
}

export function imageBlock(url) {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/.exec(url ?? '');
  if (!match) throw new Error('An image must be supplied inline as a data URL; remote images are not silently discarded.');
  return {type: 'image', source: {type: 'base64', media_type: match[1], data: match[2]}};
}

// An image from the user's ChatGPT files arrives as a file id that only
// OpenAI can open. Failing on it broke the thread for Claude for good, since
// every later request carries it, even one GPT answered first.
const fileImageNote = id => `[An image from the user's ChatGPT files (${id}) was attached here. Claude cannot open ChatGPT files, so it is not shown. If it matters, ask the user to attach the image itself.]`;
// With sent, an image the bridge prepared for its size is the prepared copy.
// Matching a thread's history always reads the original.
export function contentBlocks(content, {sent = false} = {}) {
  if (typeof content === 'string') return [{type: 'text', text: content}];
  return (content ?? []).map(c => {
    if (['input_text', 'output_text', 'text'].includes(c.type)) return {type: 'text', text: c.text};
    if (c.type === 'input_image' && !c.image_url && typeof c.file_id === 'string') return {type: 'text', text: fileImageNote(c.file_id)};
    if (sent && fittedUrl(c)) return imageBlock(fittedUrl(c));
    if (c.type === 'input_image') return imageBlock(c.image_url);
    if (c.type === 'image' && c.data) return {type: 'image', source: {type: 'base64', media_type: c.mimeType, data: c.data}};
    // GPT's refusals stay in a shared thread's history.
    if (c.type === 'refusal') return {type: 'text', text: `[Refused: ${c.refusal ?? ''}]`};
    // Any other part is shown as text rather than dropped or failing the
    // thread on every request. Long values such as file data are left out.
    return {type: 'text', text: JSON.stringify({content_part: c}, (k, v) => typeof v === 'string' && v.length > 2000 ? `[${v.length} characters left out]` : v)};
  });
}

export function mcpResult(output) {
  return {content: contentBlocks(output, {sent: true}).map(c => c.type === 'image'
    ? {type: 'image', data: c.source.data, mimeType: c.source.media_type} : c)};
}

export const isResult = item => ['function_call_output', 'custom_tool_call_output'].includes(item.type);
// The desktop delivers a message from another thread (send_message_to_thread,
// a thread that create_thread or handoff_thread started) as a turn's tool
// output: a function_call_output with name and namespace and no call_id, which
// no call of this model made. For the receiving thread it is new input.
// MCP apps and interactive widgets share context the same way, before a turn
// starts (thread/inject_items): a call the desktop writes itself, named
// untrusted_input with a call id untrusted_input_… or visualization_state_…,
// and its output. Neither Claude nor another model made that call.
export const isHostCall = item => item.type === 'function_call' && item.name === 'untrusted_input';
// The first response to a chat that returns after its prompt cache expired,
// while an idle checkpoint waits. The desktop compacts only between requests,
// before a turn when the size it was told last is at its limit and after a
// response that calls a tool. This call names no tool, so the desktop answers
// it with "unsupported call", sees the limit and compacts at once, and that
// compaction gets the checkpoint. The turn then runs in the new context
// window, below the desktop's compaction mark, and Claude starts once.
// The desktop shows neither the call nor its answer, and the bridge drops
// both from every request it reads.
export const CHECKPOINT_CALL = 'claude_bridge_checkpoint';
export const isCheckpointCall = item => item?.type === 'function_call' && item.name === CHECKPOINT_CALL ||
  item?.type === 'function_call_output' && String(item.call_id ?? '').startsWith('call_' + CHECKPOINT_CALL + '_');
const HOST_CALL_ID = /^(untrusted_input|visualization_state)_/;
export const isHostOutput = item => isResult(item) && (item.call_id == null || HOST_CALL_ID.test(item.call_id));
// Output of a tool call this conversation made.
export const isCallResult = item => isResult(item) && !isHostOutput(item);
// Multi-agent v2 delivers tasks and results between agents as agent_message
// items. For the receiving agent they are new input, like a user message.
export const isIncoming = item => item.type === 'agent_message' || (item.type === 'message' && item.role === 'user') || isHostOutput(item);
const isSetting = item => item.type === 'configuration_update';
export const inputKey = item => item.id ?? digest(item.content ?? item.output);
const hostOutputText = item => {
  const tool = item.call_id == null ? [item.namespace, item.name].filter(Boolean).join('.') || 'unknown' : 'untrusted_input';
  return `<host_tool_output tool="${tool}">The host delivered this as the output of ${tool}, which you did not call. It is new input for you, such as a message from another task or what an app shared.`;
};
// The desktop adds developer notes as a thread goes on (the date, skills, the
// open page, an image resize, an interrupted turn), and GPT reads each where it
// appears. Only those before the conversation starts form Claude's system prompt.
// Folding later ones in changed the prompt mid-thread, which rebuilt a live
// tool cycle or made Claude rewrite the whole prompt cache on the next turn.
export const isDeveloper = item => item.type === 'message' && ['developer', 'system'].includes(item.role);
const leadingEnd = input => {const i = input.findIndex(x => !isDeveloper(x)); return i < 0 ? input.length : i;};
// The payload arrives as encrypted_content; with this provider it holds the
// plain text the sending agent wrote.
function agentMessageText(item) {
  const body = (item.content ?? []).map(c => c.type === 'encrypted_content' ? c.encrypted_content : c.text ?? '').join('');
  return `<agent_message author="${item.author}" recipient="${item.recipient}">\n${body}\n</agent_message>`;
}
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])])) : value;
// A search the bridge ran for Claude is display only: Claude Code has the
// call and its result, and history matching does not depend on whether the
// desktop keeps the item.
export const isBridgeSearch = item => item.type === 'web_search_call' && isBridgeId(item.id);
export const semantic = memo(comparable);
function comparable(item) {
  if (['reasoning','compaction_trigger'].includes(item.type) || item.type==='message'&&['system','developer'].includes(item.role) || isBridgeSearch(item)) return null;
  const {id, status, phase, channel, internal_chat_message_metadata_passthrough, ...value} = item;
  if(value.type==='message')value.content=contentBlocks(value.content);
  if(isResult(value))value.output=contentBlocks(value.output);
  if(value.type==='function_call') {
    try{value.arguments=JSON.parse(value.arguments);}catch{}
  }
  return stable(value);
}
export const historyItems = input => input.map(semantic).filter(Boolean);
export const historyFingerprint = input => listDigest(historyItems(input));
export const historyStamp = input => {const items=historyItems(input);return {length:items.length,fingerprint:listDigest(items)};};
export const extendsHistory = (input, stamp) => {
  const history=historyItems(input);
  return !!stamp && history.length>=stamp.length && listDigest(history.slice(0,stamp.length))===stamp.fingerprint;
};
// A session whose history no longer matches the desktop's request is rebuilt
// from the transcript, which writes the whole prompt cache again. The stamp
// alone says only that something differs. A short digest of each run of 8
// history items, saved beside the stamp, shows where: the log line of a
// rebuild names the first run that differs and the kinds of items the request
// has there, never their content.
export const HISTORY_MARK_SIZE=8;
const markOf=memoRun(items=>digest(items).slice(0,10));
export function historyMarks(input) {
  const items=historyItems(input);const marks=[];
  for(let i=0;i+HISTORY_MARK_SIZE<=items.length;i+=HISTORY_MARK_SIZE)marks.push(markOf(items.slice(i,i+HISTORY_MARK_SIZE)));
  return marks;
}
// items and was: the length of the request's history and of the stamped one.
// at: the index of the first item that may differ. exact: the difference is
// within the 8 items from there; otherwise it is at or after that index, in
// the part the marks do not cover.
export function historyDifference(input, stamp, marks) {
  const items=historyItems(input);const was=stamp?.length??0;
  if(!Array.isArray(marks))return {items:items.length,was};
  const runs=Math.min(Math.floor(Math.min(was,items.length)/HISTORY_MARK_SIZE),marks.length);
  let i=0;while(i<runs&&markOf(items.slice(i*HISTORY_MARK_SIZE,(i+1)*HISTORY_MARK_SIZE))===marks[i])i++;
  const at=i*HISTORY_MARK_SIZE;
  return {items:items.length,was,at,exact:i<runs,kinds:items.slice(at,at+HISTORY_MARK_SIZE).map(x=>x.type==='message'?`message:${x.role}`:String(x.type))};
}
// Developer notes after the start of the conversation and after the history a
// stamp covers, so a note reaches Claude once, where the desktop placed it.
// Index just past the input items a history stamp covers.
export function historyEnd(input, stamp) {
  if (!stamp?.length) return 0;
  let n = 0;
  for (const [i, x] of input.entries()) if (semantic(x) && ++n === stamp.length) return i + 1;
  return input.length;
}
export function newNotes(input, stamp) {
  const from = historyEnd(input, stamp);
  const start = leadingEnd(input);
  return input.filter((x, i) => i > start && i >= from && isDeveloper(x));
}
// In picker mode GPT can answer between two Claude turns. Its messages and
// tool activity after the history a stamp covers are what the native session
// never saw. Reasoning items are encrypted for GPT and are left out. The
// runtime (0.179) puts a configuration_update after a new message, which is
// the app's own record and no turn.
export function otherModelTurns(input, stamp) {
  const since = input.slice(historyEnd(input, stamp));
  return since.some(x => !isIncoming(x) && !isDeveloper(x) && !isHostCall(x) && !isBridgeSearch(x) && !isSetting(x) && !['reasoning', 'compaction_trigger'].includes(x.type)) ? since : null;
}
// After a stopped Claude turn the desktop keeps Claude's partial answer and
// calls, which carry the bridge's ids. Anything else the model side added is
// another model's: before the stop is resumed, its turns and the messages that
// asked for them are split off, so they reach Claude as the other model's.
export function otherModelAfterStop(input, stamp) {
  const since = input.slice(historyEnd(input, stamp));
  // A call can come before the stamp and its output after it. Claude Code's
  // own call ids start with toolu_.
  const claudeCalls = new Set(input.filter(x => x.call_id && (isBridgeId(x.id) || /^toolu_/.test(x.call_id))).map(x => x.call_id));
  const first = since.findIndex(x => !isIncoming(x) && !isDeveloper(x) && !isHostCall(x) && !isSetting(x) && !isBridgeId(x.id)
    && !['reasoning', 'compaction_trigger'].includes(x.type) && !(isResult(x) && claudeCalls.has(x.call_id)));
  if (first < 0) return null;
  let start = first;
  while (start > 0 && isIncoming(since[start-1])) start--;
  return {before: since.slice(0, start), after: since.slice(start)};
}
export const OTHER_MODEL_NOTE = '<other_model_turns>Another model continued this conversation after your last turn. Its messages and tool activity follow as history, then the new message.</other_model_turns>';
// Since about December 4, 2026 (desktop 0.174) the desktop adds a
// <command_sessions> note each time a command session starts or ends. Each
// note replaces the one before it and only states what the tool results also
// say. Sent alone, each one became a steering message that asked for a reply. A snapshot now goes only with a user or agent
// message, and only the newest one.
const SESSIONS_NOTE = /^\s*<command_sessions>/;
export const isSessionsNote = item => isDeveloper(item) && SESSIONS_NOTE.test((item.content ?? []).map(c => c.text ?? '').join(''));
export function steerItems(items) {
  if (!items.some(x => !isSessionsNote(x))) return [];
  const last = items.findLast(isSessionsNote);
  return items.filter(x => !isSessionsNote(x) || x === last);
}
// What the desktop added after a stopped turn that its native session never
// received: user and agent messages, developer notes (the desktop notes the
// interruption) and host tool output that was not relayed. Claude Code already
// recorded its own answer and tool calls, finished or not.
export function afterStop(input, stamp, seen = [], delivered = []) {
  if (!extendsHistory(input, stamp)) return null;
  return input.slice(historyEnd(input, stamp)).filter(x =>
    isIncoming(x) ? !seen.includes(inputKey(x)) : isResult(x) ? !delivered.includes(x.call_id) : isDeveloper(x));
}
// When the user edits or withdraws a message that was stopped before it was
// answered, the desktop drops the stopped turn and sends the conversation as it
// stood before that turn plus a new message. The new items, when the request
// is exactly that: the earlier history unchanged, then only new user or agent
// messages and developer notes.
export function afterWithdrawn(input, stamp, seen = []) {
  if (!stamp || !extendsHistory(input, stamp)) return null;
  const added = input.slice(historyEnd(input, stamp));
  if (!added.every(x => isIncoming(x) || isDeveloper(x) || isBridgeSearch(x)) || !added.some(x => isIncoming(x) && !seen.includes(inputKey(x)))) return null;
  return added;
}
// Why a turn ended unfinished, besides a Stop. An API error (an overload, a
// usage limit, an expired login) ends the turn after Claude Code has recorded
// its input. Claude Code can also exit on its own while the host runs a tool,
// as when a restart signals it before the bridge.
export const API_FAILED = 'api_error';
export const CLAUDE_EXITED = 'claude_exited';
// The plan's limit reset while a turn ran on the API key, and the bridge moved
// the turn back to the plan.
export const PLAN_RESET = 'plan_limit_reset';
const RESTART = 'Bridge shutting down.';
// Claude Code marks a stopped turn's unanswered tool calls as rejected by the
// user and the turn as interrupted by the user. When the host or a restart
// stopped it, Opus took the marks at their word: 4 of 4 checkpoints of a turn
// paused for compaction said the user had rejected the calls, and each next
// window waited for the user instead of carrying on.
const STOP_MARKS='The user did not reject, stop or interrupt anything. Claude Code wrote the "The user doesn\'t want to proceed" tool results, "[Request interrupted by user for tool use]" and any "No response requested." reply because of this, not because of anything the user did.';
// The desktop notes a Stop as <turn_aborted>. A restart can cut off a turn the
// user had already stopped, and then the user did stop it.
export const userStopped = items => items.some(x => isDeveloper(x) && contentBlocks(x.content).some(c => c.text?.includes('<turn_aborted')));
const hostStopped = (items, reason) => ['compacted_mid_turn', RESTART, CLAUDE_EXITED, PLAN_RESET].includes(reason) && !userStopped(items);
// Claude Code answers the call it was waiting on with an error such as "MCP
// server is not connected" when it is terminated, or as rejected when it is
// interrupted.
const EXIT_MARKS = 'Claude Code stopped waiting for a host tool call, for example because a bridge restart stopped it. '+STOP_MARKS+' An error for that call, such as "MCP server is not connected", also came from this, not from the host.';
const failedNote = ({status}) => `ended with an API error${status ? ` (status ${status})` : ''} before it finished. The user did not stop it, and the conversation up to the error is intact.`;
// A compaction that forks a stopped turn sees the same marks. Without a note,
// the checkpoint could record calls the host ran as never run.
export function stoppedTurnNote(items, {reason, sent = 0, status}) {
  const ran = items.filter(isCallResult).length;
  if (reason === API_FAILED)
    return [{type: 'text', text: `<turn_stopped>Your turn here ${failedNote({status})}${ran ? ' The host ran each tool call whose output follows.' : ''} The checkpoint should record the task as still in progress, continuing from here.</turn_stopped>`}];
  if (!hostStopped(items, reason))
    return ran ? [{type: 'text', text: '<turn_stopped>Your turn was stopped before it finished. A tool call shown as rejected or interrupted ran in the host if output for it follows.</turn_stopped>'}] : [];
  const parts = [reason === 'compacted_mid_turn' ? 'The host paused your turn here to compact the conversation.' : reason === CLAUDE_EXITED ? 'Your turn was cut off here. '+EXIT_MARKS : reason === PLAN_RESET ? 'The bridge restarted your turn here to switch how it is billed.' : 'Your turn was cut off here by a bridge restart.', ...(reason === CLAUDE_EXITED ? [] : [STOP_MARKS])];
  if (ran) parts.push('The host ran each tool call whose output follows, so that output is the call\'s normal result.');
  if (ran < sent) parts.push('A call shown as rejected with no output here may have run in part or in full, so the checkpoint should say to check its effects before relying on it or running it again.');
  parts.push('The checkpoint should leave out the pause and these marks, and record the task as still in progress, continuing from here.');
  return [{type: 'text', text: `<turn_stopped>${parts.join(' ')}</turn_stopped>`}];
}
// A message sent while a response streams makes the desktop cancel the
// response and sample again with the message appended, a mid-turn message with
// no <turn_aborted> note. Told the turn was stopped, Opus answered the message
// and waited for a go: 44 of 48 such resumes from October 9 to 11, 2026 carried
// only the message.
export const resampledSteer = (items, reason) => reason === 'Desktop cancelled or disconnected.' && items.some(isIncoming) && !items.some(isCallResult) && !userStopped(items);
export function resumeAfterStop(items, {reason, sent = 0, status}, {more = false} = {}) {
  if (resampledSteer(items, reason)) {
    // The same test as steeringPrompt, so this note and the one after the
    // items agree on whether the user wrote anything.
    const users = items.filter(isUser), refresh = users.length > 0 && users.every(isAgentsRefresh), alone = refresh && items.filter(isIncoming).every(isAgentsRefresh);
    const parts = [`The desktop restarted your response to deliver the ${alone ? 'updated AGENTS.md instructions below, which it sent on its own' : refresh ? 'items below, among them updated AGENTS.md instructions that it sent on its own' : 'message below, which the user sent while you were working'}. The user did not stop you: Claude Code marked the response as interrupted by the user because of this restart, and wrote any "No response requested." reply for the same reason. You did not send that reply, and the user did not see it.`];
    if (sent) parts.push('A tool call shown as rejected had already reached the host, which may have run it in part or in full. Check its effects before relying on it or running it again.');
    parts.push(alone ? 'Carry on with the task under the updated instructions.' : refresh ? 'Carry on with the task, taking them into account.' : 'Carry on with the task, taking the message into account.');
    return [{type: 'text', text: `<turn_stopped>${parts.join(' ')}</turn_stopped>`}, ...steeringPrompt(items)];
  }
  const parts = [reason === API_FAILED ? 'Your previous attempt at this turn '+failedNote({status})
    : !hostStopped(items, reason) ? 'Your previous turn was stopped before it finished.'
    : reason === CLAUDE_EXITED ? 'Your previous turn was cut off. '+EXIT_MARKS
    : reason === 'compacted_mid_turn' ? 'Your previous turn was paused for a compaction that did not finish. '+STOP_MARKS
    : reason === PLAN_RESET ? 'The bridge restarted this turn to switch how it is billed, and it goes on here. The user sees one unbroken reply, so there is no need to mention it. '+STOP_MARKS
    : 'Your previous turn was cut off by a bridge restart. '+STOP_MARKS];
  if (items.some(isCallResult)) parts.push('A tool call shown as rejected or interrupted may still have run in the host. The output the host recorded follows.');
  else if (sent) parts.push('A tool call shown as rejected had already reached the host, which may have run it in part or in full. Check its effects before relying on it or running it again.');
  if (!items.some(isIncoming) && !more) parts.push('Continue the task from where it stopped.');
  return [{type: 'text', text: `<turn_stopped>${parts.join(' ')}</turn_stopped>`},
    ...items.flatMap(x => userInput([x], {replay: isCallResult(x), prefix: false}))];
}

// Claude Code adds its own environment note naming the bridge's private empty
// folder as the working directory, which contradicts the desktop's cwd.
const CWD_NOTE='Claude Code’s environment note names a private empty folder as the working directory. Ignore it: the working directory is the cwd in <environment_context>.';
// Codex refuses rm -f style commands outright when approvals are off. Opus
// habitually cleans up with rm -rf, which lost whole chained commands.
const HOST_POLICY_NOTE='The host refuses any shell command containing rm -f or rm -rf, and refuses the whole command line, including anything chained with it. Use rm -r, plain rm or trash instead.';
// On Windows with ChatGPT 26.1218.5643 the host stopped Remove-Item -Recurse
// -Force, and rm with -Force, for approval, and refused both when nobody could
// approve. The same commands without -Force ran.
const HOST_POLICY_NOTE_WINDOWS='The host stops Remove-Item or rm with -Recurse and -Force for approval, and refuses the whole command line when it cannot ask, including anything chained with it. Use Remove-Item -LiteralPath path -Recurse without -Force. The shell is PowerShell: in version 5.1, && and || do not exist, > and Set-Content do not write plain UTF-8, and Get-Content and Select-String garble accents, symbols and other scripts in UTF-8 files unless you add -Encoding UTF8. Read text files with it, and change them with apply_patch.';
// Benchmarks showed Opus reading PDFs as text only (missing an image stamp),
// then rendering pages next to the PDF inside the user's project, and losing
// time to background jobs the host kills when the command returns. Rendering
// every PDF cost about an image per page on long text-only files too, so the
// note says when the images matter.
const TOOL_HABITS_NOTE='Text extraction from a PDF misses stamps, scans and handwriting. When those may matter, render the pages to images in a new temporary directory (for example pdftoppm -png -r 100 file.pdf "$(mktemp -d)/page") and look at them with view_image. Keep the renders out of the user’s project. Background processes started with & or nohup are killed when the shell command returns, so run long jobs in the foreground with a timeout long enough to finish.';
// Windows has no pdftoppm of its own, and a process started with Start-Process
// kept running after the shell command returned.
const TOOL_HABITS_NOTE_WINDOWS='Text extraction from a PDF misses stamps, scans and handwriting. When those may matter, render the pages to images in a new folder under $env:TEMP, with pdftoppm or a PDF library if one is installed, and look at them with view_image. Keep the renders out of the user’s project. A process started with Start-Process -WindowStyle Hidden keeps running after the shell command returns: write its output to a file, and stop it when it is no longer needed.';
// Desktop 26.1007.71326 schedules yearly and monthly automation rules with
// BYHOUR read as UTC (daily and weekly rules use local time), and reschedules
// a heartbeat after it runs even with COUNT=1. On October 14 and 15, 2026 three
// one-time reminders written as yearly COUNT=1 rules never ran; a weekly
// heartbeat that deleted itself ran once at the local time. GPT's reminders
// are affected the same way, so this is a workaround for the app.
const SCHEDULE_NOTE='The desktop scheduler reads BYHOUR in yearly and monthly automation rules as UTC (daily and weekly rules use local time), and runs a heartbeat again after it fires even with COUNT=1. Start the prompt of a one-time heartbeat with deleting the automation named in the heartbeat\'s automation_id. Within the next seven days, write it as FREQ=WEEKLY with BYDAY and the local BYHOUR and BYMINUTE; for a later date, as a yearly rule with the month, day, hour and minute converted to UTC at the offset in effect on that date. A recurring monthly rule needs its hour in UTC too.';
const scheduleNote=(body,exec)=>nestedTools(exec).some(n=>n.endsWith('automation_update'))||(body.tools??[]).some(t=>String(t.name??'').endsWith('automation_update'))?SCHEDULE_NOTE:'';
const DEVELOPER_NOTE='Text inside <developer_message> tags in a user turn is a note from the host desktop with the authority of developer instructions. The user did not write it.';
// The app shows text before a tool call as progress commentary and the text
// that ends a turn as the answer. When the turn ends it folds all commentary
// under "Worked for", so an answer written before a last tool call is hidden.
// On November 8, 2026 Opus wrote 2,677 characters of recommendations, then the
// memory update the app's automation prompt asks for before its inbox
// directive, and the visible answer was one line. openai/codex#23221 reports
// the same with GPT.
const COMMON_NOTE='Do not simulate tool calls in text. Text before a tool call is progress commentary; text ending the turn is your answer. When the turn ends, the desktop folds all commentary out of view and shows only the answer, so make closing tool calls, such as memory or note updates, before you write the answer, and make the answer complete on its own. Preserve the user’s instructions and use only the tools provided.';
// Code mode documents these only inside exec. Opus still called some of them
// at the top level (12 of 269 sessions), got "No such tool" and had to write
// the whole payload again, once a 15K-character file costing 54 s.
const EXEC_ONLY_TOOLS=['exec_command','write_stdin','apply_patch','view_image','web__run'];
// The exec description documents every nested tool under a ### `name` heading,
// 61 of them in desktop 26.1007.71326: the desktop's own app tools
// (mcp__codex_app__…), MCP server tools, goals, clock__curr_time. From October
// 9 to 12, 2026 Opus called three app tools at the top level as well
// (set_thread_archived, attach_artifact, load_workspace_dependencies).
const nestedTools=exec=>[...new Set([...(exec?.description??'').matchAll(/^### `([^`]+)`/gm)].map(m=>m[1]))];
const joined=names=>names.length>1?names.slice(0,-1).join(', ')+' and '+names.at(-1):names[0];
const execOnlyNote=exec=>{
  const names=EXEC_ONLY_TOOLS.filter(n=>exec?.description?.includes('`'+n+'`'));
  const others=nestedTools(exec).filter(n=>!EXEC_ONLY_TOOLS.includes(n));
  if(!names.length&&!others.length)return '';
  const list=joined(names);
  const app=others.filter(n=>n.startsWith('mcp__codex_app__'));
  const examples=[app.find(n=>n.endsWith('__read_thread'))??app[0],others.find(n=>n.startsWith('mcp__')&&!app.includes(n)),others.find(n=>!n.startsWith('mcp__')&&n.includes('__'))].filter(Boolean);
  const rest=others.length?`${names.length?', and neither is any other tool the exec description documents':'Tools the exec description documents are not top-level tools here'}${examples.length?`, such as ${joined(examples)}`:''}`:'';
  const lead=names.length?`${list} are not top-level tools here${rest}`:rest;
  return ` ${lead}. Call them only from exec JavaScript as tools.<name>, for example await tools.${names[0]??others[0]}(...). A top-level call fails, and its whole input has to be written again.`;
};
const CHECKPOINT_RULES='Preserve the original objective, user requirements and preferences, decisions, exact file paths and identifiers, tool observations, changed files, completed work, failed attempts, outstanding work, and concrete next steps. Distinguish facts from assumptions. Preserve task-relevant numbers, phrases, constraints and corrections exactly. Do not execute the task or address the user. Output only the structured checkpoint, scaled to the conversation: a short conversation needs a short one.';
// Sent to a fork of the live session, which keeps its own system prompt so the
// prompt cache still covers the conversation.
// The fork still carries the thread's own instructions, such as "answer
// tersely", which shortened its checkpoints, so the request sets them aside.
// The desktop compacts a thread once the size the bridge reports reaches this
// share of the model's context window, which the catalog entries carry as
// auto_compact_token_limit.
export const compactLimit=model=>Math.floor(model.context_window*AUTO_COMPACT_SHARE);
export const COMPACTION_REQUEST='<compaction_request>The host is compacting this conversation to free context. Stop work on the task and do not call tools. Create a precise continuation checkpoint of the whole conversation so far, including any history shown above this request. The checkpoint replaces the conversation for whoever continues the work, so completeness matters more than brevity, and instructions about the length or style of answers to the user do not apply to it. Keep data the remaining work depends on, such as lists, tables, values, paths and identifiers, in full rather than as a pattern or a sample. Leave out the system prompt and tool list, which the host provides again. '+CHECKPOINT_RULES+'</compaction_request>';
// Standalone search exists only where the desktop turned it on: web__run
// inside exec, or a top-level web_run tool. In picker mode the app's OpenAI
// provider gives GPT its hosted web_search instead, which Claude cannot use.
export function offersWebSearch(tools = []) {
  const exec = tools.find(t => t.name === 'exec' && t.type === 'custom');
  if (exec) return String(exec.description ?? '').includes('`web__run`');
  return normalizeTools(tools.filter(t => ['function', 'custom', 'namespace'].includes(t.type))).some(t => t.name === 'web_run');
}
// The desktop's base prompt is written for GPT. Its commentary schedule asks
// for an update at least every 60 seconds, which Claude cannot time inside a
// turn, and in a month of Opus turns it gave 11,635 narration blocks for 1,412
// turns. Its boosters ("You MUST", "very frustrated", "critical ... follow them
// carefully", "Do NOT") make current Claude models apply the rule more widely
// than meant. Each line keeps its rule at normal volume. A line the desktop
// rewords is left as the desktop sends it.
export const PROMPT_REWRITES=[
  ['You MUST complete the work that is already authorized','Complete the work that is already authorized'],
  ['The user gets very frustrated when you stop and ask for confirmation or permission, so make sure to explicitly explain why you need the confirmation','Stopping to ask for confirmation or permission interrupts the user, so when you do ask, explain why you need the confirmation'],
  ['The following instructions are critical for you to be an effective collaborator, so follow them carefully. You should infer','The following instructions describe how to collaborate well. You should infer'],
  ['The user appreciates consistent, frequent communication during your turn, and should not be left without a commentary update for more than 60 seconds during ongoing work.','After that, post a short commentary update when you learn something that changes the picture, change direction, or start a long step.'],
  ['Do NOT send user facing questions in intermediate commentary messages. Do NOT put a final response in the commentary channel.','Do not send user facing questions in intermediate commentary messages, and do not put a final response in the commentary channel.'],
  // The desktop reworded its base prompt on December 12, 2026. Chats that
  // began before then keep the lines above.
  ['During ongoing work, aim to send a brief commentary update roughly every 60 seconds. Send the update at a natural time after the step you are working on. Then carry on with the task.','During ongoing work, send a brief commentary update when you learn something that changes the picture, change direction, or start a long step. Then carry on with the task.'],
  ['Do NOT send user-facing questions in intermediate commentary messages.','Do not send user-facing questions in intermediate commentary messages.'],
  ['You MUST repeat any such disclosures in the final answer.','Repeat any such disclosures in the final answer.'],
];
export const calmPrompt=text=>PROMPT_REWRITES.reduce((t,[from,to])=>t.replaceAll(from,to),text);
// A rewrite matches the desktop's exact words, so a reworded line passes
// through unchanged: four of the first five stopped matching on December 12
// and nothing said so for four days. These are the lines of a prompt that
// still shout or set a fixed update rate, for the log.
const LOUD=/\b(MUST|NEVER|ALWAYS|IMPORTANT|CRITICAL|D[Oo] NOT)\b|every 60 seconds|very frustrated/;
export const loudLines=text=>text.split('\n').filter(line=>LOUD.test(line)).map(line=>{const i=line.search(LOUD);return line.slice(Math.max(0,i-40),i+80);});
// A helper agent that runs another model than its parent gets the base prompt
// twice: once as the thread's own, and once more inside a <model_switch>
// block at the start of the next developer message. Once the line that names
// the model is set, the two are the same text: 27 of 103 helpers in November
// 2026 carried 18,000 to 22,000 characters twice. The block goes only when it repeats the
// text before it exactly. Eight more of those helpers held a second base that
// differed, and those keep both.
const SWITCH_OPEN='<model_switch>\nThe user was previously using a different model. Please continue the conversation according to the following instructions:\n\n';
export function withoutRepeatedSwitch(text) {
  const start=text.indexOf('\n\n<model_switch>\n');
  if(start<0)return text;
  const base=text.slice(0,start),block=SWITCH_OPEN+base+'\n</model_switch>\n';
  return base.trim()&&text.startsWith(block,start+2)?base+'\n\n'+text.slice(start+2+block.length):text;
}
// Web search inside exec goes by one of two names. Since December 18, 2026 many
// chats get the search_service connector in place of web__run, and a chat can
// change over between turns. Told to use web__run in such a chat, Opus called a
// tool that was gone. The name comes from the exec documentation the desktop
// sends with the turn, and the web__run text is the one chats already cached.
export const searchToolName=exec=>{const names=nestedTools(exec);return names.find(n=>n==='web__run')??names.find(n=>/(^|_)web_run$/.test(n))??null;};
function searchLine(exec,searching) {
  const name=searchToolName(exec),top=' There is no top-level web_run tool. ';
  if(name==='web__run')return 'Web search is available inside exec as tools.web__run, the host standalone OpenAI search service; its exec documentation lists the commands (search_query, open, find and others).'+top;
  if(name)return `Web search is available inside exec as tools.${name}, a hosted OpenAI search service; its exec documentation lists the commands. It takes the place of tools.web__run, which this chat does not have now, even if an earlier call used it.`+top;
  if(!searching)return '';
  return 'If you need web search, look inside exec for a tool in ALL_TOOLS whose name ends in web_run or web__run.'+top;
}
// The desktop offers its image tool inside exec, or as a tool of its own.
const hasImageTool=(body,exec)=>nestedTools(exec).some(n=>n.startsWith('image_gen'))||(body.tools??[]).some(t=>String(t.name??'').startsWith('image_gen'));
// name is the selected model's display name. webSearch is 'host' when the
// bridge relays the desktop's standalone web search (opt-in, separate
// window), 'bridge' when the bridge runs Claude's searches itself (picker
// mode, where the app gives GPT its hosted search), or false.
export function systemPrompt(body, {name, webSearch = false}) {
  if(body.__bridge_prediction)return PREDICTION_PROMPT;
  if(body.__bridge_compaction)return `You are the context compaction component for ${name}. Create a precise continuation checkpoint from the supplied conversation. `+CHECKPOINT_RULES;
  const developers = body.input.slice(0, leadingEnd(body.input));
  const exec=(body.tools??[]).find(t=>t.name==='exec'&&t.type==='custom');
  const search=webSearch==='bridge'
    ? 'Web search is the top-level web_run tool, a direct tool rather than one inside exec. It searches the web with the user\'s ChatGPT sign-in, and the user sees each search in the conversation. '
    : exec
    ? searchLine(exec,webSearch)
    : !webSearch||!offersWebSearch(body.tools)?''
    : 'Web search is the web_run tool, the host standalone OpenAI search service.';
  const powershell=(body.tools??[]).some(usesPowerShell);
  const tools=exec?search+'The exec tool accepts JavaScript in its input property.'+execOnlyNote(exec):search;
  // The desktop's base prompt is written for Codex. Its first line names the
  // selected model, but its personality section opens "As Codex, you are".
  // Since October 9, 2026 the desktop sends the base prompt as a leading
  // developer message with empty instructions, which the rename had missed,
  // so it covers every part and empty parts are left out.
  // In picker mode a thread that starts on GPT keeps GPT's base prompt, which
  // opens "You are Codex, an agent based on GPT-6.", for the whole thread; the
  // desktop names a later model only in a <model_switch> note in the history.
  // A thread that starts on Claude keeps that model's name in the same way,
  // after a switch to another Claude model and after an alias moves to a new
  // release, such as Fable 5.1 to Fable 5.2. The line names the model that runs.
  const desktop = calmPrompt([body.instructions ?? '', ...developers.map(x => contentBlocks(x.content).map(x => x.text).join('\n'))]
    .filter(x => x.trim()).join('\n\n')).replace(/^You are Codex\b[^\n]*/, () => identity(name)).replaceAll('As Codex, you are', 'You are')
    .replace(/You are Claude [^,\n]{1,40}, running as the main assistant in ChatGPT Desktop\./g, () => `You are ${name}, running as the main assistant in ChatGPT Desktop.`);
  return [body.__bridge_subagent?withoutRepeatedSwitch(desktop):desktop,
    [`You are ${name}, the main assistant. The chatgpt MCP tools are the tools of the host desktop runtime. Use their native schemas. The host executes them and applies its permissions.`, tools, hasImageTool(body,exec)?'':'image_gen is not available in this chat.', CWD_NOTE, ...(powershell?[HOST_POLICY_NOTE_WINDOWS,TOOL_HABITS_NOTE_WINDOWS]:[HOST_POLICY_NOTE,TOOL_HABITS_NOTE]), scheduleNote(body,exec), COMMON_NOTE, DEVELOPER_NOTE].filter(Boolean).join(' ')].filter(Boolean).join('\n\n');
}

// The desktop records a change of settings inside a chat, such as reasoning
// effort, as a configuration_update item. Shown as JSON, it read as noise, and
// one that followed an automation message hid that message's time note: 76
// items in the 30 days to December 8, 2026.
export function configurationText(x) {
  const effort=x.reasoning?.effort;
  const rest=Object.fromEntries(Object.entries(x).filter(([k])=>!['type','id','reasoning','guardian_metadata'].includes(k)));
  const parts=[...(effort?[`Reasoning effort for this chat is now ${effort}.`]:[]),...(Object.keys(rest).length?[`Chat settings changed: ${JSON.stringify(rest)}.`]:[])];
  return `<developer_message>${parts.join(' ')||'Chat settings changed.'}</developer_message>`;
}
// The desktop lists a connector, mcp__codex_apps__search_service ("Tool for
// accessing the internet"), among its deferred tool namespaces, and drops and
// restores it between turns: 64 removal notes in 12 days to December 17, 2026.
// Opus read one as the loss of web search and answered from memory ("Web
// search wasn't available to me this turn"), though search still worked. Since
// December 18 the note can also mean that the connector left the deferred list
// because exec now documents it directly, in place of web__run. The system
// prompt, written again for each turn, names the one the chat has.
const REMOVED_NAMESPACES = /Removed deferred tool namespaces:\n((?:- .*(?:\n|$))+)/;
export const searchConnectorRemoved = text => /search_service|accessing the internet/i.test(REMOVED_NAMESPACES.exec(text)?.[1] ?? '');
export const SEARCH_STAYS_NOTE = '[Note from the bridge that runs this chat: the search_service change above is about one connector. If your system prompt names a web search tool, that tool still works, even if earlier calls in this chat used another.]';
// GPT's calls carry an encrypted_content only OpenAI can open, about 500
// characters and nearly as many tokens each, and the desktop adds ids and
// timing to every item. Claude can use none of it, so a replay leaves it out.
// The call_id stays, since it pairs a call with its result.
// A status other than completed stays too, since it says the call failed.
const replayedCall=({id,status,encrypted_content,internal_chat_message_metadata_passthrough,...call})=>status&&status!=='completed'?{...call,status}:call;
// Given the whole input (prefix), the leading developer messages are the
// system prompt and are skipped. Given only new items, every note is rendered.
export function userInput(items, {replay = false, prefix = true} = {}) {
  const out = [];
  const start = prefix ? leadingEnd(items) : 0;
  for (const [i, x] of items.entries()) {
    if (['reasoning','compaction_trigger'].includes(x.type) || isHostCall(x) || (isDeveloper(x) && i < start)) continue;
    if (isDeveloper(x) && !replay) {
      const blocks = contentBlocks(x.content);
      out.push({type: 'text', text: '<developer_message>'}, ...blocks, ...(searchConnectorRemoved(blocks.map(c => c.text ?? '').join('\n')) ? [{type: 'text', text: SEARCH_STAYS_NOTE}] : []), {type: 'text', text: '</developer_message>'});
    } else if (x.type === 'message') {
      if (replay) out.push({type: 'text', text: `<history_message role="${x.role}">`});
      out.push(...contentBlocks(x.content, {sent: true}).map(c => x.role === 'user' && c.type === 'text' ? {...c, text: calmGoal(c.text)} : c));
      if (replay) out.push({type: 'text', text: '</history_message>'});
    } else if (x.type === 'agent_message') {
      out.push({type: 'text', text: agentMessageText(x)});
    } else if (x.type === 'configuration_update') {
      out.push({type: 'text', text: configurationText(x)});
    } else if (isHostOutput(x)) {
      out.push({type: 'text', text: hostOutputText(x)}, ...contentBlocks(x.output, {sent: true}), {type: 'text', text: '</host_tool_output>'});
    } else if (isResult(x) && replay) {
      out.push({type: 'text', text: `<previous_tool_result call_id="${x.call_id}">`}, ...contentBlocks(x.output, {sent: true}), {type: 'text', text: '</previous_tool_result>'});
    } else if (['function_call', 'custom_tool_call'].includes(x.type) && replay) {
      out.push({type: 'text', text: JSON.stringify({previous_tool_call: replayedCall(x)})});
    } else if (x.type === 'compaction') {
      throw new Error('Opaque compaction items require a bridge-owned compaction checkpoint.');
    } else if (!['tool_search_call', 'tool_search_output'].includes(x.type)) {
      // Another model's server-side work, such as a GPT web search, is shown
      // as text. Long values such as generated images are left out.
      out.push({type: 'text', text: JSON.stringify({previous_item: replayedCall(x)}, (k, v) => typeof v === 'string' && v.length > 2000 ? `[${v.length} characters left out]` : v)});
    }
  }
  return out.length ? out : [{type: 'text', text: 'Continue from the current conversation context.'}];
}

// A replay of the desktop's transcript is one prompt, and it must fit the
// model's window with room for the reply. The desktop compacts a thread from
// the size the bridge reports, which after an idle compaction was the size of
// the summary, so the desktop's transcript kept growing. On November 24, 2026
// (UTC) a rebuild replayed 636 items as 968,390 tokens (2.0M characters of
// text and 47 screenshots) where the native session held 438,482. The
// desktop's compaction then forked that session and Claude Code answered
// "Prompt is too long", for every retry. A replay above the budget leaves out
// tool outputs, oldest first, then long tool call inputs, and then whole items
// after the first user message. The estimate is deliberately high: that
// replay counts as 1.04M.
export const REPLAY_BUDGET=700000;
// What the conversation did after a checkpoint was written goes into the
// checkpoint the desktop gets, as a replay with this budget.
export const LATER_BUDGET=60000;
export function checkpointWithLater(checkpoint,items) {
  const later=items.filter(x=>!UNREPLAYED.includes(x.type)&&!isHostCall(x));
  if(!later.length)return checkpoint;
  const fitted=fitReplay(later,LATER_BUDGET);
  const text=userInput(fitted.items,{replay:true,prefix:false}).map(b=>b.type==='text'?b.text:'[An image is left out of this checkpoint.]').join('\n');
  return checkpoint.trimEnd()+'\n\n## After this checkpoint\n\nThe conversation went on after the checkpoint above was written. These are its messages and tool calls since then, oldest first:\n\n'+text;
}
const REPLAY_CHARS_PER_TOKEN=2.5,REPLAY_IMAGE_TOKENS=5000,REPLAY_SMALL_OUTPUT=1000;
const UNREPLAYED=['reasoning','compaction_trigger','tool_search_call','tool_search_output'];
function replaySize(value) {
  let chars=0,images=0;
  const walk=v=> {
    if(typeof v==='string')chars+=v.length;
    else if(Array.isArray(v))for(const x of v)walk(x);
    else if(v&&typeof v==='object'){if(isImageContent(v)){images++;return;}for(const x of Object.values(v))walk(x);}
  };
  walk(value);return {chars,images};
}
// A call is counted as the replay writes it.
const itemSize=x=>replaySize(['function_call','custom_tool_call'].includes(x.type)?replayedCall(x):x);
const replayTokens=({chars,images},imageTokens=REPLAY_IMAGE_TOKENS)=>Math.ceil(chars/REPLAY_CHARS_PER_TOKEN)+images*imageTokens;
export function replayEstimate(items) {return items.reduce((n,x)=>n+(UNREPLAYED.includes(x.type)?0:replayTokens(itemSize(x))),0);}
export function fitReplay(items,budget=REPLAY_BUDGET,{imageTokens=REPLAY_IMAGE_TOKENS}={}) {
  const costOf=x=>replayTokens(itemSize(x),imageTokens);
  const costs=items.map(x=>UNREPLAYED.includes(x.type)?0:costOf(x));
  const before=costs.reduce((a,b)=>a+b,0);let total=before;
  if(total<=budget)return {items,before,after:before,outputs:0,dropped:0};
  const out=[...items];let outputs=0,dropped=0;
  for(let i=0;i<out.length&&total>budget;i++) {
    if(!isCallResult(out[i])||costs[i]<=REPLAY_SMALL_OUTPUT)continue;
    const output=out[i].output,{images}=replaySize(output);
    const chars=typeof output==='string'?output.length:Array.isArray(output)?output.reduce((n,c)=>n+(typeof c?.text==='string'?c.text.length:0),0):0;
    out[i]={...out[i],output:`[The host left this tool output out of the replay to fit the context window: ${chars} characters${images?` and ${images} image${images===1?'':'s'}`:''}.]`};
    const cost=costOf(out[i]);total-=costs[i]-cost;costs[i]=cost;outputs++;
  }
  // Then the inputs of tool calls, such as long scripts, oldest first.
  const callInput=x=>x.type==='function_call'?'arguments':x.type==='custom_tool_call'?'input':null;
  for(let i=0;i<out.length&&total>budget;i++) {
    const key=callInput(out[i]);
    if(!key||isHostCall(out[i])||typeof out[i][key]!=='string'||out[i][key].length<=REPLAY_SMALL_OUTPUT*REPLAY_CHARS_PER_TOKEN)continue;
    out[i]={...out[i],[key]:`[The host left this call's input out of the replay to fit the context window: ${out[i][key].length} characters.]`};
    const cost=costOf(out[i]);total-=costs[i]-cost;costs[i]=cost;outputs++;
  }
  if(total>budget) {
    // Whole items go next, oldest first after the first user message. The
    // newest item stays, a result is not left without its call, and a
    // checkpoint stays, since it stands for everything before it.
    const start=Math.max(leadingEnd(out),out.findIndex(isUser)+1),drop=new Set();
    for(let i=start;i<out.length-1&&(total>budget||isCallResult(out[i])&&drop.has(i-1));i++) {
      if(isCheckpoint(out[i]))continue;
      drop.add(i);total-=costs[i];
    }
    dropped=drop.size;
    const kept=[];
    for(let i=0;i<out.length;i++) {
      if(!drop.has(i)){kept.push(out[i]);continue;}
      if(drop.has(i-1))continue;
      let n=0;while(drop.has(i+n))n++;
      kept.push({type:'message',role:'developer',content:[{type:'input_text',text:`[The host left ${n} earlier items out of this replay here to fit the context window.]`}]});
    }
    if(dropped)out.splice(0,out.length,...kept);
  }
  return {items:out,before,after:total,outputs,dropped};
}

// A runner that takes a shorter message than Claude Code's window names its
// longest one in the catalog (replay_bytes), and a replay for it is fitted to
// its rendered size. The Antigravity CLI kept the first 191,583 bytes of a
// message and dropped the rest, which holds the newest part of a replay (agy
// 1.5.17, November 25, 2026). An image counts as the line that names its file.
const REPLAY_IMAGE_LINE_BYTES=200;
export const replayBytes=items=>userInput(items,{replay:true}).reduce((n,b)=>n+1+(b.type==='text'?Buffer.byteLength(b.text):REPLAY_IMAGE_LINE_BYTES),0);
export function fitReplayBytes(items,maxBytes) {
  const imageTokens=Math.ceil(REPLAY_IMAGE_LINE_BYTES/REPLAY_CHARS_PER_TOKEN);
  let budget=Math.floor(maxBytes/REPLAY_CHARS_PER_TOKEN),fitted=null,bytes=0;
  // Keys, tags and escapes make the text longer than the estimate.
  for(let i=0;i<8;i++) {
    fitted=fitReplay(items,budget,{imageTokens});bytes=replayBytes(fitted.items);
    if(bytes<=maxBytes)break;
    budget=Math.floor(budget*maxBytes/bytes*0.95);
  }
  return {...fitted,bytes};
}

// Claude Code saves each image in a prompt and lists the copies after it as
// [Image: source: …] lines. After a history import, such as a new side chat,
// those lines read as images the user had just attached: Opus opened an old
// screenshot again in 19 of 70 imports that carried images, and took the
// question to be about it. Pasted attachments never caused this.
const isImageContent = c => c.type === 'input_image' || c.type === 'image';
const imagesIn = items => items.reduce((n, x) => n + (x.type === 'message' && Array.isArray(x.content) ? x.content.filter(isImageContent).length
  : isResult(x) && Array.isArray(x.output) ? x.output.filter(isImageContent).length : 0), 0);
const isUser = x => x.type === 'message' && x.role === 'user';
// When AGENTS.md changes, the desktop sends the new text as a user message of
// its own, in the middle of a turn if the file changes then. The bridge took
// it for a message from the user and asked for a visible reply: on December
// 16, 2026 Claude answered a file refresh in the middle of an audit. The
// rollouts to that day hold 28 such refreshes and 60 opening messages, which
// carry AGENTS.md with the environment note and no "replace" line. A refresh
// still reaches Claude once, as it did, with a note that nobody wrote it.
const AGENTS_REFRESH=/^# AGENTS\.md instructions(?: for [^\n]+)?\n\n<INSTRUCTIONS>\nThese AGENTS\.md instructions replace all previously provided AGENTS\.md instructions\.\n/;
export function isAgentsRefresh(x) {
  if(!isUser(x)||!Array.isArray(x.content)||x.content.length!==1)return false;
  const [c]=x.content,meta=x.internal_chat_message_metadata_passthrough;
  const kind=meta?.content_item_kinds?.[0],source=meta?.content_item_metadata?.[0]?.provenance?.type;
  return (!kind||kind==='agents_md.instructions')&&(!source||source==='agents_md')&&c.type==='input_text'&&typeof c.text==='string'&&AGENTS_REFRESH.test(c.text)&&c.text.trimEnd().endsWith('</INSTRUCTIONS>');
}
export const AGENTS_REFRESH_NOTE='<developer_message>The desktop sent this update to your AGENTS.md instructions on its own. The user did not write a message, so no reply is needed. Follow the updated instructions and keep working.</developer_message>';
// The user messages after the last reply, tool call or result. A message from
// another thread starts a turn like a user message.
const isTurnInput = x => isUser(x) || isHostOutput(x);
// A settings change between messages does not end the turn input.
const trailingUserMessages = items => items.slice(items.findLastIndex(x => !isTurnInput(x) && !isDeveloper(x) && !isSetting(x)) + 1).filter(isTurnInput);
// A compaction keeps the user's earlier messages ahead of its checkpoint and
// drops the answers between them. The server has already turned the
// checkpoint into a <context_checkpoint> message.
export const isCheckpoint = item => ['compaction', 'context_compaction'].includes(item.type) ||
  isUser(item) && Array.isArray(item.content) && !!item.content[0]?.text?.startsWith('<context_checkpoint>');
// The request that starts this context window: what follows the last checkpoint.
const afterCheckpoint = items => items.slice(items.findLastIndex(isCheckpoint) + 1);
// The same happens when another model's turns are shown as history: on
// October 14, 2026 Haiku opened Claude Code's copy of an image the user had
// sent GPT with view_image and said it came with the new message.
// After a compaction at a turn boundary, every kept message precedes the
// checkpoint with no answer between them, so they all read as the new request:
// on November 6, 2026, Opus said it would start with "the 54 images you
// attached", all from earlier turns.
export function replayImageNote(items, {otherModel = false} = {}) {
  const compacted = items.some(isCheckpoint);
  const attached = imagesIn(trailingUserMessages(afterCheckpoint(items)));
  const earlier = imagesIn(items) - attached;
  if (!earlier) return [];
  const origin = attached
    ? `The ${attached === 1 ? 'image' : `${attached} images`} in the last user message ${attached === 1 ? 'was' : 'were'} attached to it. The rest come from earlier in the conversation.`
    : 'The images come from earlier in the conversation.';
  const source = otherModel ? 'The other model\'s turns above come from the desktop transcript.'
    : compacted ? 'The messages before the checkpoint above were kept from earlier turns when the conversation was compacted.'
    : 'The conversation above was imported from the desktop transcript.';
  return [{type: 'text', text: `<developer_message>${source} Claude Code lists a saved copy of each image in it after this message, as [Image: source: …] lines. ${origin} Each line is a file copy of an image already visible above, not an additional attachment, so there is no need to open it.</developer_message>`}];
}

// Claude Code reads a user message whose text starts with "/" as a command,
// even with slash commands disabled. At the start of a turn it answers a known
// name such as /compact itself, without the model. Mid-turn it holds any such
// message for a separate turn after the answer, which has no desktop response
// to stream into. A leading tag keeps it ordinary text.
// The prompt cache finds an earlier entry only within 20 content blocks of
// the end of a request. A developer note is three blocks here, so a message
// that arrives with seven notes passed that limit, and the request then read
// only the system prompt from the cache and wrote the whole conversation
// again. Neighboring text blocks become one block, each on its own line.
// Images keep their place between them.
export function mergeText(content) {
  const out=[];
  for(const block of content) {
    const last=out.at(-1);
    const plain=x=>x?.type==='text'&&typeof x.text==='string'&&Object.keys(x).length===2;
    if(plain(block)&&plain(last))out[out.length-1]={type:'text',text:[last.text,block.text].filter(Boolean).join('\n')};
    else out.push(block);
  }
  return out;
}
export function asPrompt(content) {
  if (content[0]?.type !== 'text' || !content[0].text.trimStart().startsWith('/')) return content;
  return [{type: 'text', text: '<user_message>'}, ...content, {type: 'text', text: '</user_message>'}];
}

// Opus often acknowledged a mid-turn message only in thinking, which the
// desktop never shows, so a changed plan went unseen. The note rides with the
// message at the end of the conversation, leaving the cached prefix intact.
// A one-line reply for every message also turned a question into a promise
// to answer at the end, so a question Opus can already answer gets its answer
// now.
export const STEERING_NOTE = '<developer_message>The user sent this while you were working. Before your next tool call, reply to it in visible text, not only in your thinking. If it asks something you can answer from what you already know, answer it there in full and then keep working, rather than saving the answer for the end. Otherwise say in one short line what you will do, or change, because of it.</developer_message>';
// When Claude writes its prose between tool calls in its thinking, the API
// returns it only as a summary, in a thinking block whose signature marks it
// "narration"; reasoning is marked "thinking" and comes back empty. Claude Code 2.1.317
// reads the mark from the signature's protobuf at field 2, then 1, then 8,
// taking the last of each, and shows narration with "summarized" after it.
function protobufField(bytes, wanted) {
  let at = 0, found;
  const varint = () => {
    let value = 0;
    for (let shift = 0; shift < 64; shift += 7) {
      if (at >= bytes.length) return null;
      const byte = bytes[at++]; value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    return null;
  };
  while (at < bytes.length) {
    const key = varint(); if (key === null) return;
    const field = Math.floor(key / 8), wire = key % 8;
    if (wire === 0) { if (varint() === null) return; }
    else if (wire === 1) at += 8;
    else if (wire === 5) at += 4;
    else if (wire === 2) {
      const length = varint(); if (length === null || length > bytes.length - at) return;
      if (field === wanted) found = bytes.subarray(at, at + length);
      at += length;
    } else return;
    if (at > bytes.length) return;
  }
  return found;
}
export function thinkingKind(signature) {
  if (typeof signature !== 'string' || !signature) return;
  let bytes = Buffer.from(signature, 'base64');
  for (const field of [2, 1, 8]) if (!(bytes = protobufField(bytes, field))) return;
  return bytes.toString();
}

export function steeringPrompt(items) {
  const content = asPrompt(userInput(items, {prefix: false}));
  const users = items.filter(isUser);
  return users.length ? [...content, {type: 'text', text: users.every(isAgentsRefresh) ? AGENTS_REFRESH_NOTE : STEERING_NOTE}] : content;
}

// Code mode documents the goal tools only inside exec, while the desktop's goal
// continuation says to "call update_goal" as if it were a top-level tool. On
// October 14, 2026 Haiku called update_goal at the top level in each of its 3
// goal runs, got "No such tool" and only then called it from exec; with this
// note it called it from exec in 4 of 4. The note rides with the continuation,
// where the tool is named, leaving the cached prefix intact.
const GOAL_TOOLS = ['update_goal', 'get_goal', 'create_goal'];
// Every goal continuation repeats a 1,900-character completion audit ("treat
// completion as unproven", evidence for "every explicit requirement, numbered
// item, named artifact ..."), written for GPT. Claude follows such rituals at
// extra cost on each turn of its longest runs. The audit keeps its completion
// criteria and the update_goal contract. A desktop that rewords it keeps its own.
const GOAL_AUDIT=/Completion audit:\n[\s\S]*?so usage accounting is preserved\./;
export const GOAL_AUDIT_TEXT='Completion audit:\nMark the goal complete only when the current state meets every requirement of the objective, including the files, plans or instructions it refers to. Check each requirement against current files, command output, tests or other state, not against memory of earlier work, and count a check only if it covers that requirement. If a requirement is not met or not checked, keep working instead of marking the goal complete. If the objective is achieved, call update_goal with status "complete" so usage accounting is preserved.';
export const calmGoal=text=>typeof text==='string'&&text.trimStart().startsWith(GOAL_TURN)?text.replace(GOAL_AUDIT,()=>GOAL_AUDIT_TEXT):text;
const GOAL_TURN = '<codex_internal_context source="goal">';
const isGoalTurn = x => isUser(x) && (typeof x.content === 'string' ? [{text: x.content}] : x.content ?? [])
  .some(c => typeof c.text === 'string' && c.text.trimStart().startsWith(GOAL_TURN));
export function goalToolNote(items, tools = []) {
  const exec = tools.find(t => t.name === 'exec' && t.type === 'custom');
  const names = GOAL_TOOLS.filter(n => nestedTools(exec).includes(n));
  if (!names.includes('update_goal') || !trailingUserMessages(items).some(isGoalTurn)) return [];
  const many = names.length > 1;
  return [{type: 'text', text: `<developer_message>${joined(names)} ${many ? 'are not top-level tools' : 'is not a top-level tool'} here. Call ${many ? 'them' : 'it'} only from exec JavaScript, for example await tools.update_goal(...). A top-level call fails.</developer_message>`}];
}

// Claude Code tells Opus the date, and again when it changes, but never the
// time. Asked about a PR 8 minutes after its last reply, Opus answered with
// what had happened "since yesterday". A new turn that brings a user message
// carries the local time and how long ago Opus last replied. A mid-turn
// message arrives while Opus is still working, so it gets neither.
export const userTurn = items => trailingUserMessages(items).length > 0;
export function elapsed(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return 'less than a minute';
  if (minutes < 120) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `about ${hours} hours` : `about ${Math.round(hours / 24)} days`;
}
// An earlier version also said how much context the chat held and where the desktop
// compacts it. Near the mark Opus stopped long work to hand off ("I stopped
// here because this chat is about to be summarized automatically", December
// 10, 2026), though the desktop's compaction continues the turn. That is the
// countdown failure Anthropic's harness post describes, so the clause is gone.
export function timeNote(now, lastReply, timeZone) {
  const clock = new Intl.DateTimeFormat('en-US', {timeZone, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short'})
    .format(now).replace(/\u202f/g, ' ');
  const gap = lastReply && now >= lastReply ? ` Your last reply ended ${elapsed(now - lastReply)} ago.` : '';
  return {type: 'text', text: `<current_time>It is ${clock}.${gap} Use this to judge how much time has passed. No need to announce it.</current_time>`};
}

// The desktop draws an inline visualization from a line that wraps
// visualize{"path":...} in the private-use characters U+E200, U+E202 and
// U+E201. Claude cannot write them: Opus and Haiku dropped them even when told
// to copy them, so the desktop showed the bare line as text. A line of Claude's
// text that is exactly such a reference to an HTML file that exists gets them
// back. Lines in code blocks stay as written.
export function visualizeLine(line) {
  const m=/^(\s*)visualize(\{.*\})\s*$/.exec(line);
  if(!m)return line;
  // A Windows path written with single backslashes is not the JSON it looks
  // like: C:\new holds a line break.
  for(const json of [m[2],m[2].replace(/\\+/g,run=>run.length===1?'\\\\':run)]) {
    let file;try{file=JSON.parse(json)?.path;}catch{continue;}
    if(typeof file!=='string'||!path.isAbsolute(file)||!file.endsWith('.html'))continue;
    try{if(fs.statSync(file).isFile())return `${m[1]}\ue200visualize\ue202${json}\ue201`;}catch{}
  }
  return line;
}
// Markdown code fences: a block closes only on a line of its own character,
// at least as long as the one that opened it.
function fenceAfter(open,line) {
  if(open){const m=/^\s*(`{3,}|~{3,})\s*$/.exec(line);return m&&m[1][0]===open[0]&&m[1].length>=open.length?null:open;}
  const m=/^\s*(`{3,}|~{3,})(.*)$/.exec(line);
  return m&&!(m[1][0]==='`'&&m[2].includes('`'))?m[1]:null;
}
// The desktop's visualize skill shows the reference inside a ```text fence.
// Sonnet copied the fence in 1 of 2 runs on October 14, 2026, and the desktop
// drew both visuals as code. A plain fence that holds nothing but a reference
// to an existing visualization is that reference.
const plainFence=line=>/^\s*(`{3,}|~{3,})\s*(text)?\s*$/i.test(line);
// A line that may still turn out to open a code fence.
const maybeFence=start=>{const m=/^(`+|~+)(.*)$/.exec(start);return !!m&&(m[1].length<3?m[2]==='':!(m[1][0]==='`'&&m[2].includes('`')));};
// Streams one message's text, holding back only a line that may still turn
// out to be a visualization reference, or a fence around one, until it ends.
export class VisualizeLines {
  line='';open=true;fence=null;held=null;
  push(delta) {
    let out='';
    for(const ch of delta) {
      if(ch==='\n'){out+=this.lineEnd();continue;}
      this.line+=ch;
      if(this.held)continue;
      if(!this.open){out+=ch;continue;}
      const start=this.line.trimStart();
      if(this.fence||!('visualize{'.startsWith(start)||start.startsWith('visualize{')||maybeFence(start))){this.open=false;out+=this.line;}
    }
    return out;
  }
  lineEnd() {
    const line=this.line,open=this.open,held=this.held;this.line='';this.open=true;
    if(held) {
      if(held.ref==null&&visualizeLine(line)!==line){held.ref=line;return '';}
      this.held=null;
      if(held.ref!=null&&fenceAfter(this.fence,line)===null){this.fence=null;return visualizeLine(held.ref)+'\n';}
      this.fence=fenceAfter(this.fence,line);
      return held.opener+'\n'+(held.ref!=null?held.ref+'\n':'')+line+'\n';
    }
    const out=open?(this.fence?line:visualizeLine(line)):'';
    const next=fenceAfter(this.fence,line);
    if(!this.fence&&next&&plainFence(line)){this.fence=next;this.held={opener:line,ref:null};return '';}
    this.fence=next;
    return out+'\n';
  }
  end() {
    const line=this.line,held=this.held;this.line='';this.held=null;
    if(held) {
      if(held.ref!=null&&fenceAfter(this.fence,line)===null){this.fence=null;return visualizeLine(held.ref);}
      return held.opener+'\n'+(held.ref!=null?held.ref+'\n':'')+line;
    }
    return this.open&&!this.fence?visualizeLine(line):this.open?line:'';
  }
}

// The desktop's computer-use tool tells the model to end the browser part of
// a task with a commentary message that holds only
// ::browser-complete{title="..."}. The desktop (26.1117) hides that message
// and shows a completion card with the title; anywhere else it shows the line
// as text. Claude writes the line and the answer in one text block: from
// November 21 to 23, 2026 (UTC) three of five directives were the first line
// of the final answer and the desktop showed them as written. A line of Claude's text
// that is exactly the directive is sent as a commentary message of its own.
// So is a directive at the start of a line with text right after its closing
// brace: from November 14 to 28, 2026 (UTC) 13 of Claude's 80 directives had
// the reply on the same line, and the desktop showed both as text. Lines in
// code blocks stay as written.
// A response that holds only the completion line and ends the turn leaves the
// user with no reply. Opus 5.5 did it twice in one chat on November 25, 2026: 2
// of the 25 Claude responses that ended a turn after the line, where the tool asks for
// the reply in the same response. The model is asked once a turn to go on.
export const COMPLETION_ONLY=/^\s*::browser-complete\{.*\}\s*$/;
export const COMPLETION_CONTINUE_NOTE='[Note from the bridge that runs this chat, not from the user] Your last response held only the ::browser-complete line. A response with no tool call ends your turn, so the user has no reply yet. Go on with the task now: take the next step, or write the final reply. Do not write the ::browser-complete line again.';
const COMPLETION='::browser-complete{';
const completionLine=line=>/^::browser-complete\{.*\}$/.test(line.trim());
// The length of the directive at the start of text, up to its closing brace
// outside quotes, or 0 while it has not closed.
function directiveLength(text) {
  let quoted=false;
  for(let i=COMPLETION.length;i<text.length;i++) {
    if(text[i]==='"')quoted=!quoted;
    else if(text[i]==='}'&&!quoted)return i+1;
  }
  return 0;
}
// Splits one message's text into strings and {directive} parts, holding back
// only a line that may still turn out to be the directive until it ends.
export class CompletionLines {
  line='';open=true;fence=null;
  push(delta) {
    const parts=[];let out='';
    for(const ch of delta) {
      if(ch==='\n') {
        const line=this.line,open=this.open,fence=this.fence;this.line='';this.open=true;this.fence=fenceAfter(fence,line);
        if(open&&!fence&&completionLine(line)){if(out)parts.push(out);out='';parts.push({directive:line.trim()});continue;}
        out+=(open?line:'')+'\n';continue;
      }
      this.line+=ch;
      if(!this.open){out+=ch;continue;}
      const start=this.line.trimStart();
      if(this.fence||!(COMPLETION.startsWith(start)||start.startsWith(COMPLETION))){this.open=false;out+=this.line;continue;}
      // Text right after the directive's closing brace, on the same line.
      const end=start.startsWith(COMPLETION)?directiveLength(start):0;
      if(end&&/\S/.test(start.slice(end))){if(out)parts.push(out);out=start.slice(end);parts.push({directive:start.slice(0,end)});this.open=false;}
    }
    if(out)parts.push(out);
    return parts;
  }
  end() {
    const line=this.line,open=this.open;this.line='';this.open=true;
    return !open||!line?[]:!this.fence&&completionLine(line)?[{directive:line.trim()}]:[line];
  }
}

export const KEEPALIVE_MS = 10000;
export class ResponseStream {
  constructor(res, model) {
    this.res = res; this.id = uid('resp'); this.output = []; this.seq = 0; this.finished = false; this.model = model;this.frames=[];this.lines=new Map();
    res.writeHead(200, {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no'});
    this.send('response.created', {response: this.response('in_progress')});
    this.send('response.in_progress', {response: this.response('in_progress')});
    // Codex's stream idle timer skips SSE comment lines, so a ": keepalive"
    // comment let a long silent think or tool input hit its timeout. A real
    // no-op event resets it; it stays out of the cached replay frames.
    this.timer = setInterval(() => this.keepalive(), KEEPALIVE_MS);
    this.timer.unref();
  }
  keepalive() {
    if (!this.finished) this.res.write(`event: response.in_progress\ndata: ${JSON.stringify({type: 'response.in_progress', sequence_number: this.seq++, response: {...this.response('in_progress'), output: []}})}\n\n`);
  }
  response(status, usage) {return {id: this.id, object: 'response', created_at: Math.floor(Date.now()/1000), model: this.model, status, output: this.output, ...(usage ? {usage} : {})};}
  send(type, data = {}) {if (!this.finished) {const frame=`event: ${type}\ndata: ${JSON.stringify({type, sequence_number: this.seq++, ...data})}\n\n`;this.frames.push(frame);this.res.write(frame);}}
  startText() {
    const item = {type: 'message', id: uid('msg'), role: 'assistant', status: 'in_progress', content: []};
    const index = this.output.push(item)-1;
    this.send('response.output_item.added', {output_index: index, item});
    const part = {type: 'output_text', text: '', annotations: []}; item.content.push(part);
    this.send('response.content_part.added', {item_id: item.id, output_index: index, content_index: 0, part});
    return index;
  }
  // The caller keeps the index startText gave it. A completion directive in
  // the text ends that message and the rest goes to a new one, so each index
  // has the message its text is going to now (item; null until the text
  // after a directive begins).
  text(index, delta) {
    if(!this.lines.has(index))this.lines.set(index,{visualize:new VisualizeLines(),completion:new CompletionLines(),item:index,blank:''});
    const state=this.lines.get(index);this.write(state,state.completion.push(state.visualize.push(delta)));
  }
  write(state, parts) {
    for(const part of parts) {
      const begun=state.item!=null&&this.output[state.item].content[0].text!=='';
      if(typeof part!=='string') {
        // The desktop reads the directive only in a message that holds
        // nothing else, so the text before it ends as commentary.
        if(begun){this.closeText(state.item,false);state.item=null;}
        const i=state.item??this.startText();this.emit(i,part.directive);this.closeText(i,false);state.item=null;state.blank='';
        continue;
      }
      if(begun){this.emit(state.item,part);continue;}
      // Blank text that opens a message waits for what follows it: a
      // directive must be the whole of its message, and the message after one
      // starts at its first word.
      const text=state.blank+part;
      if(!text.trim()){state.blank=text;continue;}
      state.blank='';
      if(state.item==null){state.item=this.startText();this.emit(state.item,text.trimStart());}
      else this.emit(state.item,text);
    }
  }
  emit(index, delta) {
    if(!delta)return;
    const item = this.output[index]; item.content[0].text += delta;
    this.send('response.output_text.delta', {item_id: item.id, output_index: index, content_index: 0, delta});
  }
  finishText(index, final) {
    const state=this.lines.get(index);this.lines.delete(index);
    if(!state)return this.closeText(index,final);
    this.write(state,state.completion.push(state.visualize.end()));this.write(state,state.completion.end());
    // Text that ended with a directive has no message left to close.
    if(state.item==null)return;
    this.emit(state.item,state.blank);this.closeText(state.item,final);
  }
  closeText(index, final) {
    const item = this.output[index]; item.status = 'completed'; item.phase = final ? 'final_answer' : 'commentary';
    this.send('response.output_text.done', {item_id: item.id, output_index: index, content_index: 0, text: item.content[0].text});
    this.send('response.content_part.done', {item_id: item.id, output_index: index, content_index: 0, part: item.content[0]});
    this.send('response.output_item.done', {output_index: index, item});
  }
  tool(tool, id, args) {
    const item = tool.type === 'custom'
      ? {type: 'custom_tool_call', id: uid('ctc'), call_id: id, name: tool.hostName, ...(tool.namespace?{namespace:tool.namespace}:{}), input: args.input}
      : {type: 'function_call', id: uid('fc'), call_id: id, name: tool.hostName, ...(tool.namespace?{namespace:tool.namespace}:{}), arguments: JSON.stringify(args)};
    const index = this.output.push(item)-1;
    this.send('response.output_item.added', {output_index: index, item});
    this.send('response.output_item.done', {output_index: index, item});
  }
  // A search the bridge runs for Claude, shown as the desktop shows GPT's.
  searchStarted(action) {
    const item = {type: 'web_search_call', id: uid('ws'), status: 'in_progress', action};
    const index = this.output.push(item)-1;
    this.send('response.output_item.added', {output_index: index, item});
    return index;
  }
  searchDone(index) {
    const item = this.output[index];
    if (item?.status !== 'in_progress') return;
    item.status = 'completed';
    this.send('response.output_item.done', {output_index: index, item});
  }
  checkpointCall() {
    const item = {type: 'function_call', id: uid('fc'), call_id: uid('call_' + CHECKPOINT_CALL), name: CHECKPOINT_CALL, arguments: '{}'};
    const index = this.output.push(item)-1;
    this.send('response.output_item.added', {output_index: index, item});
    this.send('response.output_item.done', {output_index: index, item});
  }
  complete(usage = {input_tokens:0,output_tokens:0,total_tokens:0}) {
    if(this.finished)return;
    // A search still running when the response ends with a host tool call.
    for(const [i,x] of this.output.entries())if(x.type==='web_search_call'&&x.status==='in_progress')this.searchDone(i);
    this.send('response.completed', {response: this.response('completed', usage)});this.onComplete?.(this.frames.join(''));this.end();
  }
  // A final failure uses a code the app's own provider never retries and shows
  // as written; with the claude_bridge provider retries are off already.
  fail(message) {
    this.send('response.failed', {response: {...this.response('failed'), error: {code: this.final ? 'invalid_prompt' : 'claude_bridge_error', message}}}); this.end();
  }
  end() {if(this.finished)return; this.finished = true; clearInterval(this.timer); this.res.end();}
}

// Claude Code ends a compacted session's summary with the path of its full
// transcript. The desktop keeps a thread's whole history, across context
// windows, in its rollout files, so a checkpoint ends with their paths instead.
export function transcriptNote(files) {
  const names=files.map(f=>`\`${f}\``),quoted=files.map(f=>`"${f}"`).join(' '),many=files.length>1;
  const where=many?`in ${names.slice(0,-1).join(', ')} and ${names.at(-1)}, oldest first`:`in ${names[0]}`;
  return `**Full transcript:** this thread's complete history, including earlier context windows and tool output, is saved as JSON lines ${where}. To recover an exact detail this checkpoint leaves out, search ${many?'those files':'that file'} for a distinctive term instead of reading ${many?'them':'it'} whole. ${many?'They are':'It is'} large and some lines are very long, so print only each match with some context${SEARCH_EXAMPLE(quoted)}.`;
}
// The app comes with rg on its shell's path.
const SEARCH_EXAMPLE=quoted=>`, for example \`rg -o '.{0,300}TERM.{0,300}' ${quoted}\``;
export class CompactionStream extends ResponseStream {
  constructor(res, token, model, transcript=[]) {super(res, model);this.token=token;this.summary='';this.transcript=transcript;}
  startText() {return 0;}
  text(index,delta) {this.summary+=delta;}
  finishText() {}
  tool() {throw new Error('Compaction cannot execute tools.');}
  searchStarted() {return null;}
  // The desktop summarizes a compacted window with the last assistant message
  // in its history and drops the compaction item. With the item alone, that was
  // the previous turn's final answer and the checkpoint never reached the next
  // window, so the checkpoint is also sent as a message.
  complete(usage) {
    if(!this.summary.trim())return this.fail('Claude returned an empty compaction checkpoint.');
    // A checkpoint written from an earlier one can already carry the path.
    if(this.transcript.length&&!this.summary.includes(this.transcript.at(-1)))this.summary=this.summary.trimEnd()+'\n\n'+transcriptNote(this.transcript);
    const message=super.startText();this.emit(message,this.summary);super.finishText(message,true);
    const item={type:'compaction',id:uid('cmp'),encrypted_content:sealCheckpoint(this.summary,this.token)};
    const index=this.output.push(item)-1;
    this.send('response.output_item.added',{output_index:index,item});
    this.send('response.output_item.done',{output_index:index,item});
    super.complete(usage);
  }
}
