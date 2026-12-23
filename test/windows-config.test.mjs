// The Windows installer's config.toml editing. The pure parts run anywhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {addSetting, removeSetting, isSet, gatewayUrl, resetClaudeDefault} from '../scripts/windows/config.mjs';
import {pickerOn, pickerOff, pickerStatus} from '../scripts/windows/picker.mjs';
import {isPrivate, makePrivate, writeAtomic} from '../scripts/windows/files.mjs';

const windows=process.platform==='win32';
const url=gatewayUrl(19480,'fixture_key-1');
const slugs=new Set(['claude-opus','claude-haiku']);
const shapes={
  empty:'',
  'no tables':'model = "gpt-6"\n',
  'no final newline':'model = "gpt-6"',
  'one table':'model = "gpt-6"\n\n[windows]\nsandbox = "elevated"\n',
  'starts with a table':'[features]\nx = true\n',
  'blank lines at the end':'a = 1\n\n\n[t]\nb = 2\n\n\n',
  'table without a blank line':'a = 1\n[t]\nb = 2',
  'multi-line values':'notify = [\n  "[x]",\n  "openai_base_url = 1",\n]\ntext = """\n[not a table]\nopenai_base_url = "no"\n"""\n[t]\nb = 2\n',
  comments:'# first\n\n# openai_base_url = "https://example.com"\nmodel = "gpt-6" # why\n\n# about t\n[t]\n',
  'other scripts':'[projects.\'C:\\Users\\José 山田\\my code\']\ntrust_level = "trusted"\n',
};
const cases=Object.entries(shapes).flatMap(([name,text])=>[[name,text],[name+', CRLF',text.replaceAll('\n','\r\n')],[name+', BOM','\ufeff'+text],[name+', BOM and CRLF','\ufeff'+text.replaceAll('\n','\r\n')]]);

test('the setting goes in the root table with the file\'s own line endings and comes out again',()=>{
  for(const [name,text] of cases) {
    const added=addSetting(text,url);
    assert.ok(isSet(added),name);
    assert.equal(added.startsWith('\ufeff'),text.startsWith('\ufeff'),name);
    if(text.includes('\r\n'))assert.doesNotMatch(added,/[^\r]\n/,name);else assert.doesNotMatch(added,/\r/,name);
    const removed=removeSetting(added);
    // Only a missing newline at the end of the root lines stays added.
    assert.ok(removed===text||/no final newline/.test(name)&&removed.trimEnd()===text,name+': '+JSON.stringify(removed));
    assert.equal(removeSetting(text),text,name);
  }
});
test('a setting the app moved, or one without its comment, is still found and removed',()=>{
  const bare=`openai_base_url = "${url}"\nmodel = "gpt-6"\n\n[t]\nb = 2\n`;
  assert.equal(removeSetting(bare),'model = "gpt-6"\n\n[t]\nb = 2\n');
  const apart=addSetting('a = 1\n[t]\n',url).replace(/(# Added.*\n)(openai.*\n)/,'$1z = 1\n$2');
  assert.equal(removeSetting(apart),'a = 1\nz = 1\n[t]\n');
});
test('another base URL or provider is left alone',()=>{
  assert.throws(()=>addSetting('openai_base_url = "https://example.com"\n',url),/already sets openai_base_url/);
  assert.throws(()=>addSetting('model_provider = "azure"\n',url),/model provider azure/);
  assert.ok(isSet(addSetting('model_provider = "openai"\n',url)));
  const own='openai_base_url = "https://example.com"\n';assert.equal(removeSetting(own),own);
});
test('a Claude default model goes back to the one from before',()=>{
  const now='model = "claude-opus"\r\nmodel_reasoning_effort = "max"\r\n[t]\r\n';
  assert.deepEqual(resetClaudeDefault(now,'model = "gpt-6"\r\nmodel_reasoning_effort = "low"\r\n',slugs),{text:'model = "gpt-6"\r\nmodel_reasoning_effort = "low"\r\n[t]\r\n',model:'gpt-6'});
  assert.deepEqual(resetClaudeDefault(now,'',slugs),{text:'[t]\r\n',model:''});
  assert.equal(resetClaudeDefault('model = "gpt-6"\n','',slugs).model,null);
});

function profile(t,text,name='claude bridge José ') {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),name));t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100}));
  const codex=path.join(root,'.codex'),runtime=path.join(root,'runtime');fs.mkdirSync(codex);fs.mkdirSync(runtime);
  const config=path.join(codex,'config.toml'),cache=path.join(codex,'models_cache.json');
  if(text!=null)fs.writeFileSync(config,text);
  fs.writeFileSync(cache,'{"models":[{"slug":"gpt-6"}]}');
  return {codex,runtime,config,cache,on:()=>pickerOn({codex,runtime,port:19480,key:'fixture_key-1'}),off:()=>pickerOff({codex,runtime})};
}
test('turning the picker on and off restores the file byte for byte',t=>{
  for(const [name,text] of cases) {
    const p=profile(t,text);p.on();assert.ok(pickerStatus(p),name);
    assert.equal(p.on().changed,false);
    fs.writeFileSync(p.cache,'{"models":[{"slug":"claude-opus"}]}');
    assert.equal(p.off().how,'exact');
    assert.equal(fs.readFileSync(p.config,'utf8'),text,name);
    assert.equal(fs.readFileSync(p.cache,'utf8'),'{"models":[{"slug":"gpt-6"}]}');
    assert.deepEqual(fs.readdirSync(p.codex).sort(),['config.toml','models_cache.json']);
  }
  const none=profile(t,null);none.on();none.off();assert.equal(fs.existsSync(none.config),false);
});
test('a move to another port keeps the file from before the first install as what comes back',t=>{
  const text='model = "gpt-6"\n\n[t]\nb = 2\n';const p=profile(t,text);p.on();
  fs.writeFileSync(p.config,fs.readFileSync(p.config,'utf8').replace('"gpt-6"','"claude-opus"'));
  assert.equal(pickerOn({codex:p.codex,runtime:p.runtime,port:19481,key:'fixture_key-1'}).changed,true);
  const now=fs.readFileSync(p.config,'utf8');assert.match(now,/127\.0\.0\.1:19481/);assert.match(now,/claude-opus/);assert.doesNotMatch(now,/19480/);
  p.off();assert.equal(fs.readFileSync(p.config,'utf8'),text);
});
test('later changes by the app stay when the picker is turned off',t=>{
  const p=profile(t,'model = "gpt-6"\n\n[t]\nb = 2\n');p.on();
  fs.writeFileSync(p.config,fs.readFileSync(p.config,'utf8').replace('gpt-6','claude-opus')+'\n[new]\nc = 3\n');
  assert.equal(p.off().how,'edited');
  assert.equal(fs.readFileSync(p.config,'utf8'),'model = "gpt-6"\n\n[t]\nb = 2\n\n[new]\nc = 3\n');
});
test('a config.toml that is not UTF-8 is refused and left alone',t=>{
  const p=profile(t,null);const bytes=Buffer.from([0x61,0x3d,0x22,0xe9,0x22,0x0a]);fs.writeFileSync(p.config,bytes);
  assert.throws(p.on,/not valid UTF-8/);assert.ok(fs.readFileSync(p.config).equals(bytes));
});

const script=fileURLToPath(new URL('../scripts/windows/uninstall.ps1',import.meta.url));
const restore=(p,...args)=>execFileSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',script,'-SettingOnly','-Runtime',p.runtime,'-CodexHome',p.codex,...args],{encoding:'utf8',windowsHide:true});
test('uninstall.ps1 puts the file back without Node or the bridge',{skip:!windows},t=>{
  // One PowerShell start per case is slow, so the shapes that differ most.
  for(const name of ['one table, BOM and CRLF','no final newline','other scripts, CRLF']) {
    const text=new Map(cases).get(name);
    const p=profile(t,text);p.on();restore(p);
    assert.equal(fs.readFileSync(p.config,'utf8'),text,name);
    assert.equal(fs.existsSync(path.join(p.runtime,'picker.json')),false);
  }
  // The app saved a Claude model as the default since.
  {const before='\ufeffmodel = "gpt-6"\r\nmodel_reasoning_effort = "low"\r\n\r\n[t]\r\nmodel = "claude-x"\r\n';const p=profile(t,before);p.on();
   fs.writeFileSync(p.config,fs.readFileSync(p.config,'utf8').replace('"gpt-6"','"claude-opus"').replace('"low"','"max"'));restore(p);assert.equal(fs.readFileSync(p.config,'utf8'),before);}
  {const p=profile(t,null);p.on();restore(p);assert.equal(fs.existsSync(p.config),false);}
  // Changed since, with the bridge's folder gone.
  const p=profile(t,new Map(cases).get('multi-line values'));p.on();
  fs.appendFileSync(p.config,'\n[new]\nc = 3\n');fs.rmSync(p.runtime,{recursive:true});
  const expected=removeSetting(fs.readFileSync(p.config,'utf8'));restore(p);
  assert.equal(fs.readFileSync(p.config,'utf8'),expected);
  assert.match(restore(p),/was not pointed at the bridge/);
  assert.equal(fs.readFileSync(p.config,'utf8'),expected);
});
test('a private folder and what is written in it open for this account only',{skip:!windows},t=>{
  const p=profile(t,'');assert.equal(isPrivate(p.codex),false);
  const dir=path.join(p.runtime,'private [1] 山');makePrivate(dir);
  const file=path.join(dir,'token');fs.writeFileSync(file,'x');writeAtomic(file,'y');
  assert.ok(isPrivate(dir));assert.ok(isPrivate(file));assert.equal(fs.readFileSync(file,'utf8'),'y');
});
