import {supportsCollaborationProtocol} from '../shared/collaboration-protocol.mjs';

const message=(text,status)=>new Response(text,{status,headers:{'Cache-Control':'no-store'}});
async function readInvite(request) {
  const chunks=[];
  let size=0;
  for await(const chunk of request.body || []) {
    size+=chunk.byteLength;
    if(size>65536) return message('Request too large',413);
    chunks.push(chunk);
  }
  try {
    const input=JSON.parse(await new Blob(chunks).text());
    if(!input || typeof input!=='object' || Array.isArray(input) || input.design ||
       !supportsCollaborationProtocol(input.protocolVersion) || typeof input.revision!=='string' || !input.revision || input.revision.length>256 ||
       input.view!=null && (typeof input.view!=='object' || Array.isArray(input.view) || input.view.revision!==input.revision || JSON.stringify(input.view).length>16000))
      return message('Unsupported review',400);
    return input;
  } catch {return message('Expected JSON',400);}
}

export async function routeReviewRoom(request,rooms,project,member) {
  const url=new URL(request.url);
  if(request.headers.get('Origin')!==url.origin) return message('Open this review on its own site.',403);
  if(url.pathname==='/api/rooms/ws' && request.method==='GET' && request.headers.get('Upgrade')?.toLowerCase()==='websocket') {
    let id;
    try {id=rooms.idFromString(url.searchParams.get('room') || '');}
    catch {return message('Invalid room',400);}
    // The bound room verifies the original invite, member session, and lease.
    return rooms.get(id).fetch(request);
  }
  if(url.pathname!=='/api/rooms' || request.method!=='POST')return message('Unsupported method',405);
  const input=await readInvite(request);
  if(input instanceof Response)return input;
  const branch=input.branch??'main';
  if(typeof branch!=='string' || !branch.trim() || branch.length>256)return message('Invalid branch',400);
  const selector={branch,revision:input.revision};
  const visible=await project.browserSelection(selector,true);
  let access='invite';
  if(visible?.revisionId!==input.revision || !visible.outputId) {
    const authorised=await member() && await project.browserSelection(selector,false);
    if(authorised?.revisionId!==input.revision || !authorised.outputId)return message('Published revision unavailable',404);
    access='members';
  }
  return rooms.get(rooms.newUniqueId()).fetch('https://room/create',{method:'POST',body:JSON.stringify({revision:input.revision,view:input.view,access})});
}
