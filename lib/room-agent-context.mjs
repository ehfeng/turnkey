// Display-only projection for a host-bound room edit session. Authorization,
// dispatch, retries and subsequent turns must use the original MCP packet.
const fields=new Set([
  'schemaVersion','projectId','branch','roomId','revisionId','headRevisionId','stale','canEdit','scope','editPath',
  'truncated','omitted','incomplete','units','coordinates','room','selection','furniture','walls','openings',
  'constraints','relatedDecisions','recordedDecisions','unchecked',
]);
const furniture=['id','name','xMm','yMm','zMm','yawDeg','widthMm','depthMm','heightMm','assetRevision',
  'placementEnvelope','support','bounds','offsetMm','solidCount','wallMount','supportInstanceId'];
const walls=['id','startMm','endMm','heightMm','thicknessMm'];
const record=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const id=x=>typeof x==='string'&&!!x.trim()&&x.length<=1024&&!/[\u0000-\u001f\u007f]/.test(x);
const point=p=>Array.isArray(p)&&p.length===2&&p.every(Number.isFinite);
const unique=rows=>new Set(rows.map(r=>r.id)).size===rows.length;
const known=(row,keys)=>record(row)&&Object.keys(row).every(k=>keys.includes(k))&&id(row.id);

function measuredPiece(r){
  if(!known(r,furniture)||!id(r.assetRevision)||r.placementEnvelope!=='measured'||
    ![r.xMm,r.yMm,r.zMm,r.yawDeg].every(Number.isFinite)||
    ![r.widthMm,r.depthMm,r.heightMm].every(v=>Number.isFinite(v)&&v>0)||
    (r.name!==undefined&&typeof r.name!=='string')||
    (r.offsetMm!==undefined&&!point(r.offsetMm))||
    (r.supportInstanceId!==undefined&&!id(r.supportInstanceId)))return false;
  if(r.solidCount!==undefined&&(!Number.isSafeInteger(r.solidCount)||r.solidCount<1||!r.bounds))return false;
  if(r.bounds!==undefined){
    const {minMm,maxMm}=r.bounds??{};
    if(![minMm,maxMm].every(p=>Array.isArray(p)&&p.length===3&&p.every(Number.isFinite))||
      !minMm.every((v,i)=>v<maxMm[i]))return false;
  }
  return r.support==='floor'?r.wallMount===undefined:
    r.support==='wall'&&id(r.wallMount?.wallId)&&['left','right'].includes(r.wallMount.side);
}

// Completeness is evaluated against one observed packet. The host must check
// current access, branch head and decisions independently before reuse.
export function isCompleteRoomContext(c,requireWrite=true){
  if(!record(c)||c.schemaVersion!==1||Object.keys(c).some(k=>!fields.has(k))||
    c.scope!=='native'||c.editPath!=='typed'||typeof c.canEdit!=='boolean'||(requireWrite&&!c.canEdit)||c.stale!==false||
    (c.incomplete!==undefined&&c.incomplete!==false)||(c.truncated!==undefined&&c.truncated!==false)||
    (c.omitted!==undefined&&(!record(c.omitted)||Object.keys(c.omitted).length))||
    ![c.projectId,c.branch,c.roomId,c.revisionId].every(id)||
    (c.headRevisionId!==undefined&&c.headRevisionId!==c.revisionId)||
    c.units!=='millimeters'||c.coordinates?.furniture!=='room-local'||c.coordinates?.polygonAndWalls!=='level-local'||
    c.room?.id!==c.roomId||!point(c.room.originMm)||!Number.isFinite(c.room.yawDeg)||
    !Array.isArray(c.room.polygonMm)||c.room.polygonMm.length<3||!c.room.polygonMm.every(point)||
    !Array.isArray(c.furniture)||!Array.isArray(c.walls)||!Array.isArray(c.unchecked)||!c.unchecked.every(id)||
    ![c.openings,c.constraints,c.relatedDecisions].every(a=>Array.isArray(a)&&a.every(record))||
    (c.recordedDecisions!==undefined&&(!Array.isArray(c.recordedDecisions)||!c.recordedDecisions.every(record))))return false;

  return c.furniture.every(measuredPiece)&&unique(c.furniture)&&
    c.walls.every(w=>known(w,walls)&&point(w.startMm)&&point(w.endMm)&&
      Number.isFinite(w.heightMm)&&Number.isFinite(w.thicknessMm))&&unique(c.walls)&&
    (c.selection===null||c.furniture.some(r=>r.id===c.selection?.instanceId));
}

// Scalar facts common to every piece are written once. Optional facts
// (including non-centered bounds and mounts) stay keyed to individual rows.
// Never turn a missing measurement into a zero or a guessed default.
function table(records,keys){
  if(records.length<2)return records;
  const shared={},columns=[],sparse=[];
  for(const key of keys){
    if(!records.some(r=>Object.hasOwn(r,key)))continue;
    if(!records.every(r=>Object.hasOwn(r,key))){
      sparse.push(key);
      continue;
    }
    const value=records[0][key];
    if(records.every(r=>r[key]===value))shared[key]=value;
    else columns.push(key);
  }
  const rows=records.map(r=>{
    const row=columns.map(key=>r[key]);
    if(sparse.length)row.push(Object.fromEntries(sparse.filter(k=>Object.hasOwn(r,k)).map(k=>[k,r[k]])));
    return row;
  });
  if(sparse.length)columns.push('details');
  const result={...(Object.keys(shared).length&&{shared}),columns,rows};
  return JSON.stringify(result).length<JSON.stringify(records).length?result:records;
}

export function projectRoomContext(context){
  const copy=structuredClone(context);
  if(!isCompleteRoomContext(copy))return copy;
  const pieces=table(copy.furniture,furniture),segments=table(copy.walls,walls);
  if(pieces===copy.furniture&&segments===copy.walls)return copy;
  const {schemaVersion,projectId,branch,roomId,revisionId,headRevisionId,stale,...facts}=copy;
  return {...facts,furniture:pieces,walls:segments};
}
