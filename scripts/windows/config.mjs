// The one setting picker mode adds to the ChatGPT app's config.toml.
import {rootEnd, rootKeys, stringValue} from './toml.mjs';

export const PROJECT='claude-for-chatgpt-desktop';
const MARK_START='# Added by '+PROJECT;
export const MARK=MARK_START+'. Remove with: powershell -ExecutionPolicy Bypass -File "%USERPROFILE%\\.'+PROJECT+'\\uninstall.ps1"';
export const gatewayUrl=(port,key)=>`http://127.0.0.1:${port}/g/${key}/backend-api/codex`;
const isOurs=value=>typeof value==='string'&&/^http:\/\/127\.0\.0\.1:\d+\/g\/[^/]+\//.test(value);
const setting=text=>rootKeys(text).find(s=>s.name==='openai_base_url');
export const isSet=text=>{const s=setting(text);return !!s&&isOurs(stringValue(text,s));};

// The line goes at the end of the root table, in the file's own line endings.
export function addSetting(text,url) {
  if(setting(text))throw new Error('Your config.toml already sets openai_base_url. Picker mode would replace it, so nothing was changed.');
  const provider=rootKeys(text).find(s=>s.name==='model_provider');
  if(provider&&stringValue(text,provider)!=='openai')
    throw new Error(`This profile uses the model provider ${stringValue(text,provider)??'set in model_provider'}. Picker mode works on a profile that uses ChatGPT's own OpenAI connection. Nothing was changed.`);
  const eol=text.includes('\r\n')?'\r\n':'\n',end=rootEnd(text);
  let root=text.slice(0,end);const rest=text.slice(end);
  if(root.replace('\ufeff','')&&!root.endsWith('\n'))root+=eol;
  return root+MARK+eol+'openai_base_url = '+JSON.stringify(url)+eol+(rest?eol:'')+rest;
}

// Takes out the setting, the comment above it and the blank line addSetting
// put before a table, and leaves every other byte as it is. The app can
// rewrite the file, so each of the three may be gone or have moved.
export function removeSetting(text) {
  const s=setting(text);
  if(s&&isOurs(stringValue(text,s))) {
    const before=text.slice(0,s.start);let after=text.slice(s.end);
    if(/^\r?\n[ \t]*\[/.test(after)&&markAt(before)!==null)after=after.replace(/^\r?\n/,'');
    text=before+after;
  }
  for(let at=markAt(text.slice(0,rootEnd(text)));at!==null;at=markAt(text.slice(0,rootEnd(text)))) {
    const end=text.indexOf('\n',at);text=text.slice(0,at)+(end<0?'':text.slice(end+1));
  }
  return text;
}
function markAt(root) {
  const m=new RegExp('^\\ufeff?'+MARK_START.replace(/[-.]/g,'\\$&')+'\\b.*$','m').exec(root);
  return m?m.index+(m[0].startsWith('\ufeff')?1:0):null;
}

// The app saves the model last picked as the default. A Claude model left
// there would make new chats ask OpenAI for a model it does not have, so the
// default from before the install comes back, or the line goes.
// Returns the text and the restored model: '' when removed, null when unchanged.
export function resetClaudeDefault(text,backup,slugs) {
  const line=(source,name)=>{const s=source==null?null:rootKeys(source).find(x=>x.name===name);return s?{...s,text:source.slice(s.start,s.end),value:stringValue(source,s)}:null;};
  const model=line(text,'model');
  if(!model||!slugs.has(model.value))return {text,model:null};
  let old=line(backup,'model');if(old&&slugs.has(old.value))old=null;
  const ended=x=>x?(x.text.endsWith('\n')?x.text:x.text+'\n'):'';
  const edits=[[model,ended(old)]];
  const effort=line(text,'model_reasoning_effort');
  if(backup!=null&&effort)edits.push([effort,ended(line(backup,'model_reasoning_effort'))]);
  for(const [s,replacement] of edits.sort((a,b)=>b[0].start-a[0].start))text=text.slice(0,s.start)+replacement+text.slice(s.end);
  return {text,model:old?.value??''};
}
