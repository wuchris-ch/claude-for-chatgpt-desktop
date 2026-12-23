import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {loadModels, parseModels, familyOf, startedModelMatches, effortFor, versionOf, labelFor, labeled} from '../src/models.mjs';
import {isTitleRequest, runModelFor, helperModelFor, isSafetyFlag, safetyFlagNote} from '../src/protocol.mjs';

const entry=extra=>({slug:'m',claude_model:'opus',display_name:'Claude Opus',efforts:['low','medium','high'],context_window:1000000,...extra});

test('the shipped catalog offers Fable, Opus, Sonnet and Haiku through Claude Code aliases, and Opus 5.5 by its id',()=>{
 const models=loadModels();
 assert.equal(models.default,'claude-opus');
 assert.deepEqual(models.list.map(m=>[m.slug,m.claude_model,m.display_name,m.default_effort,m.context_window]),[
  ['claude-fable','fable','Claude Fable 5.2','high',500000],
  ['claude-opus','opus','Claude Opus 5.6','medium',500000],
  ['claude-opus-5-5','claude-opus-5-5','Claude Opus 5.5','medium',500000],
  ['claude-sonnet','sonnet','Claude Sonnet 5.6','medium',500000],
  ['claude-haiku','haiku','Claude Haiku 5.5','medium',500000]]);
 assert.equal(models.get('claude-fable').family,'fable');
 assert.deepEqual(models.get('claude-fable').efforts,['low','medium','high','xhigh','max']);
 assert.deepEqual(models.get('claude-sonnet').efforts,['low','medium','high','xhigh','max']);
 assert.deepEqual(models.get('claude-haiku').efforts,['low','medium','high','xhigh','max']);
 assert.equal(models.get('claude-opus-5-6'),undefined);
});
test('CLAUDE_BRIDGE_MODELS points the bridge at a custom catalog',t=>{
 const file=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'models-')),'models.json');
 fs.writeFileSync(file,JSON.stringify({models:[entry({slug:'opus-pinned',claude_model:'claude-opus-5-5',display_name:'Claude Opus 5.6'})]}));
 t.after(()=>fs.rmSync(path.dirname(file),{recursive:true}));
 const models=loadModels(file);
 assert.equal(models.default,'opus-pinned');assert.equal(models.get('opus-pinned').family,null);assert.equal(models.get('opus-pinned').default_effort,'medium');
});
test('catalog mistakes are reported instead of guessed',()=>{
 assert.throws(()=>parseModels({models:[]}),/non-empty "models" list/);
 assert.throws(()=>parseModels({models:[entry({claude_model:''})]}),/"claude_model" string/);
 assert.throws(()=>parseModels({models:[entry(),entry()]}),/Duplicate model slug m/);
 assert.throws(()=>parseModels({models:[entry({efforts:['ultra']})]}),/efforts must be drawn from low, medium, high, xhigh, max/);
 assert.throws(()=>parseModels({models:[entry({default_effort:'max'})]}),/default_effort must be one of its efforts/);
 assert.throws(()=>parseModels({models:[entry({context_window:0})]}),/positive integer/);
 assert.throws(()=>parseModels({default:'other',models:[entry()]}),/Default model other is not in the catalog/);
});
test('a request for a model outside the catalog gets the title model only from a desktop helper that asks for a structured answer',()=>{
 const models=loadModels();const haiku=models.get('claude-sonnet');
 const structured={text:{format:{type:'json_schema',schema:{type:'object',properties:{description:{type:'string'}}}}}};
 for(const source of ['thread_title','thread_description','thread_summary','commit_message','pull_request_message','commit_pull_request_message'])assert.equal(helperModelFor(structured,{thread_source:source},models),haiku);
 for(const source of ['user','subagent','guardian_review','memory_consolidation','code_review','automation','ambient_suggestion_safety',undefined])assert.equal(helperModelFor(structured,{thread_source:source},models),null);
 assert.equal(helperModelFor(structured,undefined,models),null);
 assert.equal(helperModelFor({},{thread_source:'thread_description'},models),null);
 // A catalog without a title model has no helper model.
 const plain=parseModels({models:[{slug:'a',claude_model:'a',display_name:'A',context_window:1}]});
 assert.equal(helperModelFor(structured,{thread_source:'thread_description'},plain),null);
});
test('a chat title request runs on the catalog\'s title model',()=>{
 const models=loadModels();const fable=models.get('claude-fable'),titles=models.get('claude-sonnet');
 assert.equal(models.title,titles);
 // What desktop 26.1016 asks for: a title of at most 60 characters and a description.
 const schema={$schema:'https://json-schema.org/draft/2020-12/schema',type:'object',properties:{title:{type:'string',minLength:1,maxLength:60},description:{type:'string',minLength:1}},required:['title','description'],additionalProperties:false};
 const title={reasoning:{effort:'low'},text:{format:{type:'json_schema',name:'title',schema}}};
 assert.equal(isTitleRequest(title),true);assert.equal(runModelFor(title,fable,models),titles);
 assert.equal(runModelFor(title,titles,models),titles);
 // Its other form: a title of at most 36 characters, alone.
 const alone={reasoning:{effort:'low'},text:{format:{type:'json_schema',name:'title',schema:{type:'object',properties:{title:{type:'string'}},required:['title'],additionalProperties:false}}}};
 assert.equal(isTitleRequest(alone),true);assert.equal(runModelFor(alone,fable,models),titles);
 // Any other request keeps the model the desktop asked for.
 const other=properties=>({text:{format:{type:'json_schema',schema:{type:'object',properties}}}});
 for(const body of [{},{text:{format:{type:'json_object'}}},other({description:{type:'string'}}),other({title:{type:'string'},description:{type:'string'},tags:{type:'array'}}),other({suggestions:{type:'array'}})]) {
  assert.equal(isTitleRequest(body),false);assert.equal(runModelFor(body,fable,models),fable);
 }
 // A title model that cannot run the effort the request asks for is not used.
 const entry=(slug,more={})=>({slug,claude_model:slug,display_name:slug,context_window:1,...more});
 const narrow=parseModels({title_model:'b',models:[entry('a',{efforts:['low','high']}),entry('b',{efforts:['high']})]});
 assert.equal(runModelFor(title,narrow.get('a'),narrow),narrow.get('a'));
 assert.equal(runModelFor({...title,reasoning:{effort:'high'}},narrow.get('a'),narrow),narrow.get('b'));
 const fixed=parseModels({title_model:'b',models:[entry('a',{efforts:['low']}),entry('b')]});
 assert.equal(runModelFor(title,fixed.get('a'),fixed),fixed.get('b'));
 // Without a title model, titles run on the model the desktop asks for.
 const plain=parseModels({models:[entry('a',{efforts:['low']})]});
 assert.equal(plain.title,null);assert.equal(runModelFor(title,plain.get('a'),plain),plain.get('a'));
 assert.throws(()=>parseModels({title_model:'z',models:[entry('a')]}),/Title model z is not in the catalog/);
});
test('aliases follow their family; model ids match exactly',()=>{
 assert.equal(familyOf('opus'),'opus');assert.equal(familyOf('Sonnet[1m]'),'sonnet');assert.equal(familyOf('claude-opus-5-5'),null);
 const alias=parseModels({models:[entry()]}).get('m');
 assert.ok(startedModelMatches(alias,'claude-opus-5-5'));assert.ok(startedModelMatches(alias,'claude-opus-6'));
 assert.ok(!startedModelMatches(alias,'claude-sonnet-5-5'));assert.ok(!startedModelMatches(alias,undefined));
 const pinned=parseModels({models:[entry({claude_model:'claude-opus-5-5[1m]'})]}).get('m');
 assert.ok(startedModelMatches(pinned,'claude-opus-5-5'));assert.ok(startedModelMatches(pinned,'claude-opus-5-5[1m]'));
 assert.ok(!startedModelMatches(pinned,'claude-opus-5-6'));
});
test('an alias entry is named after the version Claude Code started; a pinned entry keeps its name',()=>{
 assert.deepEqual(['claude-fable-5-1','claude-opus-5','claude-haiku-4-5-20251001','claude-opus-6[1m]','gpt-6','claude-opus-latest'].map(id=>versionOf(id)),['5.1','5','4.5','6',null,null]);
 assert.equal(versionOf('claude-opus-5-5','fable'),null);
 const [fable,haiku]=parseModels({models:[entry({slug:'f',claude_model:'fable',display_name:'Claude Fable 5.1'}),entry({slug:'h',claude_model:'haiku',display_name:'Claude Haiku'})]}).list;
 assert.equal(labelFor(fable),'Claude Fable 5.1');
 assert.equal(labelFor(fable,'claude-fable-5-5'),'Claude Fable 5.5');
 assert.equal(labelFor(fable,'claude-opus-5-5'),'Claude Fable 5.1');
 assert.equal(labelFor(haiku,'claude-haiku-4-5-20251001'),'Claude Haiku 4.5');
 const pinned=parseModels({models:[entry({claude_model:'claude-opus-5-5',display_name:'My Opus'})]}).get('m');
 assert.equal(labelFor(pinned,'claude-opus-5-5'),'My Opus');
 const models=loadModels();
 assert.deepEqual(labeled(models,new Map([['claude-opus','claude-opus-5-6']])).list.map(m=>m.display_name),['Claude Fable 5.2','Claude Opus 5.6','Claude Opus 5.5','Claude Sonnet 5.6','Claude Haiku 5.5']);
 assert.equal(models.get('claude-opus').display_name,'Claude Opus 5.6');
});
test('effort defaults per model, and models without effort take none',()=>{
 const models=loadModels();
 assert.equal(effortFor(models.get('claude-fable')),'high');
 assert.equal(effortFor(models.get('claude-opus')),'medium');
 assert.equal(effortFor(models.get('claude-sonnet'),'xhigh'),'xhigh');
 assert.equal(effortFor(models.get('claude-haiku')),'medium');
 const fixed=parseModels({models:[entry({slug:'haiku-4-5',claude_model:'claude-haiku-4-5-20251001',display_name:'Claude Haiku 4.5',efforts:[]})]}).get('haiku-4-5');
 assert.equal(effortFor(fixed,'high'),null);assert.equal(effortFor(fixed),null);
 assert.throws(()=>effortFor(models.get('claude-opus'),'ultra'),e=>e.statusCode===400&&/Claude Opus 5\.6 does not support ultra effort\. Choose one of: low, medium, high, xhigh, max\./.test(e.message));
});

test('the bridge and the Python setup build the same catalog entries and names',async()=>{
 const {catalogEntries}=await import('../src/catalog.mjs');
 const {execFileSync}=await import('node:child_process');
 const template={slug:'gpt-fixture',tool_mode:'code_mode_only',priority:7,input_modalities:['text','image'],model_messages:{instructions_template:'You are Codex, a coding agent.\nRules.'},service_tiers:['flex']};
 const started={'claude-fable':'claude-fable-5-5','claude-haiku':'claude-haiku-5-20261101'};
 const script='import json,sys\nsys.path.insert(0,"scripts")\nfrom sync_runtime import model_catalog\nfrom bridge_config import load_models\nprint(json.dumps(model_catalog(json.loads(sys.argv[1]),load_models(),json.loads(sys.argv[2]))))';
 const python=JSON.parse(execFileSync(process.platform==='win32'?'python':'python3',['-c',script,JSON.stringify(template),JSON.stringify(started)],{cwd:new URL('..',import.meta.url),encoding:'utf8'}));
 const node=catalogEntries(template,labeled(loadModels(),new Map(Object.entries(started))));
 assert.deepEqual(node,python);
 assert.deepEqual(node.map(m=>m.display_name),['Claude Fable 5.5','Claude Opus 5.6','Claude Opus 5.5','Claude Sonnet 5.6','Claude Haiku 5']);
 assert.match(node[0].model_messages.instructions_template,/^You are Claude Fable 5\.5, running as the main assistant/);
});

test('GPT\'s none and minimal effort map to the lowest Claude effort; other unknown levels are refused',async()=>{
 const {effortFor}=await import('../src/models.mjs');
 const model={display_name:'Claude Test',efforts:['low','medium','high'],default_effort:'medium'};
 assert.equal(effortFor(model,'minimal'),'low');assert.equal(effortFor(model,'none'),'low');
 assert.throws(()=>effortFor(model,'ultra'),e=>e.statusCode===400);
});

test('a safety flag names the model that flagged it and a Haiku model to switch to',()=>{
 const models=parseModels(JSON.parse(fs.readFileSync(new URL('../claude-models.json',import.meta.url),'utf8')));
 const said="API Error: Opus 5.5's safeguards flagged this message.\n\nRequest ID: req_1";
 assert.equal(isSafetyFlag(said),true);assert.equal(isSafetyFlag('API Error: 529 Overloaded.'),false);assert.equal(isSafetyFlag(undefined),false);
 assert.match(safetyFlagNote(models.get('claude-fable'),models,said),/^Claude Fable 5\.2's safety filter flagged.*switch this chat to Claude Haiku 5\.5 or rephrase the message\.\n\nAPI Error: Opus 5\.5's safeguards.*req_1$/s);
 // Haiku itself, or a catalog without Haiku, points at another model.
 assert.match(safetyFlagNote(models.get('claude-haiku'),models,said),/switch this chat to another model or rephrase/);
 const noHaiku={list:models.list.filter(m=>!/haiku/.test(m.claude_model))};
 assert.match(safetyFlagNote(models.get('claude-opus'),noHaiku,said),/switch this chat to another model or rephrase/);
});
