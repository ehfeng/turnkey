import {DesignError} from '../shared/design.mjs';
import {measurementGeometryAssets, axisFaces} from './measure-mesh.mjs';
import {measurementSchema} from './public-schemas.mjs';

const identifier={type:'string',minLength:1,maxLength:1024};
const unitMm={mm:1,cm:10,m:1000,in:25.4,ft:304.8};
const groups={room:'rooms',wall:'walls',door:'openings',window:'openings'};
const point=p=>Array.isArray(p)&&p.length===2&&p.every(Number.isFinite);
const positive=n=>Number.isFinite(n)&&n>0;

function wallGeometry(wall, model, faces) {
  if (!point(wall.startMm)||!point(wall.endMm)||!positive(wall.heightMm)) return {issue:'Missing wall endpoints or height.'};
  const length=Math.hypot(wall.endMm[0]-wall.startMm[0],wall.endMm[1]-wall.startMm[1]);
  const dims={length,height:wall.heightMm,thickness:wall.thicknessMm};
  if (!positive(length) || !Array.isArray(model.openings)) return {dims,issue:'The wall span or opening inventory is unavailable.'};
  const cuts=model.openings.filter(o=>o.wallId===wall.id);
  let cutArea=0;
  for (const cut of cuts) {
    if (!positive(cut.widthMm)||!positive(cut.heightMm)||!Number.isFinite(cut.sillMm)||!Number.isFinite(cut.offsetMm)||
        cut.sillMm<0||cut.offsetMm<0||cut.sillMm+cut.heightMm>wall.heightMm||cut.offsetMm+cut.widthMm>length)
      return {dims,issue:'A recorded opening is missing dimensions or lies outside the wall.'};
    cutArea+=cut.widthMm*cut.heightMm;
  }
  return {dims,basis:'Each selected full-length wall face, less its modeled door and window cutouts. Jambs and reveals are excluded.',
    deductedOpeningIds:cuts.map(o=>o.id),surfaces:faces.map(face=>({face,areaMm2:length*wall.heightMm-cutArea}))};
}

export function roomFloorMetrics(polygon) {
  if (!Array.isArray(polygon)||polygon.length<3||!polygon.every(point)) return null;
  let twiceArea=0,perimeter=0;
  const [ox,oy]=polygon[0];
  for (let i=0;i<polygon.length;i++) {
    const [x,y]=polygon[i], [nextX,nextY]=polygon[(i+1)%polygon.length];
    twiceArea+=(x-ox)*(nextY-oy)-(nextX-ox)*(y-oy);
    perimeter+=Math.hypot(nextX-x,nextY-y);
  }
  return {perimeter,areaMm2:Math.abs(twiceArea)/2};
}

function typedGeometry(state,target) {
  const model=state.model, {type,id}=target;
  const row=model?.[groups[type]]?.find(r=>r.id===id);
  if (!row || (groups[type]==='openings' && row.kind!==type)) return {issue:'The selected object was not found in the revision model.'};
  const allowed=type==='room'?['floor']:type==='wall'?['left','right']:['cutout'];
  const faces=target.faces??[allowed[0]];
  if (target.nodeId || target.nodeQuery || target.nodeOffset!==undefined || faces.some(face=>!allowed.includes(face))) return {issue:'Select '+allowed.join(' or ')+' on this object.'};
  if (type==='wall') return wallGeometry(row,model,faces);
  if (type==='room') {
    const metrics=roomFloorMetrics(row.polygonMm);
    if (!metrics) return {issue:'Missing measured room footprint.'};
    const {perimeter,areaMm2}=metrics;
    return {dims:{perimeter},basis:'Horizontal area enclosed by the recorded room footprint.',surfaces:[{face:'floor',areaMm2}]};
  }
  if (!positive(row.widthMm)||!positive(row.heightMm)) return {issue:'Missing opening width or height.'};
  return {dims:{width:row.widthMm,height:row.heightMm},wallId:row.wallId,basis:'Rectangular wall cutout using its recorded width and height.',
    surfaces:[{face:'cutout',areaMm2:row.widthMm*row.heightMm}]};
}

function catalogDimensions(state,target) {
  if (!['furniture','catalog_asset'].includes(target.type)) return {};
  const assetId=target.type==='catalog_asset'?target.id:state.design?.instances?.find(row=>row.id===target.id)?.assetRevision;
  const asset=state.catalog?.assets?.find(row=>row.id===assetId);
  if (!asset) return {};
  return {dims:{width:asset.widthMm,height:asset.heightMm,depth:asset.depthMm},dimensionSource:'catalog',assetRevision:asset.id};
}

export function measureGeometryTool(store, geometryAssets) {
  return {
    name:'measure_geometry',mutates:false,
    outputSchema:measurementSchema,
    description:'Measure selected surfaces and dimensions at a saved revision. Use IDs and types from find_model_objects. Walls default to one full face net of openings (left/right relative to start→end), rooms to floor, and doors/windows to cutout. For cabinet or furniture geometry, omit nodeId to list static mesh parts, optionally filtered by nodeQuery. Then pass a nodeId and explicit mesh-local axis faces. Returns the area of counted surfaces, units and missing data.',
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
    inputSchema:{type:'object',properties:{
      projectId:identifier,revisionId:identifier,
      unit:{type:'string',enum:Object.keys(unitMm),description:'Length unit. Areas use the square of this unit. Defaults to mm.'},
      targets:{type:'array',minItems:1,maxItems:32,items:{type:'object',properties:{
        type:{type:'string',enum:['room','wall','door','window','furniture','catalog_asset','mesh']},id:identifier,
        faces:{type:'array',minItems:1,maxItems:6,uniqueItems:true,items:{type:'string',enum:['floor','left','right','cutout',...axisFaces]}},
        nodeId:{...identifier,description:'Mesh node UUID within the selected geometry.'},
        nodeOffset:{type:'integer',minimum:0,maximum:10000,description:'Continue discovery at nextNodeOffset on the same revision, object, and query.'},
        nodeQuery:{type:'string',minLength:1,maxLength:160,description:'Filter mesh part names or UUIDs during discovery.'}
      },required:['type','id'],additionalProperties:false}}
    },required:['projectId','revisionId','targets'],additionalProperties:false},
    async execute({revisionId,targets,unit='mm'}) {
      const revision=store.getRevision(revisionId,{includeState:true});
      const state=revision.state??{};
      const measureMesh=measurementGeometryAssets(state,geometryAssets);
      const scale=unitMm[unit],seen=new Set(),items=[];
      let total=0;
      for (const target of targets) {
        const raw=Object.hasOwn(groups,target.type)?typedGeometry(state,target):
          {...catalogDimensions(state,target),...await measureMesh(target)};
        const {dims,surfaces,...details}=raw;
        const item={type:target.type,id:target.id,...details};
        if (dims) item.dimensions=Object.fromEntries(Object.entries(dims).filter(([,n])=>positive(n)).map(([k,n])=>[k,n/scale]));
        if (surfaces) {
          item.surfaces=surfaces.map(({face,areaMm2})=>{
            const key=JSON.stringify([target.type,target.id,target.nodeId??null,face]);
            if (seen.has(key)) throw new DesignError(400,'invalid_arguments','A selected surface appears more than once.',{type:target.type,id:target.id,face});
            seen.add(key);
            const area=areaMm2/(scale*scale);
            total+=area;
            return {face,area};
          });
        }
        items.push(item);
      }
      return {schemaVersion:1,projectId:store.projectId,revisionId:revision.id,lengthUnit:unit,areaUnit:unit+'²',items,
        totalArea:items.every(item=>item.surfaces?.length)?total:null};
    }
  };
}
