#!/usr/bin/env node
// Picker mode end to end with nothing stood in: the app's own runtime, OpenAI
// through your ChatGPT sign-in, and Claude Code on your Claude login. It uses
// a small part of both plans.
//   node e2e/picker-live.mjs --use-my-chatgpt-login
// On a Mac the runtime gets a throwaway profile. Your sign-in is linked into it,
// not copied, and nothing in your own profile is changed. Windows needs extra
// rights for that link, so there the runtime uses your profile, with its
// settings given for this run only and chats that are not saved.
// E2E_ONLY=<pattern> runs the steps whose name matches.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import zlib from 'node:zlib';
import {spawn,execFileSync} from 'node:child_process';import readline from 'node:readline';
import {startBridge,idleCompactions,evictIdleSessions} from '../src/server.mjs';

if(!process.argv.includes('--use-my-chatgpt-login')){console.error('This check signs in to OpenAI as you. Add --use-my-chatgpt-login to run it.');process.exit(2);}
const windows=process.platform==='win32';
const CODEX=process.env.CODEX_BIN??(windows?path.join(execFileSync('powershell.exe',['-NoProfile','-Command','(Get-AppxPackage OpenAI.Codex).InstallLocation'],{encoding:'utf8',windowsHide:true}).trim(),'app','resources','codex.exe')
  :'/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex');
const SOURCE=process.env.CODEX_HOME??path.join(os.homedir(),'.codex');
const CLAUDE=process.env.E2E_MODEL??'claude-haiku',OTHER=process.env.E2E_OTHER_MODEL??'claude-sonnet';
const HOUR=3600000;
const results=[];const check=(name,ok,detail='')=>{results.push({name,ok:!!ok});console.log(ok?'PASS':'FAIL',name,ok?'':detail);};
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-picker-live-'));
const home=windows?SOURCE:path.join(dir,'codex'),work=path.join(dir,'work');
for(const d of [home,work])fs.mkdirSync(d,{recursive:true});
if(!windows)fs.symlinkSync(path.join(SOURCE,'auth.json'),path.join(home,'auth.json'));
const logs=[],key='picker-live-gateway-key';
const b=await startBridge({stateDir:path.join(dir,'state'),token:'picker-live-token',port:0,gatewayKey:key,pickerHome:home,idleCompaction:{minTokens:1000},log:(event,data)=>logs.push({at:Date.now(),event,...data})});
const settings={model_reasoning_effort:'"low"',approval_policy:'"never"',sandbox_mode:'"workspace-write"',web_search:'"live"',openai_base_url:JSON.stringify(`${b.url}/g/${key}/backend-api/codex`),'features.memories':'false'};
if(!windows)fs.writeFileSync(path.join(home,'config.toml'),Object.entries(settings).map(([k,v])=>`${k} = ${v}\n`).join(''));

const server=spawn(CODEX,[...(windows?Object.entries(settings).flatMap(([k,v])=>['-c',`${k}=${v}`]):[]),'app-server'],{windowsHide:true,env:{...process.env,CODEX_HOME:home,RUST_LOG:'codex_core::client=warn'},cwd:work,stdio:['pipe','pipe','pipe']});
let stderr='';server.stderr.on('data',d=>{stderr=(stderr+d).slice(-4000);});
let next=1;const pending=new Map(),notes=[],waiters=[];
readline.createInterface({input:server.stdout}).on('line',line=>{
  let msg;try{msg=JSON.parse(line);}catch{return;}
  if(msg.id!=null&&pending.has(msg.id)){const {resolve,reject}=pending.get(msg.id);pending.delete(msg.id);msg.error?reject(new Error(JSON.stringify(msg.error))):resolve(msg.result);return;}
  if(msg.id!=null&&msg.method){server.stdin.write(JSON.stringify({id:msg.id,result:{decision:'accept'}})+'\n');return;}
  if(msg.method){notes.push(msg);for(const w of [...waiters])if(w.test(msg)){waiters.splice(waiters.indexOf(w),1);w.resolve(msg);}}
});
const call=(method,params)=>new Promise((resolve,reject)=>{const id=next++;pending.set(id,{resolve,reject});server.stdin.write(JSON.stringify({id,method,params})+'\n');});
const wait=(test,ms=240000)=>new Promise((resolve,reject)=>{const w={test,resolve};waiters.push(w);setTimeout(()=>reject(new Error('timed out waiting')),ms).unref();});
const input=(text,...more)=>[{type:'text',text,text_elements:[]},...more];
const finished=thread=>wait(n=>n.method==='turn/completed'&&n.params.threadId===thread);
async function turn(thread,text,model,...more) {
  const from=notes.length,done=finished(thread);
  await call('turn/start',{threadId:thread,input:input(text,...more),model});
  const {params}=await done;
  const items=notes.slice(from).filter(n=>n.method==='item/completed'&&n.params.threadId===thread).map(n=>n.params.item);
  return {status:params.turn?.status,error:params.turn?.error,text:items.filter(i=>i.type==='agentMessage').map(i=>i.text).at(-1)??'',items};
}
async function compact(thread) {const done=finished(thread);await call('thread/compact/start',{threadId:thread});return (await done).params.turn;}
const start=async model=>(await call('thread/start',{model,cwd:work,approvalPolicy:'never',sandbox:'workspace-write',...(windows?{ephemeral:true}:{})})).thread.id;
const quiet=async()=>{for(let i=0;i<300&&[...b.sessions.values()].some(s=>s.child||s.exiting||s.idleJob);i++)await new Promise(r=>setTimeout(r,100));};
const sessionOf=thread=>[...b.sessions.values()].filter(s=>s.record.thread===thread&&s.record.kind==='turn').sort((x,y)=>(y.record.cacheAt??0)-(x.record.cacheAt??0))[0];
const seen=(event,from=0)=>logs.slice(from).filter(x=>x.event===event);
const problems=(from=0)=>logs.slice(from).filter(x=>['error','request_error','gateway_ws_error','gateway_upstream_error','upgrade_error'].includes(x.event));
async function step(name,run) {if(process.env.E2E_ONLY&&!new RegExp(process.env.E2E_ONLY,'i').test(name))return;try{await run();}catch(error){check(name,false,error.message.slice(0,400));}}
// A 60 x 60 PNG of one color.
function png([r,g,bl]) {
  const chunk=(type,data)=>{const body=Buffer.concat([Buffer.from(type),data]),out=Buffer.alloc(body.length+8);out.writeUInt32BE(data.length);body.copy(out,4);out.writeUInt32BE(zlib.crc32(body),body.length+4);return out;};
  const head=Buffer.alloc(13);head.writeUInt32BE(60,0);head.writeUInt32BE(60,4);head.set([8,2,0,0,0],8);
  const row=Buffer.concat([Buffer.from([0]),...Array(60).fill(Buffer.from([r,g,bl]))]);
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',head),chunk('IDAT',zlib.deflateSync(Buffer.concat(Array(60).fill(row)))),chunk('IEND',Buffer.alloc(0))]);
}

try {
  await call('initialize',{clientInfo:{name:'bridge-picker-live',version:'1'},capabilities:{experimentalApi:true}});
  server.stdin.write(JSON.stringify({method:'initialized'})+'\n');
  const listed=(await call('model/list',{})).data;
  const slugs=listed.map(m=>m.model??m.id);
  const gpts=slugs.filter(s=>/^gpt-/.test(s));
  const GPT=process.env.E2E_GPT_MODEL??gpts.find(s=>/mini|luna|nano/.test(s))??gpts.at(-1);
  console.log('models:',slugs.join(', '),'| GPT for this run:',GPT);
  check('the model list holds GPT and every Claude model',gpts.length&&['claude-fable','claude-opus','claude-opus-5-5','claude-sonnet','claude-haiku'].every(s=>slugs.includes(s)),slugs.join(', '));

  let main;
  await step('GPT, then Claude, then GPT in one chat',async()=>{
    main=await start(GPT);
    const g=await turn(main,'Run `echo ALPHA-7319` in your shell and reply with exactly what it printed.',GPT);
    check('GPT answers through the bridge with a tool call',g.status==='completed'&&g.text.includes('ALPHA-7319'),JSON.stringify([g.error,g.text]).slice(0,400));
    const c=await turn(main,'First tell me which code an earlier shell command in this chat printed. Then run `echo BRAVO-4402` in your shell. Reply with both codes.',CLAUDE);
    check('Claude continues the GPT chat and runs a tool',c.status==='completed'&&c.text.includes('ALPHA-7319')&&c.text.includes('BRAVO-4402'),JSON.stringify([c.error,c.text]).slice(0,400));
    const o=await turn(main,'Which two codes did shell commands print in this chat? Reply with only the codes.',OTHER);
    check('another Claude model continues it',o.status==='completed'&&o.text.includes('ALPHA-7319')&&o.text.includes('BRAVO-4402')&&seen('model_switched').length===1,JSON.stringify([o.error,o.text]).slice(0,300));
    const back=await turn(main,'Which two codes did shell commands print in this chat? Reply with only the codes.',GPT);
    check('GPT continues after Claude and sees its work',back.status==='completed'&&back.text.includes('ALPHA-7319')&&back.text.includes('BRAVO-4402'),JSON.stringify([back.error,back.text]).slice(0,400));
  });
  await step('compaction on each side',async()=>{
    await turn(main,'Reply with the single word ready.',CLAUDE);await quiet();
    const c=await compact(main);
    check('Claude compacts the mixed chat',c?.status==='completed'&&seen('compaction_fork').length===1,JSON.stringify(c?.error??null));
    const g=await turn(main,'Which two codes did shell commands print in this chat? Reply with only the codes.',GPT);
    check('GPT reads the checkpoint Claude wrote',g.status==='completed'&&g.text.includes('ALPHA-7319')&&g.text.includes('BRAVO-4402'),JSON.stringify([g.error,g.text]).slice(0,400));
    const own=await compact(main);
    check('GPT compacts with OpenAI',own?.status==='completed',JSON.stringify(own?.error??null));
    const after=await turn(main,'Reply with the single word onward.',CLAUDE);
    check('Claude goes on after a checkpoint only GPT can read',after.status==='completed'&&/onward/i.test(after.text),JSON.stringify([after.error,after.text]).slice(0,400));
  });
  await step('Stop and a mid-turn message',async()=>{
    const thread=await start(CLAUDE);
    const begun=wait(n=>n.method==='item/started'&&n.params.threadId===thread&&n.params.item?.type==='commandExecution');
    const done=finished(thread);
    const {turn:t}=await call('turn/start',{threadId:thread,input:input('Remember the word CHARLIE. Run `sleep 40` in your shell, then reply done.')});
    await begun;await call('turn/interrupt',{threadId:thread,turnId:t.id});
    check('Stop ends a Claude turn',(await done).params.turn?.status==='interrupted');
    const g=await turn(thread,'Which word was I asked you to remember? Reply with only the word.',GPT);
    check('GPT takes over a stopped Claude turn',g.status==='completed'&&/charlie/i.test(g.text),JSON.stringify([g.error,g.text]).slice(0,300));
    const c=await turn(thread,'And you, Claude: which word was it? Reply with only the word.',CLAUDE);
    check('Claude resumes after the Stop and the GPT turn',c.status==='completed'&&/charlie/i.test(c.text),JSON.stringify([c.error,c.text]).slice(0,300));
    const again=wait(n=>n.method==='item/started'&&n.params.threadId===thread&&n.params.item?.type==='commandExecution'),end=finished(thread),from=notes.length;
    const {turn:s}=await call('turn/start',{threadId:thread,model:CLAUDE,input:input('Run `sleep 8; echo slept` in your shell, then tell me what it printed.')});
    await again;await call('turn/steer',{threadId:thread,expectedTurnId:s.id,input:input('Also end your final reply with the word DELTA.')});
    const st=(await end).params.turn;const text=notes.slice(from).filter(n=>n.method==='item/completed'&&n.params.item?.type==='agentMessage').map(n=>n.params.item.text).join('\n');
    check('a message sent while Claude works reaches the same turn',st?.status==='completed'&&/DELTA/.test(text)&&/slept/.test(text),text.slice(0,300));
  });
  // Windows runs this check with chats that are not saved, so they have no history file.
  if(!windows)await step('a chat left while a command runs',async()=>{
    const running=async()=>{
      const thread=await start(CLAUDE);await turn(thread,'Remember the code GOLF-3071. Reply ok.',CLAUDE);await quiet();
      const begun=wait(n=>n.method==='item/started'&&n.params.threadId===thread&&n.params.item?.type==='commandExecution');
      const {turn:t}=await call('turn/start',{threadId:thread,input:input('Run `sleep 40` in your shell, then reply done.')});
      await begun;await new Promise(r=>setTimeout(r,2000));return {thread,id:t.id};
    };
    const look=()=>evictIdleSessions(b,Date.now()+31000);
    const {thread,id}=await running();
    await look();check('a running command keeps its session',!!sessionOf(thread).child);
    const done=finished(thread);await call('turn/interrupt',{threadId:thread,turnId:id});await done;
    await look();const s=sessionOf(thread);
    check('a Stop ends the session that waited for the command',!s.child&&seen('host_turn_left').length===1);
    const [k,c]=[...b.idle.candidates].find(([,x])=>x.thread===thread)??[];
    for(const other of b.idle.candidates.keys())if(other!==k)b.idle.candidates.delete(other);
    if(k){await idleCompactions(b,c.cacheAt+54*60000+1);await Promise.all([...b.idle.jobs]);}
    check('the stopped chat can be compacted while idle',!!s.record.idle?.checkpoint,JSON.stringify(logs.filter(x=>/^idle/.test(x.event)).slice(-2)));
    const r=await turn(thread,'Which code did I ask you to remember? Reply with only the code.',CLAUDE);
    check('it goes on after that',r.status==='completed'&&r.text.includes('GOLF-3071'),JSON.stringify([r.error,r.text]).slice(0,300));
    const other=await running();await call('thread/archive',{threadId:other.thread});await new Promise(r=>setTimeout(r,1000));
    await look();check('archiving a chat ends its session',!sessionOf(other.thread)?.child&&seen('host_turn_left').length===2);
  });
  await step('GPT reads a bridge agent message',async()=>{
    const thread=await start(GPT),from=logs.length;
    const note={type:'agent_message',id:'amsg_01a00000-0000-7000-9000-000000000001',author:'/root/check',recipient:'/root',
      content:[{type:'input_text',text:'Message Type: MESSAGE\nTask name: /root\nSender: /root/check\nPayload:\n'},
        {type:'encrypted_content',encrypted_content:'The test code is HOTEL-9283.'}]};
    await call('thread/inject_items',{threadId:thread,items:[note]});
    const g=await turn(thread,'What test code did the check agent send? Reply with just the code.',GPT);
    check('GPT reads the agent note on the first attempt',g.status==='completed'&&g.text.includes('HOTEL-9283')&&seen('agent_text_for_gpt',from).length>0,JSON.stringify([g.error,g.text,logs.slice(from).map(x=>x.event)]).slice(0,500));
  });
  await step('images and web search',async()=>{
    const file=path.join(work,'color.png');fs.writeFileSync(file,png([220,20,30]));
    const thread=await start(CLAUDE);
    const i=await turn(thread,'What color fills this image? Reply with one word.',CLAUDE,{type:'localImage',path:file});
    check('Claude sees an attached image',i.status==='completed'&&/red|crimson|scarlet/i.test(i.text),JSON.stringify([i.error,i.text]).slice(0,300));
    const from=logs.length;
    const w=await turn(thread,'Use your web search tool to find the official website of the Node.js project. Reply with its domain.',CLAUDE);
    check('Claude searches the web with the ChatGPT sign-in',w.status==='completed'&&/nodejs\.org/i.test(w.text)&&(seen('bridge_search').some(x=>x.status===200)||w.items.some(x=>/web_?search|mcpToolCall|customTool/i.test(x.type))),JSON.stringify([w.error,w.text,seen('bridge_search').map(x=>x.status)]).slice(0,400));
    check('a chat only Claude answered has no other model\'s turns',seen('claude_start',from).every(x=>x.resume)&&!seen('other_model_turns',from).length,JSON.stringify(logs.slice(from).map(x=>x.event)).slice(0,400));
  });
  await step('image generation',async()=>{
    const thread=await start(CLAUDE);
    const g=await turn(thread,'Generate one small, simple image of a green square with your image generation tool. Then reply with the word done.',CLAUDE);
    const made=g.items.find(i=>i.type==='imageGeneration');
    check('Claude makes an image with the ChatGPT sign-in',g.status==='completed'&&!!made&&!/fail/i.test(made.status??''),JSON.stringify([g.error,g.text,g.items.map(i=>i.type),logs.slice(-8).map(x=>[x.event,x.path,x.status])]).slice(0,900));
    const h=await turn(thread,'What color is the image Claude made? One word.',GPT);
    check('GPT continues a chat with an image Claude made',h.status==='completed'&&/green/i.test(h.text),JSON.stringify([h.error,h.text]).slice(0,400));
  });
  await step('a chat left idle past the cache',async()=>{
    const thread=await start(CLAUDE);
    await turn(thread,'Remember the code ECHO-5518. Reply ok.',CLAUDE);await quiet();
    const s=sessionOf(thread);const [k,c]=[...b.idle.candidates].find(([,x])=>x.thread===thread)??[];
    if(!k)throw new Error('the chat was not a candidate for idle compaction');
    // At most two run at once, and the chats above are candidates too.
    for(const other of b.idle.candidates.keys())if(other!==k)b.idle.candidates.delete(other);
    await idleCompactions(b,c.cacheAt+54*60000+1);await Promise.all([...b.idle.jobs]);
    check('it is compacted while the cache is warm',!!s.record.idle?.checkpoint,JSON.stringify(logs.filter(x=>/^idle/.test(x.event)).slice(-2)));
    s.record.idle.at-=HOUR+1;s.save();
    const from=logs.length;
    const r=await turn(thread,'Which code did I ask you to remember? Reply with only the code.',CLAUDE);
    check('on return the app compacts first, and Claude answers from the summary',r.status==='completed'&&r.text.includes('ECHO-5518')&&seen('idle_compaction_used',from).some(x=>x.compact_first)&&seen('compaction_from_checkpoint',from).length===1&&seen('claude_start',from).length===1,JSON.stringify([r.error,r.text,logs.slice(from).map(x=>x.event)]).slice(0,600));
    check('the app shows that compaction, and no trace of the call that asked for it',r.items.some(x=>x.type==='contextCompaction')&&!JSON.stringify(r.items).includes('claude_bridge_checkpoint'),r.items.map(x=>x.type).join(', '));
    const g=await turn(thread,'Which code did I ask you to remember? Reply with only the code.',GPT);
    check('GPT continues from there',g.status==='completed'&&g.text.includes('ECHO-5518'),JSON.stringify([g.error,g.text]).slice(0,400));
  });
  await step('a chat whose Claude Code transcript is gone',async()=>{
    const thread=await start(CLAUDE);
    await turn(thread,'Remember the code FOXTROT-2260. Reply ok.',CLAUDE);await quiet();
    const id=sessionOf(thread).record.claudeId,root=path.join(process.env.CLAUDE_CONFIG_DIR??path.join(os.homedir(),'.claude'),'projects');
    const files=fs.readdirSync(root).filter(d=>d.includes('bridge-picker-live')).map(d=>path.join(root,d,id+'.jsonl')).filter(f=>fs.existsSync(f));
    if(!files.length)throw new Error('no transcript of this chat was found');
    for(const f of files)fs.unlinkSync(f);
    const from=logs.length;
    const r=await turn(thread,'Which code did I ask you to remember? Reply with only the code.',CLAUDE);
    check('it is rebuilt in the same turn, with no error',r.status==='completed'&&r.text.includes('FOXTROT-2260')&&seen('native_session_missing',from).length===1,JSON.stringify([r.error,r.text,logs.slice(from).map(x=>x.event)]).slice(0,600));
  });
  await step('a Claude parent and a GPT helper request',async()=>{
    const schema={type:'object',properties:{title:{type:'string'}},required:['title'],additionalProperties:false};
    const thread=await start(CLAUDE);
    const r=await turnWith(thread,'Give a short title for a chat about fixing a leaking tap.',{model:CLAUDE,outputSchema:schema});
    check('a structured answer is valid JSON',typeof JSON.parse(r.text).title==='string',r.text.slice(0,200));
  });
  const bad=problems();
  check('no errors in the bridge log',!bad.length,JSON.stringify(bad).slice(0,800));
  const told=notes.filter(n=>n.method==='error');
  check('no errors in the app',!told.length,JSON.stringify(told.map(n=>n.params)).slice(0,600));
} catch(error){check('the run',false,error.message+' '+stderr.slice(-600));}
finally {
  server.kill('SIGTERM');await new Promise(r=>server.once('exit',r));await b.close();
  if(process.env.E2E_KEEP_LOG)fs.writeFileSync(process.env.E2E_KEEP_LOG,logs.map(x=>JSON.stringify(x)).join('\n'));
  fs.rmSync(dir,{recursive:true,force:true,maxRetries:20,retryDelay:200});
  const root=path.join(process.env.CLAUDE_CONFIG_DIR??path.join(os.homedir(),'.claude'),'projects');
  for(const d of fs.existsSync(root)?fs.readdirSync(root):[])if(d.includes(path.basename(dir)))fs.rmSync(path.join(root,d),{recursive:true,force:true});
}
async function turnWith(thread,text,extra) {
  const from=notes.length,done=finished(thread);
  await call('turn/start',{threadId:thread,input:input(text),...extra});await done;
  return {text:notes.slice(from).filter(n=>n.method==='item/completed'&&n.params.item?.type==='agentMessage').map(n=>n.params.item.text).at(-1)??''};
}
const failed=results.filter(x=>!x.ok);
console.log(failed.length?'FAILURES: '+failed.map(x=>x.name).join(' | '):`ALL PASS (${results.length})`);
process.exit(failed.length?1:0);

