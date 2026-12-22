import { furnitureOptions, roomOptionIds, selectRoomOption, resolveFurniture } from '../lib/furniture.mjs';

// Run the same pure helpers in both isolated runtimes. Keep these dependencies
// inside the driver so project import aliases cannot redirect them.
export function builderEvaluatorSource() {
  return `(() => {
    ${furnitureOptions}
    ${roomOptionIds}
    ${selectRoomOption}
    ${resolveFurniture}
    return ${evaluateBuilders};
  })()`;
}

export async function evaluateBuilders(THREE, jobs, state, load, progress=()=>{}) {
  const documents=[];
  for (const [index,job] of jobs.entries()) {
    progress(index,0);
    try {
      const module=await load(job,index);
      const builder=module[job.method];
      if(typeof builder!=='function') throw Error(job.path+' must export '+job.method);
      let option=job.option??'', furniture=job.furniture??[];
      if(job.method==='buildRoom') {
        const supported=roomOptionIds(furniture,module);
        // Older source projects can provide a custom manifest option without
        // declaring any option IDs in the module or schedule.
        if(supported.size) option=selectRoomOption(supported,module,job.option);
        furniture=resolveFurniture(furniture,option);
      }
      const object=await builder({THREE,state,roomId:job.roomId,option,furniture,withLevelShell:true,
        ...(job.retained?{document:job.retained.document,partId:job.retained.id}:{})});
      if(job.retained && object?.object && !object.isObject3D) documents.push(object);
      else {
        if(!object?.isObject3D) throw Error('Expected a Three.js object from '+job.path);
        const baked=new WeakMap();
        object.traverse(node=>{
          if(!node.geometry?.parameters) return;
          if(!baked.has(node.geometry)) baked.set(node.geometry,new THREE.BufferGeometry().copy(node.geometry));
          node.geometry=baked.get(node.geometry);
        });
        object.updateMatrixWorld(true);
        documents.push(object.toJSON());
      }
    } catch(error) {
      progress(index,2);
      throw error;
    }
    progress(index,1);
  }
  return documents;
}

// The host associates progress with its own job list. The guest supplies only
// a job index and a phase code, never the identifiers or measurements to log.
export function profileBuilders({jobs,runtime,onProfile}) {
  const inputBytes=[];
  let next=0, active;
  const emit=event=>onProfile?.({runtime,...event});
  function finish(status) {
    if(!active) return;
    const {start,event}=active;
    active=null;
    emit({...event,status,elapsedMs:Math.round(performance.now()-start)});
  }
  return {
    inputBytes,
    stage(stage,metrics) {
      const start=performance.now(), event={type:'runtime',stage};
      emit({...event,status:'started',...metrics});
      return (details,status='completed')=>emit({...event,status,elapsedMs:Math.round(performance.now()-start),...details});
    },
    progress(index,phase,interrupted=false) {
      if(phase===0 && index===next && index<jobs.length && !active) {
        const {path,roomId,assetId,retained}=jobs[index];
        const event={type:'builder',index,path,...(roomId?{roomId}:{}),...(assetId?{assetId}:{}),
          ...(retained?.id?{partId:retained.id}:{}),...(retained?.scopeRoomId?{scopeRoomId:retained.scopeRoomId}:{}),inputBytes:inputBytes[index]};
        active={start:performance.now(),event};
        next++;
        emit({...event,status:'started'});
      } else if(index===active?.event.index && (phase===1 || phase===2)) {
        finish(interrupted?'interrupted':phase===1?'completed':'failed');
      }
    },
    finish
  };
}

export function builderTimeLimit(deadlineAt,budgetMs,assemblyReserveMs) {
  return Math.max(0,Math.min(budgetMs,(deadlineAt??Infinity)-Date.now()-assemblyReserveMs));
}

export function builderTimeout(runtime,timeoutMs) {
  const name=runtime==='quickjs'?'QuickJS':'Browser';
  return Object.assign(Error(name+' source builder timed out.'),{
    kind:'source_preview_timeout',details:{runtime,timeoutScope:runtime,timeoutMs}
  });
}
