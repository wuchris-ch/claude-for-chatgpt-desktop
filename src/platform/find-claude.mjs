import path from 'node:path';
import {host} from './index.mjs';

export function findClaude(env=process.env,fallbacks=host.CLAUDE_FALLBACK_DIRS) {
  if(env.CLAUDE_BIN)return env.CLAUDE_BIN;
  const dirs=[...(env.PATH??'').split(path.delimiter),...fallbacks];
  for(const dir of dirs.filter(Boolean)) {
    const file=host.claudeIn(dir);
    if(file)return file;
  }
  throw new Error('Claude Code was not found. Install it from https://code.claude.com/docs/en/setup or set CLAUDE_BIN to its path.');
}
