import {canEditProject} from '../shared/project-members.mjs';

const headers={'Cache-Control':'private, no-store','Vary':'Cookie, Origin'};
const answer=(status,error)=>Response.json({error},{status,headers});
const maxBytes=8*1024*1024;
const invalid=(status,message)=>Object.assign(new Error(message),{status});

async function layoutBody(request) {
  const length=request.headers.get('Content-Length');
  if(length!==null && !/^\d+$/.test(length))throw invalid(400,'Invalid content length.');
  if(Number(length)>maxBytes)throw invalid(413,'Import is too large.');
  const chunks=[];
  let size=0;
  for await (const chunk of request.body??[]){
    size+=chunk.byteLength;
    if(size>maxBytes)throw invalid(413,'Import is too large.');
    chunks.push(chunk);
  }
  let input;
  try{input=JSON.parse(await new Blob(chunks).text());}
  catch{throw invalid(400,'Expected a JSON layout.');}
  if(!input||typeof input!=='object'||Array.isArray(input))throw invalid(400,'Expected a JSON layout object.');
  return input;
}

export async function routeLayoutRequest(request,coordinator,resolveMember,api='/api/',sessionDigest) {
  const url=new URL(request.url),action=url.pathname.slice((api+'review-layout/').length);
  if(!['catalog','review','save'].includes(action))return answer(404,'Unknown layout action.');
  if(request.method!==(action==='catalog'?'GET':'POST') || request.headers.has('Upgrade'))return answer(405,'Unsupported method.');
  if(action!=='catalog'){
    if(request.headers.get('Origin')!==url.origin)return answer(403,'Open the design on its own site.');
    const type=(request.headers.get('Content-Type')??'').split(';',1)[0].trim().toLowerCase();
    if(type!=='application/json')return answer(415,'Expected a JSON layout.');
  }
  try{
    const member=await resolveMember();
    if(!member)return answer(401,'Sign in with a project editor account.');
    // Coordinators deploy separately, and older ones rely on this check.
    if(!canEditProject(member.role))return answer(403,'Only an owner, admin or contributor can edit this layout.');
    const input=action==='catalog'?{revisionId:url.searchParams.get('revision')}:await layoutBody(request);
    const response=await coordinator.productionLayout(member.subject,action,input,sessionDigest);
    return Response.json(response.value,{status:response.status,headers});
  }catch(error){return answer(error.status??503,error.status?error.message:'The layout service is unavailable. Your draft is still in this browser.');}
}
