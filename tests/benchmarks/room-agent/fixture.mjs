import {DatabaseSync} from 'node:sqlite';
import {nodeDesignStorage} from '../../../server/design-plugin.mjs';
import {createProjectService} from '../../../server/project-api.mjs';
import {handleProjectMcpRequest} from '../../../server/project-mcp.mjs';
import {createProjectStore} from '../../../server/project-store.mjs';
import {setupArguments} from '../../fixtures/native-home.mjs';

const projectId='hazel',roomId='breezeway',actor={id:'owner'};
const variants={
  oak:['elm',1000,3000,1200],
  ash:['pine',3000,1000,1600],
  birch:['cedar',1200,3200,1400],
};

function initialState(variant) {
  if (!Object.hasOwn(variants,variant)) throw Error('Unknown room variant: '+variant);
  const [other,x1,x2,yMm]=variants[variant];
  const {state}=setupArguments('unused',{roomId,levelId:'stone'});
  state.model.placementValidationVersion=1;
  const bench=(name,xMm)=>({id:name+'-bench',roomId,assetRevision:'bench',xMm,yMm,zMm:0,yawDeg:0});
  state.design.instances=[bench(variant,x1),bench(other,x2)];
  state.catalog={assets:[{id:'bench',widthMm:600,depthMm:400,heightMm:500,
    placementEnvelope:{support:'floor',minMm:[-300,-200,0],maxMm:[300,200,500]}}]};
  state.records={measurements:['width','depth'].map((dimension,i)=>({
    id:'bench-'+dimension,roomId,classification:'measured',normalizedMm:[600,400][i],
  }))};
  return {...state,boards:{},viewer:{}};
}

// Only the initial seed depends on the variant. Reopen the same database for each tool call.
export function openFixture(dbPath,variant='oak',setup) {
  const db=new DatabaseSync(dbPath);
  try {
    const store=createProjectStore({projectId,...nodeDesignStorage(db)});
    const head=()=>store.listBranches().find(row=>row.name==='main')?.headRevisionId;
    if (!head()) {
      const state=initialState(variant);
      setup?.(state);
      store.initializeProject({actor,operationId:'seed',branch:'main',state});
    }
    const service=createProjectService({store,authorize:()=>({actor})});
    async function call(name,args={}) {
      const request=new Request('https://fixture.example/mcp',{method:'POST',
        headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{...args,projectId}}})});
      const {result,error}=await (await handleProjectMcpRequest(request,service)).json();
      if (error || result?.isError) throw Error(name+': '+JSON.stringify(error??result.structuredContent.error));
      return result.structuredContent;
    }
    const revision=()=>store.getRevision(head());
    return {call,db,head,revision,state:()=>revision().state,projectId,roomId};
  } catch (error) {
    db.close();
    throw error;
  }
}
