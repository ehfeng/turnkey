import {spatialReportSchema} from './public-schemas.mjs';
import schema from '../schemas/project-v1.json' with {type:'json'};

const id=schema.$defs.identifier;
const integer={type:'integer',minimum:-1_000_000_000,maximum:1_000_000_000};
const number={type:'number'}, boolean={type:'boolean'};
const array=items=>({type:'array',items});
const object=(properties,required=Object.keys(properties))=>({type:'object',properties,required});
const input=(...args)=>({...object(...args),additionalProperties:false});
const scope={projectId:id,branch:id,roomId:id};
const draft={workingCopyId:id,draftVersion:{type:'integer',minimum:0}};
const snapshot={...scope,revisionId:id};
const editBase={...scope,baseRevisionId:{...id,description:'Exact revisionId of the inspected native room. A stale branch head stops the edit.'}};
const pair={...array(id),minItems:2,maxItems:2,uniqueItems:true};
const gap=input({instanceIds:pair,minimumMm:{...integer,minimum:0,
  description:'Optional inclusive minimum for this request only. Omit to measure without a threshold.'}},['instanceIds']);
const relative=(type,description)=>({
  ...input({type:{const:type},id,targetId:id,distanceMm:{...integer,minimum:1}}),description,
});
const actions={type:'object',required:['type'],oneOf:[
  {...input({type:{const:'move_by'},id,dxMm:integer,dyMm:integer},['type','id']),
    anyOf:[{required:['dxMm']},{required:['dyMm']}],description:'Translate on room-local axes. Supply at least one nonzero component.'},
  relative('move_toward','Move toward the current target origin. Stop before it. Round each displacement component to the nearest mm.'),
  relative('move_away','Move directly away from the current target origin, rounding each displacement component to the nearest mm.'),
  {...input({type:{const:'rotate_by'},id,degrees:integer}),description:'Add signed degrees to the current room-local yaw.'},
]};
const change={...editBase,receiptOnly:{type:'boolean',description:'MCP only. For a one-off edit, omit repeated context on clean success. Refresh before a follow-up.'},
  actions:{...array(actions),minItems:1,maxItems:16,
  description:'Ordered actions on furniture instance IDs in one room. Later actions see earlier moves. Only the final layout is checked.'},
  clearances:{...array(gap),minItems:1,maxItems:16,description:'Measure static horizontal footprint gaps on the final candidate. Excludes door swings and walking routes.'}};
const text={type:'string'}, record={type:'object'};
const dimension={type:['number','null']};
const point={...array(number),minItems:2,maxItems:2};
const context=object({
  ...snapshot,...draft,schemaVersion:{const:1},canEdit:boolean,stale:boolean,headRevisionId:id,
  scope:{enum:['native','source_inputs']},units:{const:'millimeters'},editPath:{enum:['typed','working_copy','unavailable']},
  coordinates:object({furniture:{const:'room-local'},polygonAndWalls:{const:'level-local'}}),
  room:object({id,name:text,levelId:id,originMm:point,yawDeg:number,polygonMm:{type:['array','null'],items:point}},
    ['id','originMm','yawDeg','polygonMm']),
  furniture:array(object({id,name:text,assetRevision:id,xMm:number,yMm:number,zMm:number,yawDeg:number,
    widthMm:dimension,depthMm:dimension,heightMm:dimension,placementEnvelope:{enum:['measured','declared','unknown']},
    support:text,offsetMm:point,bounds:record,solidCount:{type:'integer'},supportInstanceId:id,wallMount:record},
  ['id','placementEnvelope','widthMm','depthMm','heightMm'])),
  selection:{type:['object','null'],properties:{instanceId:id}},walls:array(record),openings:array(record),
  constraints:array(record),relatedDecisions:array(record),recordedDecisions:array(record),
  validation:record,unchecked:array(text),incomplete:boolean,truncated:boolean,omitted:record,
},[...Object.keys(snapshot),'schemaVersion','canEdit','stale','editPath','scope','units','coordinates','room','selection',
  'furniture','walls','openings','constraints','relatedDecisions','unchecked']);
const {results,...report}=spatialReportSchema.properties;
const checkedGap=object({...gap.properties,status:{enum:['measured','unknown']},distanceMm:number,
  previousDistanceMm:number,levelId:id,reason:{type:'string'},met:boolean},['instanceIds','status']);
const common={...editBase,...report,saved:boolean,
  displayMode:{enum:['saved','preview','unchanged'],description:'Only preview shows a hypothetical layout. On a stale saved receipt, the revision describes an earlier save.'},
  affectedObjectIds:array(id),clearances:array(checkedGap),
  edits:array(object({type:{const:'move_furniture'},id,pose:object({xMm:number,yMm:number,yawDeg:number},[])}))};
const result=object({...common,revisionId:id,headRevisionId:id,context,contextUnavailable:boolean},Object.keys(common));

// A trusted host can limit the rollout to exact project IDs. An omitted list
// preserves the normal package behavior. Empty or invalid lists admit nobody.
export function roomEditsEnabled(projects,projectId) {
  return projects===undefined || (Array.isArray(projects) &&
    projects.every(id=>typeof id==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(id)) && projects.includes(projectId));
}
export const isRoomEditTool=name=>roomEditTools.some(([key])=>name===key);

export const roomEditTools=[
  ['get_room_edit_context','Preload one room at the current branch head, with revisionId, editPath, access, furniture, constraints and decisions. Pass workingCopyId and draftVersion together to inspect private draft inputs. Generated geometry is unchecked.',
    {...input({...snapshot,...draft},Object.keys(scope)),dependentRequired:{workingCopyId:['draftVersion'],draftVersion:['workingCopyId']}},false,context],
  ['evaluate_room_edit','Try relative furniture moves and rotations on a typed room without saving. Returns the candidate gaps, issues and by default the current room context. Use this for what-if requests.',
    input(change,[...Object.keys(editBase),'actions']),false,result],
  ['apply_room_edit','For an explicit save on a typed room, check and apply ordered relative furniture actions atomically. Unmet minimum gaps, unknowns, warnings and conflicts prevent saving. Check saved and reuse current context when returned. Retry identical arguments with the same operationId.',
    input({...change,operationId:id},[...Object.keys(editBase),'actions','operationId']),true,result],
];
