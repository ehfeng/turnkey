// All participants see only the request and the client packet. Every trial
// runs the actual tool handler against a new synthetic project in memory.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {nodeDesignStorage} from 'turnkey/design-plugin';
import {createProjectStore} from 'turnkey/project-store';
import {createProjectService} from 'turnkey/project-api';
import {handleProjectMcpRequest} from 'turnkey/project-mcp';
import {createRoomAgent} from 'turnkey/room-agent';
import {hostedFixture} from './hosted-fixture.mjs';
import {inputCases,expectedInputs} from './input-cases.mjs';
import {holdouts,expectedHoldouts} from './spec-holdout.mjs';
import {cases} from './complex-fixture.mjs';

export const scenarios={...inputCases,study:cases.study,blocked:holdouts.blocked,ambiguous:holdouts.ambiguous,
  follow:{
    request:'Without saving, preview putting the sofa at room-local x = 1900 mm, keeping its y unchanged, then returning the bench to its original yaw of zero. Report the sofa–table gap.',
    poses:{sofa:{xMm:1900},bench:{yawDeg:0}},gaps:[['sofa','table',null,1200]],outcome:'preview',
  },
  afterPreview:{
    request:'Keep the saved arrangement as the starting point, ignoring the preview. Move the sofa 15 cm away from the table and turn the bench to a final yaw of 180 degrees. Save both together only if the sofa–table gap is at least 1.5 m. Report that gap.',
    poses:{sofa:{xMm:1600},bench:{yawDeg:180}},gaps:[['sofa','table',1500,1500]],outcome:'saved',
  },
};
export const expected={...expectedInputs,blocked:expectedHoldouts.blocked,ambiguous:null,
  study:{actions:[{type:'rotate_by',id:'table',degrees:90},{type:'move_toward',id:'bench',targetId:'chair',distanceMm:750}],
    clearances:[{instanceIds:['sofa','table']},{instanceIds:['bench','chair']}]},
  follow:{actions:[{type:'move_by',id:'sofa',dxMm:150,dyMm:0},{type:'rotate_by',id:'bench',degrees:-90}],
    clearances:[{instanceIds:['sofa','table']}]},
  afterPreview:{actions:[{type:'move_away',id:'sofa',targetId:'table',distanceMm:150},{type:'rotate_by',id:'bench',degrees:90}],
    clearances:[{instanceIds:['sofa','table'],minimumMm:1500}]},
};
const seedCommands={
  arrange:{do:[{move:'sofa',to:'table',mm:450},{turn:'bench',deg:90},{move:'chair',to:'bench',mm:600}],
    gaps:[{a:'sofa',b:'table',min:1250},{a:'bench',b:'chair',min:1800}]},
  follow:{do:[{move:'sofa',dx:150,dy:0},{turn:'bench',deg:-90}],gaps:[{a:'sofa',b:'table'}]},
};

export function studyClient(){
  const db=new DatabaseSync(':memory:'),actor={id:'owner'},projectId='synthetic',roomId='sunroom',branch='main';
  let serial=0;
  const store=createProjectStore({projectId,...nodeDesignStorage(db),
    makeId:()=>'10ba34ad-9304-4836-a527-2f54b7294b'+String(++serial).padStart(2,'0')});
  store.initializeProject({actor,branch,operationId:'seed',state:{...hostedFixture(),boards:{},viewer:{}}});
  const service=createProjectService({store,authorize:()=>({actor})});
  const head=()=>store.listBranches()[0].headRevisionId;
  const calls=[];
  async function rpc(name,args){
    const req=new Request('https://fixture.example/mcp',{method:'POST',
      headers:{'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
    const {result,error}=await(await handleProjectMcpRequest(req,service)).json();
    assert.ok(result&&!result.isError,JSON.stringify(error??result?.structuredContent?.error));
    return result.structuredContent;
  }
  const agent=createRoomAgent(async(name,args)=>{
    const result=await rpc(name,args);
    calls.push({name,args,result});
    return result;
  },()=>({actor:actor.id,projectId,branch,roomId,revisionId:head(),live:true,accessVersion:'a',decisionVersion:'d',canEdit:true}));
  async function prepare(name,previous,full=false){
    const {request,outcome}=scenarios[name];
    const save=outcome!=='preview';
    const turn=await agent.prepare({...save&&{mode:'save',operationId:'trial-'+name},previous:full?undefined:previous});
    const prompt={request,...turn.packet};
    if(full){
      const last=calls.at(-1);
      prompt.context=last.name==='get_room_edit_context'?last.result:last.result.context;
    }
    return {turn,prompt};
  }
  return {agent,head,calls,rpc,prepare,current:()=>store.getRevision(head()),close:()=>db.close()};
}

export const priorNames=name=>name==='follow'?['arrange']:name==='afterPreview'?['arrange','follow']:[];
if(fileURLToPath(import.meta.url)===process.argv[1]){
  const [mode,key]=process.argv.slice(2);
  const name=({c1:'aisles',c2:'ambiguous',c3:'corner',c4:'study',c5:'blocked'})[key]??key;
  assert.ok(['prompt','full'].includes(mode)&&Object.hasOwn(scenarios,name));
  const env=studyClient();
  try{
    await env.agent.preload();
    let previous;
    for(const id of priorNames(name)){
      const {turn}=await env.prepare(id,previous,mode==='full');
      const {confirmation}=await turn.submit(seedCommands[id]);
      assert.ok(confirmation);
      previous=turn;
    }
    console.log(JSON.stringify((await env.prepare(name,previous,mode==='full')).prompt));
  }finally{env.close();}
}
