// Finding and starting Claude Code on Windows as npm installs it.
import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {claudeIn, spawnClaude} from '../src/platform/windows.mjs';

const test=process.platform==='win32'?nodeTest:nodeTest.skip;
test('an npm claude.cmd is started without cmd.exe, with its arguments unchanged',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'claude npm José '));t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:20,retryDelay:100}));
  const target=path.join(dir,'node_modules','pkg','cli.js');fs.mkdirSync(path.dirname(target),{recursive:true});
  fs.writeFileSync(target,'console.log(JSON.stringify(process.argv.slice(2)))');
  // The file npm writes.
  fs.writeFileSync(path.join(dir,'claude.cmd'),'@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\pkg\\cli.js" %*\r\n');
  assert.equal(claudeIn(dir),target);
  const args=['a b','"quoted"','50% & more','x\\'];
  const child=spawnClaude(path.join(dir,'claude.cmd'),args,{stdio:['ignore','pipe','inherit']});let out='';child.stdout.on('data',d=>out+=d);await once(child,'close');
  assert.deepEqual(JSON.parse(out),args);
});
