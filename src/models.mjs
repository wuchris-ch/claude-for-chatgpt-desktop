import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

// Reasoning levels Claude Code accepts with --effort.
export const EFFORTS=['low','medium','high','xhigh','max'];
// Claude Code's family aliases. An alias follows Claude Code to new releases;
// a full model id such as claude-opus-5-5 pins one version.
const FAMILIES=['opus','sonnet','haiku','fable'];
export const DEFAULT_MODELS_FILE=new URL('../claude-models.json',import.meta.url);

export function loadModels(file=process.env.CLAUDE_BRIDGE_MODELS||DEFAULT_MODELS_FILE) {
  return parseModels(JSON.parse(fs.readFileSync(file,'utf8')),{dir:path.dirname(file instanceof URL?fileURLToPath(file):path.resolve(file))});
}

// A catalog's "runners" are programs that run a model in place of Claude Code.
// The bridge starts one with Node and Claude Code's own arguments, and it
// speaks Claude Code's stream-json protocol, so any other command-line agent
// can stand behind it. replay_bytes is the longest message it takes. Its name
// is also its folder beside the bridge's sessions, so it cannot be one the
// bridge uses.
const TAKEN_FOLDERS=new Set(['empty-workspace','response-cache','tool-sets']);
function parseRunners(given,dir) {
  const runners=new Map();
  for(const [name,r] of Object.entries(given??{})) {
    if(!/^[a-z0-9][a-z0-9-]*$/.test(name)||TAKEN_FOLDERS.has(name))throw new Error(`Runner ${name}: use a name of lowercase letters, digits and dashes.`);
    if(typeof r?.command!=='string'||!r.command.trim())throw new Error(`Runner ${name} needs a "command", the JavaScript file to run.`);
    if(r.replay_bytes!==undefined&&(!Number.isInteger(r.replay_bytes)||r.replay_bytes<=0))throw new Error(`Runner ${name}: replay_bytes must be a positive integer.`);
    runners.set(name,Object.freeze({name,label:typeof r.label==='string'&&r.label.trim()?r.label:name,command:path.resolve(dir,r.command),replay_bytes:r.replay_bytes??null}));
  }
  return runners;
}

// "opus" and "opus[1m]" name a family; anything else is a model id.
export function familyOf(name) {
  const base=name.replace(/\[1m\]$/i,'').toLowerCase();
  return FAMILIES.includes(base)?base:null;
}

export function parseModels(config,{dir=process.cwd()}={}) {
  const models=config?.models;
  if(!Array.isArray(models)||!models.length)throw new Error('The model catalog needs a non-empty "models" list.');
  const seen=new Set(),runners=parseRunners(config.runners,dir);
  const list=models.map(m=>{
    for(const key of ['slug','claude_model','display_name'])
      if(typeof m?.[key]!=='string'||!m[key].trim())throw new Error(`Each model needs a "${key}" string.`);
    if(seen.has(m.slug))throw new Error(`Duplicate model slug ${m.slug}.`);
    seen.add(m.slug);
    const efforts=m.efforts??[];
    if(!Array.isArray(efforts)||efforts.some(e=>!EFFORTS.includes(e)))throw new Error(`${m.slug}: efforts must be drawn from ${EFFORTS.join(', ')}.`);
    const defaultEffort=efforts.length?(m.default_effort??(efforts.includes('medium')?'medium':efforts[0])):null;
    if(defaultEffort!==null&&!efforts.includes(defaultEffort))throw new Error(`${m.slug}: default_effort must be one of its efforts.`);
    if(!Number.isInteger(m.context_window)||m.context_window<=0)throw new Error(`${m.slug}: context_window must be a positive integer.`);
    // false: the key that stands in at a plan limit cannot run this model (see limitApiKeyCommand).
    if(m.api_key!==undefined&&typeof m.api_key!=='boolean')throw new Error(`${m.slug}: api_key must be true or false.`);
    if(m.runner!==undefined&&!runners.has(m.runner))throw new Error(`${m.slug}: runner ${m.runner} is not in the catalog's "runners".`);
    const previous=m.previous_slugs??[];
    if(!Array.isArray(previous)||previous.some(x=>typeof x!=='string'||!x.trim()))throw new Error(`${m.slug}: previous_slugs must be a list of slugs.`);
    return Object.freeze({...m,description:m.description??'',efforts:Object.freeze([...efforts]),default_effort:defaultEffort,family:familyOf(m.claude_model),runner:runners.get(m.runner)??null,previous_slugs:Object.freeze([...previous])});
  });
  // A chat saved on a model that an entry replaced names the old slug in every
  // request and in the bridge's session record. It runs the replacement.
  const replaced=new Map();
  for(const m of list)for(const old of m.previous_slugs) {
    if(seen.has(old)||replaced.has(old))throw new Error(`Previous slug ${old} is already in the catalog.`);
    replaced.set(old,m);
  }
  const fallback=config.default??list[0].slug;
  if(!seen.has(fallback))throw new Error(`Default model ${fallback} is not in the catalog.`);
  // The entry that writes chat titles, when the catalog names one.
  const title=config.title_model??null;
  const prediction=config.prediction_model??null;
  if(prediction!==null&&!list.some(m=>m.slug===prediction))throw new Error(`Prediction model ${prediction} is not in the catalog.`);
  if(title!==null&&!seen.has(title))throw new Error(`Title model ${title} is not in the catalog.`);
  return Object.freeze({list:Object.freeze(list),default:fallback,title:title===null?null:list.find(m=>m.slug===title),prediction:list.find(m=>m.slug===(prediction??title))??null,get:slug=>list.find(m=>m.slug===slug)??replaced.get(slug)});
}

// Claude Code reports the model it started. An alias accepts any model of its
// family, because an organization restriction can substitute another version
// of it; a model id must match exactly, apart from the [1m] context suffix.
export function startedModelMatches(model,actual) {
  if(typeof actual!=='string')return false;
  if(model.family)return actual.startsWith(`claude-${model.family}-`);
  return actual.replace(/\[1m\]$/i,'')===model.claude_model.replace(/\[1m\]$/i,'');
}

// Claude Code model ids carry their version: claude-fable-5-1, claude-opus-5,
// claude-haiku-4-5-20251001. Returns "5.1", "5" or "4.5", or null for an id of
// another family or shape.
export function versionOf(id,family) {
  const m=/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[1m\])?$/i.exec(typeof id==='string'?id:'');
  if(!m||(family&&m[1].toLowerCase()!==family))return null;
  return m[3]?`${m[2]}.${m[3]}`:m[2];
}

// An alias entry is named after the model Claude Code last started for it, so
// "Claude Fable 5.1" reads "Claude Fable 5.5" once Claude Code moves the alias
// on. An entry that pins a model id keeps the name its catalog gives it.
export function labelFor(model,started) {
  const version=model.family?versionOf(started,model.family):null;
  return version?`${model.display_name.replace(/\s+\d+(?:\.\d+)*$/,'')} ${version}`:model.display_name;
}

// The catalog list with each entry named by labelFor. started maps a slug to
// the model id Claude Code last started for it.
export function labeled(models,started=new Map()) {
  return {...models,list:models.list.map(m=>({...m,display_name:labelFor(m,started.get(m.slug))}))};
}

// A model listed without efforts, such as Haiku 4.5, has no effort setting:
// the desktop's fixed level is accepted and nothing is passed to Claude Code.
export function effortFor(model,requested) {
  if(!model.efforts.length)return null;
  let effort=requested??model.default_effort;
  // GPT's lowest levels can carry over when a thread switches to Claude.
  if(['none','minimal'].includes(effort)&&!model.efforts.includes(effort))effort=model.efforts[0];
  if(!model.efforts.includes(effort))
    throw Object.assign(new Error(`${model.display_name} does not support ${effort} effort. Choose one of: ${model.efforts.join(', ')}.`),{statusCode:400});
  return effort;
}
