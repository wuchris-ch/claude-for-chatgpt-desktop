import fs from 'node:fs';
import path from 'node:path';

// What the key of limitApiKeyCommand may cost in one credit cycle. The API has
// no way to ask for the credit that is left, so the bridge adds up the price of
// each request it sends on the key. For December 2026 that gives $129.49, and
// the cost page of the Claude Console says $129.54.
// USD per million tokens (platform.claude.com/docs, December 30, 2026). A cache
// write costs 1.25 times the input price for five minutes and twice for an hour.
const PRICES={
  'fable-5-2':[8,40,0.2],'mythos-5-2':[8,40,0.2],'fable-5-1':[10,50,0.25],'mythos-5-1':[10,50,0.25],
  'opus-5-6':[4,20,0.2],'opus-5-5':[4,20,0.2],'sonnet-5-6':[2,10,0.1],'sonnet-5-5':[2,10,0.1],'haiku-5-5':[0.1,0.5,0.01]};
const HAIKU_LONG=[0.5,2.5,0.05],HAIKU_LONG_AT=100000;
// A release the table does not name is counted at its family's newest price, and
// a new family at the highest one.
export function priceOf(model) {
  const known=Object.keys(PRICES).find(name=>model.includes(name));
  const near=known??Object.keys(PRICES).find(name=>model.includes(name.split('-')[0]));
  return {price:PRICES[near??'fable-5-1'],known:!!known};
}
// prompt is the size of the whole prompt, for a count that has only the output.
export function requestCost(model,{input=0,cache_read=0,cache_write=0,cache_write_5m=0,output=0,prompt=input+cache_read+cache_write}) {
  let [inUsd,outUsd,readUsd]=priceOf(model).price;
  if(model.includes('haiku-5-5')&&prompt>HAIKU_LONG_AT)[inUsd,outUsd,readUsd]=HAIKU_LONG;
  return (input*inUsd+cache_read*readUsd+(cache_write-cache_write_5m)*inUsd*2+cache_write_5m*inUsd*1.25+output*outUsd)/1e6;
}
// The month that holds now, counted from any date the credit renewed or will
// renew. A day a month does not have is that month's last day.
export function creditCycle(renews,now) {
  const at=n=>{
    const last=new Date(renews.getFullYear(),renews.getMonth()+n+1,0).getDate();
    return new Date(renews.getFullYear(),renews.getMonth()+n,Math.min(renews.getDate(),last),renews.getHours(),renews.getMinutes());
  };
  let n=(now.getFullYear()-renews.getFullYear())*12+now.getMonth()-renews.getMonth();
  if(at(n)>now)n--;
  return {start:at(n),end:at(n+1)};
}
// settings: limitApiKeyMonthlyUsd, the most the bridge spends on the key in a
// cycle, and limitApiKeyRenews, when the credit renews in local time, such as
// "2027-01-03T22:17". Without a date a cycle is the calendar month. An amount
// or a date that cannot be read allows nothing, so a typing mistake costs nothing.
export function keyBudget(settings,file,log=()=>{},clock=Date.now) {
  if(settings.limitApiKeyMonthlyUsd===undefined)return null;
  const given=settings.limitApiKeyRenews,renews=given===undefined?new Date(2026,0,1):new Date(typeof given==='string'?given:NaN);
  let limit=settings.limitApiKeyMonthlyUsd;
  if(typeof limit!=='number'||!(limit>=0)||Number.isNaN(renews.getTime())) {
    log('limit_key_budget_unreadable',{amount:limit,renews:given??null});
    return {limit:0,cycle:()=>creditCycle(new Date(2026,0,1),new Date(clock())),spent:()=>0,used:()=>true,add(){}};
  }
  const cycle=()=>creditCycle(renews,new Date(clock()));
  let saved={usd:0,last:0};
  try{const s=JSON.parse(fs.readFileSync(file,'utf8'));if(Number.isFinite(s.usd)&&Number.isFinite(s.last))saved={usd:s.usd,last:s.last};}
  catch(error){if(error.code!=='ENOENT')log('limit_key_spend_unreadable',{message:error.message});}
  // The sum belongs to the cycle of its last request, so a changed date keeps it.
  const spent=()=>saved.last>=cycle().start.getTime()?saved.usd:0;
  const unknown=new Set();
  return {limit,cycle,spent,used:()=>spent()>=limit,
    add(model,usage) {
      const cost=requestCost(model,usage);if(!(cost>0))return;
      if(!priceOf(model).known&&!unknown.has(model)){unknown.add(model);log('limit_key_price_assumed',{model});}
      saved={usd:spent()+cost,last:clock()};
      try{fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});fs.writeFileSync(file+'.tmp',JSON.stringify(saved),{mode:0o600});fs.renameSync(file+'.tmp',file);}
      catch(error){log('limit_key_spend_not_saved',{message:error.message});}
    }};
}
