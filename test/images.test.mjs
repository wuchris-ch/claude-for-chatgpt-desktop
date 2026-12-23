import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {zstdCompressSync} from 'node:zlib';
import {startBridge,providerKey} from '../src/server.mjs';

async function setup(t,handler,options={}) {
 const upstream=http.createServer(handler);await new Promise(r=>upstream.listen(0,'127.0.0.1',r));
 const stateDir=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-images-test-'));const logs=[];
 const bridge=await startBridge({stateDir,token:'local-fixture-key',port:0,imagesUpstream:`http://127.0.0.1:${upstream.address().port}/codex/images`,log:(event,data)=>logs.push({event,...data}),...options});
 t.after(async()=>{await bridge.close();upstream.closeAllConnections();await new Promise(r=>upstream.close(r));fs.rmSync(stateDir,{recursive:true,force:true,maxRetries:30,retryDelay:100});});
 const post=(route,body,headers={},raw)=>fetch(bridge.url+route,{method:'POST',headers:{'X-Claude-Bridge-Key':'local-fixture-key',Authorization:'Bearer isolated-fixture-token','Content-Type':'application/json',...headers},body:raw??JSON.stringify(body)});
 return {bridge,post,logs,stateDir};
}
const collect=received=>async(req,res)=>{
 let raw='';for await(const chunk of req)raw+=chunk;received.push({url:req.url,headers:req.headers,body:JSON.parse(raw)});
 res.writeHead(200,{'Content-Type':'application/json','x-codex-imagegen-request-id':'req-fixture-1'});res.end(JSON.stringify({created:1,data:[{b64_json:'private-fixture-image'}]}));
};

test('an image request goes to the image endpoint with only the isolated login, and the image comes back',async t=>{
 const received=[];const {post,logs}=await setup(t,collect(received));
 // The fields of each request, as the desktop app sends them.
 const generate={prompt:'private-fixture-prompt',output_format:'png',frame_count:1,frame_duration_ms:0,background:'opaque',model:'gpt-image-2',quality:'medium',size:'1024x1024'};
 const a=await post('/v1/images/generations',generate,{'ChatGPT-Account-Id':'isolated-account',Cookie:'must-not-forward','x-codex-image-turn-id':'turn-1','x-codex-turn-metadata':'{"turn_id":"turn-1"}',Originator:'codex_desktop'});
 assert.equal(a.status,200);assert.deepEqual(await a.json(),{created:1,data:[{b64_json:'private-fixture-image'}]});
 assert.equal(a.headers.get('x-codex-imagegen-request-id'),'req-fixture-1');
 assert.equal(received[0].url,'/codex/images/generations');assert.deepEqual(received[0].body,generate);
 assert.equal(received[0].headers.authorization,'Bearer isolated-fixture-token');assert.equal(received[0].headers['chatgpt-account-id'],'isolated-account');
 assert.equal(received[0].headers['x-codex-image-turn-id'],'turn-1');assert.equal(received[0].headers.originator,'codex_desktop');
 assert.equal(received[0].headers['x-claude-bridge-key'],undefined);assert.equal(received[0].headers.cookie,undefined);
 const edit={images:[{image_url:'data:image/png;base64,Zm9v'},{file_id:'file-image'}],prompt:'private-fixture-prompt',background:'auto',model:'gpt-image-2',quality:'high',size:'auto'};
 const b=await post('/v1/images/edits',edit,{'content-encoding':'zstd'},zstdCompressSync(Buffer.from(JSON.stringify(edit))));
 assert.equal(b.status,200);await b.text();assert.equal(received[1].url,'/codex/images/edits');assert.deepEqual(received[1].body,edit);
 assert.deepEqual(logs.filter(x=>x.event==='image_request').map(x=>({route:x.route,status:x.status,model:x.model,inputs:x.inputs,bytes:x.bytes>0})),
  [{route:'generations',status:200,model:'gpt-image-2',inputs:0,bytes:true},{route:'edits',status:200,model:'gpt-image-2',inputs:2,bytes:true}]);
 assert.equal(logs.filter(x=>x.event==='unsupported_endpoint').length,0);
 const metadata=JSON.stringify(logs);
 for(const secret of ['private-fixture-prompt','private-fixture-image','isolated-fixture-token','isolated-account','local-fixture-key','Zm9v'])assert.ok(!metadata.includes(secret));
});

test('the app\'s own provider path reaches the image endpoint, and a wrong key does not',async t=>{
 const received=[];const {bridge}=await setup(t,collect(received));
 const keyed=key=>fetch(`${bridge.url}/k/${key}/v1/images/generations`,{method:'POST',headers:{Authorization:'Bearer isolated-fixture-token','Content-Type':'application/json'},body:JSON.stringify({prompt:'a fox'})});
 const ok=await keyed(providerKey('local-fixture-key'));assert.equal(ok.status,200);await ok.text();assert.equal(received.length,1);
 const refused=await keyed('wrong-key');assert.equal(refused.status,403);assert.equal(received.length,1);
});

test('an image request without the isolated login, or without a prompt, is refused before it leaves the bridge',async t=>{
 const received=[];const {post}=await setup(t,collect(received));
 // The bridge token is not a ChatGPT login.
 const own=await post('/v1/images/generations',{prompt:'a fox'},{Authorization:'Bearer local-fixture-key'});
 assert.equal(own.status,401);assert.match((await own.json()).error.message,/ChatGPT sign-in of the Claude window/);
 assert.equal((await post('/v1/images/generations',{model:'gpt-image-2'})).status,400);
 assert.equal((await post('/v1/images/edits',{prompt:'add a hat'})).status,400);
 assert.equal((await post('/v1/images/generations',null,{},'not json')).status,400);
 assert.equal(received.length,0);
});

test('OpenAI\'s reason for a failed image reaches the model, and an expired login or a moved endpoint is named',async t=>{
 const answers=[[400,{error:{message:'Your request was rejected by the safety system.'}}],[429,{detail:'You have reached your image generation limit.'}],[401,{error:{message:'private-upstream-detail'}}],[404,{error:{message:'private-upstream-detail'}}],[500,'private-upstream-html']];
 const {post,logs}=await setup(t,async(req,res)=>{
  for await(const _ of req);const [status,data]=answers.shift();
  res.writeHead(status,{'Content-Type':typeof data==='string'?'text/html':'application/json'});res.end(typeof data==='string'?data:JSON.stringify(data));
 });
 const said=async()=>{const r=await post('/v1/images/generations',{prompt:'a fox'});return [r.status,(await r.json()).error.message];};
 assert.deepEqual(await said(),[400,'Your request was rejected by the safety system.']);
 assert.deepEqual(await said(),[429,'You have reached your image generation limit.']);
 const expired=await said();assert.equal(expired[0],401);assert.match(expired[1],/login expired/);
 const moved=await said();assert.equal(moved[0],502);assert.match(moved[1],/incompatible \(HTTP 404\)/);
 assert.deepEqual(await said(),[500,'OpenAI image request failed (HTTP 500).']);
 assert.deepEqual(logs.filter(x=>x.event==='image_request').map(x=>x.status),[400,429,401,502,500]);
 assert.ok(!JSON.stringify(logs).includes('private-upstream'));
});

test('a network failure is reported without details',async t=>{
 const {post,logs}=await setup(t,(req,res)=>req.socket.destroy());
 const r=await post('/v1/images/generations',{prompt:'a fox'});
 assert.equal(r.status,502);assert.match((await r.json()).error.message,/could not complete/);
 assert.equal(logs.find(x=>x.event==='image_request').status,502);
});
