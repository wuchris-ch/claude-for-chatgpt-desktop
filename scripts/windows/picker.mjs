// Turns Claude in the ChatGPT app's model picker on and off. As in
// scripts/picker.py, one setting in config.toml points the app at the bridge.
import fs from 'node:fs';
import path from 'node:path';
import {addSetting, gatewayUrl, isSet, removeSetting, resetClaudeDefault} from './config.mjs';
import {decodeConfig, readJson, readOr, sha, writeAtomic} from './files.mjs';

const stateFile=runtime=>path.join(runtime,'picker.json');
export function claudeSlugs(runtime) {
  const slugs=new Set(['claude-fable','claude-opus','claude-opus-5-5','claude-sonnet','claude-haiku']);
  try{const launch=readJson(path.join(runtime,'launch.json'));for(const m of readJson(launch.models_file??path.join(launch.app,'claude-models.json')).models)for(const slug of [m.slug,...m.previous_slugs??[]])slugs.add(slug);}catch{}
  return slugs;
}

export function pickerOn({codex,runtime,port,key}) {
  const config=path.join(codex,'config.toml'),cache=path.join(codex,'models_cache.json');
  const read=()=>readOr(config);
  const found=read();let original=found??Buffer.alloc(0);const before=decodeConfig(original);
  const url=gatewayUrl(port,key),state=readJson(stateFile(runtime));
  if(isSet(before)) {
    if(state&&before.includes(JSON.stringify(url)))return {changed:false,config,backup:state.backup};
    // Left by a copy with another key or port. It stays out of the backup.
    original=Buffer.from(removeSetting(before));
  }
  const updated=Buffer.from(addSetting(original.toString(),url));
  if(!isSet(updated.toString()))throw new Error('Picker mode could not add its setting to config.toml safely. Nothing was changed.');
  const backup=path.join(runtime,'backups',new Date().toISOString().replace(/[-:]/g,'').replace('T','-').slice(0,15)+'-'+process.pid);
  fs.mkdirSync(backup,{recursive:true});
  // After a move to another port, the default model to go back to is still the
  // one from before the first install.
  const older=state&&isSet(before)?readOr(path.join(state.backup??'','config.toml'))?.toString():null;
  fs.writeFileSync(path.join(backup,'config.toml'),older==null?original:resetClaudeDefault(original.toString(),older,claudeSlugs(runtime)).text);
  if(fs.existsSync(cache))fs.copyFileSync(cache,path.join(backup,'models_cache.json'));
  // The state goes first: uninstall can undo a setting it knows about, and an
  // unused state does no harm.
  writeAtomic(stateFile(runtime),JSON.stringify({codex_home:codex,backup,config_existed:state&&isSet(before)?state.config_existed:!!found,config_sha_after:sha(updated),port,installed_at:new Date().toISOString()},null,2));
  // The app saves settings while it runs.
  if(!(read()??Buffer.alloc(0)).equals(found??Buffer.alloc(0)))throw new Error('ChatGPT changed config.toml at the same moment. Nothing was changed. Run this again.');
  fs.mkdirSync(codex,{recursive:true});writeAtomic(config,updated);
  return {changed:true,config,backup};
}

// Throws what pickerOn would refuse, before the installer changes anything.
export function pickerCheck({codex}) {
  const text=decodeConfig(readOr(path.join(codex,'config.toml'))??Buffer.alloc(0));
  if(!isSet(text))addSetting(text,gatewayUrl(1,'check'));
}

export function pickerOff({codex,runtime}) {
  const state=readJson(stateFile(runtime));
  if(state?.codex_home)codex=state.codex_home;
  const config=path.join(codex,'config.toml'),cache=path.join(codex,'models_cache.json');
  const current=readOr(config),slugs=claudeSlugs(runtime);
  const saved=state?readOr(path.join(state.backup,'config.toml')):null;
  let how=null;
  if(current&&(state||isSet(decodeConfig(current)))) {
    const exact=saved&&sha(current)===state.config_sha_after;
    const {text,model}=resetClaudeDefault(exact?decodeConfig(saved):removeSetting(decodeConfig(current)),exact?null:saved?.toString()??null,slugs);
    if(isSet(text))throw new Error('The setting could not be removed from config.toml. GPT will not work until you delete the openai_base_url line there.');
    if(exact&&!state.config_existed&&!text)fs.rmSync(config);
    else if(!Buffer.from(text).equals(current))writeAtomic(config,text);
    how=exact&&model===null?'exact':'edited';
  }
  // The app's saved model list has the Claude entries; it downloads a new one.
  const list=readOr(cache);
  if(list?.includes('"claude-')) {
    const old=state?readOr(path.join(state.backup,'models_cache.json')):null;
    if(old&&!old.includes('"claude-'))writeAtomic(cache,old);else fs.rmSync(cache,{force:true});
  }
  fs.rmSync(stateFile(runtime),{force:true});
  return {config,how,backup:state?.backup??null};
}

export function pickerStatus({codex}) {const data=readOr(path.join(codex,'config.toml'));return !!data&&isSet(data.toString());}
