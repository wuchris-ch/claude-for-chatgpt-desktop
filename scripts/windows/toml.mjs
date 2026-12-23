// The parts of a TOML file the picker needs, as in scripts/bridge_config.py.
// Lines inside multi-line strings and arrays are never taken for settings.
function statementEnd(text,i) {
  let depth=0;const n=text.length;
  while(i<n) {
    const c=text[i];
    if(c==='\n'&&!depth)return i+1;
    if(c==='#'){const j=text.indexOf('\n',i);if(j<0)return n;i=j;continue;}
    if(text.startsWith('"""',i)||text.startsWith("'''",i)) {
      const quote=text.slice(i,i+3);i+=3;
      while(i<n&&!text.startsWith(quote,i))i+=quote==='"""'&&text[i]==='\\'?2:1;
      if(i>=n)return n;
      // A multi-line string can end with up to two more quotes.
      i+=3;while(i<n&&text[i]===quote[0])i++;
      continue;
    }
    if(c==='"'||c==="'") {
      i++;while(i<n&&text[i]!==c&&text[i]!=='\n')i+=c==='"'&&text[i]==='\\'?2:1;
      if(i<n&&text[i]===c)i++;
      continue;
    }
    if(c==='['||c==='{')depth++;
    else if(c===']'||c==='}')depth=Math.max(0,depth-1);
    i++;
  }
  return n;
}
function keyOf(body) {
  let key='',quote=null;
  for(const c of body) {
    if(quote){if(c===quote)quote=null;else key+=c;}
    else if(c==='"'||c==="'")quote=c;
    else if(c==='=')break;
    else key+=c;
  }
  return key.trim().replace(/[ \t]*\.[ \t]*/g,'.');
}
// Each top-level line as {kind,name,start,end}; kind is table, array, key or
// comment, and end is just past its newline.
export function statements(text) {
  const out=[];let i=text.startsWith('\ufeff')?1:0;const n=text.length;
  while(i<n) {
    const start=i;
    while(i<n&&' \t\r'.includes(text[i]))i++;
    if(i>=n)break;
    if(text[i]==='\n'){i++;continue;}
    let end;
    if(text[i]==='#') {
      const j=text.indexOf('\n',i);end=j<0?n:j+1;
      out.push({kind:'comment',name:text.slice(i,end).replace(/[\r\n]+$/,''),start,end});
    } else {
      end=statementEnd(text,i);const body=text.slice(i,end);
      if(body.startsWith('[')) {
        const close=/^\[\[?([\s\S]*?)\]\]?[ \t]*(#.*)?\r?\n?$/.exec(body);
        out.push({kind:body.startsWith('[[')?'array':'table',name:(close?close[1]:body).trim(),start,end});
      } else out.push({kind:'key',name:keyOf(body),start,end});
    }
    i=end;
  }
  return out;
}
// Where the first table starts, or the end of the file.
export const rootEnd=text=>statements(text).find(s=>s.kind==='table'||s.kind==='array')?.start??text.length;
// The key = value lines before the first table.
export function rootKeys(text) {const end=rootEnd(text);return statements(text.slice(0,end)).filter(s=>s.kind==='key');}
// The value of a key = "string" line, or null for any other value.
export function stringValue(text,s) {
  const m=/^[^=]*=[ \t]*(?:"((?:[^"\\\n]|\\.)*)"|'([^'\n]*)')[ \t]*(?:#[^\n]*)?\r?\n?$/.exec(text.slice(s.start,s.end));
  if(!m)return null;
  if(m[2]!==undefined)return m[2];
  try{return JSON.parse(`"${m[1]}"`);}catch{return null;}
}
