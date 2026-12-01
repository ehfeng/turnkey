export function poseOnSurface(state,{point,kind,id},roomId,assetId,angle=0) {
  if (!Array.isArray(point)||point.length!==3||!point.every(Number.isFinite)) throw Error('Pick a visible surface.');
  const model=state.model,room=model.rooms.find(row=>row.id===roomId);
  if(!room) throw Error('Choose a destination room.');
  const envelope=state.catalog?.assets.find(row=>row.id===assetId)?.placementEnvelope;
  const mesh=kind==='mesh' && model.meshes?.find(row=>row.id===id);
  const entity=mesh?.replaces;
  let [x,y]=[point[0]*1000,-point[2]*1000];
  let yawDeg=angle,zMm=-(envelope?.minMm[2]??0),wallMount;
  if(envelope?.support==='wall') {
    const wallId=kind==='wall'?id:entity?.group==='walls'?entity.id:null;
    const wall=model.walls.find(row=>row.id===wallId && row.roomIds.includes(roomId));
    if(!wall) throw Error('Pick a wall face in the destination room.');
    const dx=wall.endMm[0]-wall.startMm[0],dy=wall.endMm[1]-wall.startMm[1],length=Math.hypot(dx,dy);
    const ux=dx/length,uy=dy/length,along=(x-wall.startMm[0])*ux+(y-wall.startMm[1])*uy;
    const signed=(x-wall.startMm[0])*(-uy)+(y-wall.startMm[1])*ux;
    if(Math.abs(Math.abs(signed)-wall.thicknessMm/2)>2) throw Error('Pick the mounting face of the wall.');
    const sign=Math.sign(signed),nx=-uy*sign,ny=ux*sign,offset=wall.thicknessMm/2-envelope.minMm[1];
    x=wall.startMm[0]+ux*along+nx*offset;y=wall.startMm[1]+uy*along+ny*offset;
    yawDeg=Math.atan2(-nx,ny)*180/Math.PI-(room.yawDeg??0);
    wallMount={wallId,side:sign>0?'left':'right'};
    zMm=point[1]*1000-model.levels.find(row=>row.id===room.levelId).elevationMm;
  } else if(!((kind==='room' && id===roomId)||(entity?.group==='rooms' && entity.id===roomId))) throw Error('Pick the floor of the destination room.');
  const [ox,oy]=room.originMm??[0,0],a=(room.yawDeg??0)*Math.PI/180;
  return {roomId,xMm:(x-ox)*Math.cos(a)+(y-oy)*Math.sin(a),yMm:-(x-ox)*Math.sin(a)+(y-oy)*Math.cos(a),
    zMm,yawDeg,...(wallMount?{wallMount}:{})};
}
