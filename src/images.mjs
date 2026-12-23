import {once} from 'node:events';
import {zstdDecompressSync,gunzipSync,inflateSync} from 'node:zlib';

export const IMAGES_URL='https://chatgpt.com/backend-api/codex/images';
export const IMAGE_ROUTES=new Map([['/v1/images/generations','generations'],['/v1/images/edits','edits']]);
const LIMIT=128*1024*1024;
const error=(status,message)=>({status,data:{error:{message}}});
// What the engine adds to an image request, besides the login.
const FORWARDED=['x-codex-image-turn-id','x-codex-turn-metadata','user-agent'];

// The desktop's image tool, image_gen, runs in the engine, which posts the
// request to the model provider's images routes: /images/generations and
// /images/edits (codex-rs/codex-api/src/endpoint/images.rs). In the separate
// window the bridge is the provider. Picker mode does not come here: the
// gateway relays these requests to OpenAI like any other of the app's.
//
// This forwards the request to the ChatGPT backend that the app's own provider
// uses, as search.mjs does for web search. It never reads credentials from
// disk. Only the window's own request credentials are forwarded, and only to
// the two fixed endpoints. Claude never receives them. The image counts
// against the ChatGPT account's image limit.
// keyed: the request came through the app's own provider, authenticated by
// the key in its path, so it carries no bridge header.
export function createImageHandler({token,log,upstream=IMAGES_URL,timeoutMs=600000}) {
  return async(req,res,route,{keyed=false}={})=>{
    const started=Date.now();let status=502,bytes=0,model=null,inputs=0;
    const send=result=>{
      status=result.status;
      if(!res.destroyed&&!res.headersSent){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(result.data));}
    };
    const abort=new AbortController();
    const disconnect=()=>{if(!res.writableEnded)abort.abort();};res.on('close',disconnect);
    try {
      const authorization=req.headers.authorization;
      if(!(keyed||req.headers['x-claude-bridge-key'])||typeof authorization!=='string'||!/^Bearer \S+$/.test(authorization)||authorization===`Bearer ${token}`) {
        return send(error(401,'Image generation needs the ChatGPT sign-in of the Claude window. Sign into the Claude window, then retry.'));
      }
      let body;
      try {
        const chunks=[];let size=0;
        for await(const chunk of req){size+=chunk.length;if(size>LIMIT)return send(error(413,'Image request exceeds 128 MiB.'));chunks.push(chunk);}
        let raw=Buffer.concat(chunks);
        const encoding=req.headers['content-encoding'];
        if(encoding==='zstd')raw=zstdDecompressSync(raw,{maxOutputLength:LIMIT});
        else if(encoding==='gzip')raw=gunzipSync(raw,{maxOutputLength:LIMIT});
        else if(encoding==='deflate')raw=inflateSync(raw,{maxOutputLength:LIMIT});
        else if(encoding&&encoding!=='identity')return send(error(415,'Unsupported image request encoding.'));
        body=JSON.parse(raw.toString());
      } catch {return send(error(400,'Invalid image request JSON or compressed payload.'));}
      if(!body||typeof body!=='object'||Array.isArray(body)||typeof body.prompt!=='string')return send(error(400,'Image request requires a prompt.'));
      if(route==='edits'&&!Array.isArray(body.images))return send(error(400,'Image edit request requires images.'));
      model=typeof body.model==='string'?body.model.slice(0,64):null;inputs=Array.isArray(body.images)?body.images.length:0;
      const headers={'Authorization':authorization,'Content-Type':'application/json','Accept':'application/json',
        'originator':typeof req.headers.originator==='string'?req.headers.originator:'codex_cli_rs'};
      if(typeof req.headers['chatgpt-account-id']==='string')headers['ChatGPT-Account-Id']=req.headers['chatgpt-account-id'];
      for(const name of FORWARDED)if(typeof req.headers[name]==='string')headers[name]=req.headers[name];
      const response=await fetch(`${upstream}/${route}`,{method:'POST',headers,body:JSON.stringify(body),redirect:'manual',signal:AbortSignal.any([abort.signal,AbortSignal.timeout(timeoutMs)])});
      if(response.status===401){await response.body?.cancel();return send(error(401,'ChatGPT image login expired. Sign into the Claude window, then retry.'));}
      if(response.status>=300&&response.status<400||[404,405,410].includes(response.status)) {
        await response.body?.cancel();return send(error(502,`OpenAI image endpoint is incompatible (HTTP ${response.status}). The endpoint may have changed; update the bridge.`));
      }
      if(!response.ok) {
        // OpenAI's own reason reaches the model: a refused prompt, or the account's image limit.
        let message=`OpenAI image request failed (HTTP ${response.status}).`;
        try {
          const data=JSON.parse((await response.text()).slice(0,65536));
          const said=data?.error?.message??data?.detail;
          if(typeof said==='string'&&said.trim())message=said.trim().slice(0,2000);
        } catch {}
        return send(error(response.status,message));
      }
      if(!response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
        await response.body?.cancel();return send(error(502,'OpenAI image endpoint returned a non-JSON response. The endpoint may have changed; update the bridge.'));
      }
      // The images are large base64 text, so the response is passed on as it arrives.
      const out={'Content-Type':'application/json','Cache-Control':'no-store'};
      const id=response.headers.get('x-codex-imagegen-request-id');if(id)out['x-codex-imagegen-request-id']=id;
      status=response.status;res.writeHead(status,out);
      for await(const chunk of response.body){bytes+=chunk.length;if(!res.write(chunk))await once(res,'drain');}
      res.end();
    } catch {
      // Fetch/parse exceptions can contain URLs, response bodies or credentials.
      // Never include them in the client error or the service log.
      if(res.headersSent){status=502;res.destroy();}
      else send(error(502,'OpenAI image request could not complete. Check the network connection and retry.'));
    } finally {
      res.removeListener('close',disconnect);
      log('image_request',{route,status,ms:Date.now()-started,bytes,model,inputs});
    }
  };
}
