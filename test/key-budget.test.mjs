// What a plan-limit API key may cost: prices, credit cycles and the saved sum.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {keyBudget,requestCost,creditCycle,priceOf} from '../src/key-budget.mjs';
import {keyBudgetNote} from '../src/protocol.mjs';
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-9,a+' is not '+b);
const at=(...x)=>new Date(...x).getTime();
function place(t) {const dir=fs.mkdtempSync(path.join(os.tmpdir(),'claude-bridge-budget-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return path.join(dir,'key-spend.json');}

test('a request costs what the price page says, with cache writes by lifetime and long Haiku prompts apart',()=>{
 near(requestCost('claude-opus-5-6',{input:1e6}),4);near(requestCost('claude-opus-5-6',{output:1e6}),20);
 near(requestCost('claude-opus-5-6',{cache_read:1e6}),0.2);near(requestCost('claude-opus-5-6',{cache_write:1e6}),8);
 near(requestCost('claude-opus-5-6',{cache_write:1e6,cache_write_5m:1e6}),5);near(requestCost('claude-fable-5-2',{cache_write:1e6}),16);
 near(requestCost('claude-haiku-5-5',{input:1e5}),0.01);near(requestCost('claude-haiku-5-5',{input:2e5}),0.1);
 near(requestCost('claude-haiku-5-5',{output:1e6,prompt:2e5}),2.5);near(requestCost('claude-haiku-5-5-20260901',{output:1e6}),0.5);
 assert.equal(requestCost('claude-opus-5-6',{}),0);
});
test('a release without a price of its own counts at its family\'s newest, and a new family at the highest',()=>{
 assert.deepEqual(priceOf('claude-opus-6'),{price:[4,20,0.2],known:false});assert.deepEqual(priceOf('claude-new-1'),{price:[10,50,0.25],known:false});
 assert.equal(priceOf('claude-sonnet-5-6').known,true);
});
test('a credit cycle runs from one renewal to the next, before or after the date given',()=>{
 const renews=new Date(2027,0,3,22,17),days=now=>{const {start,end}=creditCycle(renews,now);return [start.getTime(),end.getTime()];};
 assert.deepEqual(days(new Date(2026,11,30)),[at(2026,11,3,22,17),at(2027,0,3,22,17)]);
 assert.deepEqual(days(new Date(2027,0,3,22,16)),[at(2026,11,3,22,17),at(2027,0,3,22,17)]);
 assert.deepEqual(days(new Date(2027,0,3,22,17)),[at(2027,0,3,22,17),at(2027,1,3,22,17)]);
 assert.deepEqual(days(new Date(2028,5,1)),[at(2028,4,3,22,17),at(2028,5,3,22,17)]);
 // A renewal on the 31st falls on the last day of a shorter month, and goes back to the 31st.
 const last=new Date(2027,0,31,9);
 assert.deepEqual([creditCycle(last,new Date(2027,1,28,10)).start.getTime(),creditCycle(last,new Date(2027,1,28,10)).end.getTime()],[at(2027,1,28,9),at(2027,2,31,9)]);
});
test('the sum outlives a restart and a changed date, and starts again with the credit',t=>{
 const file=place(t),settings={limitApiKeyMonthlyUsd:80,limitApiKeyRenews:'2027-01-03T22:17'};let now=at(2027,0,10);
 const open=(more={})=>keyBudget({...settings,...more},file,()=>{},()=>now);
 const one=open();assert.equal(one.used(),false);one.add('claude-opus-5-6',{output:3e6});near(one.spent(),60);
 const two=open();near(two.spent(),60);two.add('claude-opus-5-6',{output:1e6});assert.equal(two.used(),true);
 near(open({limitApiKeyRenews:'2027-01-05T10:00'}).spent(),80);assert.equal(open({limitApiKeyMonthlyUsd:100}).used(),false);
 now=at(2027,1,3,22,16);assert.equal(two.used(),true);now=at(2027,1,3,22,17);assert.equal(two.used(),false);assert.equal(two.spent(),0);
 two.add('claude-opus-5-6',{output:1e5});near(open().spent(),2);assert.deepEqual(fs.readdirSync(path.dirname(file)),['key-spend.json']);
});
test('without an amount there is no budget, and an amount or a date that cannot be read allows nothing',t=>{
 const file=place(t);assert.equal(keyBudget({},file),null);assert.equal(keyBudget({limitApiKeyRenews:'2027-01-03'},file),null);
 for(const settings of [{limitApiKeyMonthlyUsd:'80'},{limitApiKeyMonthlyUsd:-1},{limitApiKeyMonthlyUsd:null},{limitApiKeyMonthlyUsd:80,limitApiKeyRenews:'the 3rd'},{limitApiKeyMonthlyUsd:80,limitApiKeyRenews:3}]) {
  const logs=[],b=keyBudget(settings,file,event=>logs.push(event));assert.equal(b.used(),true,JSON.stringify(settings));assert.deepEqual(logs,['limit_key_budget_unreadable']);b.add('claude-opus-5-6',{output:1});assert.equal(b.spent(),0);
 }
 assert.equal(keyBudget({limitApiKeyMonthlyUsd:0},file).used(),true);
 fs.writeFileSync(file,'{"usd":');const logs=[];assert.equal(keyBudget({limitApiKeyMonthlyUsd:80},file,event=>logs.push(event)).spent(),0);assert.deepEqual(logs,['limit_key_spend_unreadable']);
});
test('the note names the plan\'s reset, the amount and when the credit renews',()=>{
 const until=Date.UTC(2027,0,20,1,30),budget=limit=>({limit,cycle:()=>({end:new Date(Date.UTC(2027,1,4,5,17))})});
 assert.equal(keyBudgetNote({display_name:'Claude Opus 5.6'},until,budget(80),'x',{timeZone:'UTC'}),"Claude Opus 5.6 is at your plan's limit until Wednesday at 1:30 AM UTC, and the bridge has spent the $80 it may use on the API key until February 4. Send a message once your plan is back to continue.\n\nx");
 assert.match(keyBudgetNote({display_name:'A'},until,budget(7.5),'x',{timeZone:'UTC'}),/spent the \$7\.50 it may/);
 assert.match(keyBudgetNote({display_name:'A'},until,budget(0),'x',{timeZone:'UTC'}),/, and the bridge may spend nothing on the API key\. Send/);
});
