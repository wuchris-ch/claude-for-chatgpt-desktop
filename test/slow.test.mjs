import test from 'node:test';
import assert from 'node:assert/strict';
import {SlowCommands,SLOW_FIRST,SLOW_AGAIN} from '../src/slow.mjs';

const MODEL='claude-opus-5-6';
const call=(sentAt,args={input:'await tools.exec_command({cmd:"npm test"})'},name='exec')=>({id:'c'+sentAt,tool:{originalName:name},args,sentAt});
const said=text=>'<developer_message>'+text+' The desktop sent this reminder on its own. The user did not write a message, so do not reply to it or mention it.</developer_message>';
test('a slow command brings the full reminder once a turn, then one line at most once a minute',()=>{
 const slow=new SlowCommands();
 assert.equal(slow.note([call(1000)],MODEL,16000),null);
 assert.equal(slow.note([call(1000)],MODEL,16001),said(SLOW_FIRST));
 assert.equal(slow.note([call(30000)],MODEL,76000),null);
 assert.equal(slow.note([call(50000)],MODEL,76001),said(SLOW_AGAIN));
 slow.reset();assert.equal(slow.note([call(80000)],MODEL,99000),said(SLOW_FIRST));
});
test('other models, other tools and commands that wait on purpose get no reminder',()=>{
 const slow=new SlowCommands(),at=100000;
 for(const model of ['claude-opus-5-5','claude-sonnet-5-6','gemini-4-neon',undefined])assert.equal(slow.note([call(1)],model,at),null);
 for(const name of ['wait','clock.sleep','collaboration.wait_agent','request_user_input'])assert.equal(slow.note([call(1,{},name)],MODEL,at),null);
 for(const input of ['await tools.exec_command({cmd:"sleep 30; tail log"})','gh run watch 12','gh pr checks 3 --watch','await tools.image_gen__imagegen({})'])assert.equal(slow.note([call(1,{input})],MODEL,at),null,input);
 // Claude runs a long command and polls it in the same script.
 assert.equal(new SlowCommands().note([call(1,{input:'let r=await tools.exec_command({cmd:"npm test"});while(r.session_id)r=await tools.write_stdin({session_id:r.session_id});'})],MODEL,at),said(SLOW_FIRST));
 assert.equal(slow.note([{...call(1),sentAt:undefined}],MODEL,at),null);assert.equal(slow.note([call(99999),{...call(1),args:undefined}],MODEL,at),said(SLOW_FIRST));
});
