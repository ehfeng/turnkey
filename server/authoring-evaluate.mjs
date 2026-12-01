// This function also executes verbatim inside the isolated runtimes. Keep all
// dependencies explicit and return inert Three.js documents across the boundary.
export async function evaluateBuilders(THREE, jobs, state, load) {
  const documents=[];
  for (const [index,job] of jobs.entries()) {
    const module=await load(job,index);
    const builder=module[job.method];
    if(typeof builder!=='function') throw Error(job.path+' must export '+job.method);
    const object=await builder({THREE,state,roomId:job.roomId,option:job.option??'',furniture:job.furniture??[],withLevelShell:true,
      ...(job.retained?{document:job.retained.document,partId:job.retained.id}:{})});
    if(job.retained && object?.object && !object.isObject3D) {documents.push(object);continue;}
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
  return documents;
}
