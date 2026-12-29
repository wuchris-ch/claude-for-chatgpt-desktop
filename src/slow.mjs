// Claude Opus 5.6 can spend a long time on tests, builds and scripts. The
// Anthropic prompting guide for that model gives a reminder to send after a
// command that took over 15 seconds, at most once a minute, which cut time by
// about 15% in its tests. In a week of December 2026, calls over a minute were
// 11% of the calls of one desktop and 76% of the time spent on them.
// The first reminder of a turn is the guide's text. Later ones are one line, so
// a long turn does not fill up with copies. A reminder goes to Claude as a host
// message next to the result, which leaves everything before it cached. At the
// end of the command's own output, 2 of 4 chats took it for injected text, told
// the user so and ignored it.
const SLOW_MS=15000,EVERY_MS=60000;
// The full id that Claude Code reports, since a model can be started by an alias such as opus.
const MODELS=/opus-5-6/;
const COMMANDS=new Set(['exec','exec_command','shell','shell_command']);
// These wait for something else on purpose, and no better script would end them
// sooner. A script that polls its own command with write_stdin does not belong here.
const WAITS=/clock_+sleep|\bsleep\s+\d|--watch\b|\brun watch\b|wait_agent|imagegen|request_user_input/;
export const SLOW_FIRST='One of your commands was slow. From now on, make slow commands finish sooner. Still run every test and check you normally would, just as often, including the slow ones. Split slow commands, such as test suites, into parts that don\'t depend on each other and run them at the same time in one tool call. When you write a script to check or measure something, make it finish in about a minute, unless you need a longer run to get a reliable answer. Don\'t save time in a way that could overload the computer, damage the user\'s project, or make the results less reliable. Before deleting something you didn\'t create, look at what it contains, and ask first if it holds anything the user didn\'t mention. Still ask for authorization when you normally would, and keep working if the user asked you to.';
export const SLOW_AGAIN='That command was slow too. Make slow commands finish sooner where you can, as described earlier in this turn.';
const NOBODY=' The desktop sent this reminder on its own. The user did not write a message, so do not reply to it or mention it.';
export class SlowCommands {
  reset() {this.at=null;}
  // The message to send with the results of these calls, or null.
  note(calls,model,now=Date.now()) {
    if(!MODELS.test(model??'')||(this.at!=null&&now-this.at<EVERY_MS))return null;
    if(!calls.some(c=>COMMANDS.has(c.tool?.originalName)&&c.sentAt&&now-c.sentAt>SLOW_MS&&!WAITS.test(JSON.stringify(c.args??''))))return null;
    const text=this.at==null?SLOW_FIRST:SLOW_AGAIN;this.at=now;
    return '<developer_message>'+text+NOBODY+'</developer_message>';
  }
}
