import schema from '../schemas/project-v1.json' with {type:'json'};

// Tool schemas stand alone in MCP, in documentation and inside the OpenAPI
// document. Expand the project's acyclic references without a separate fetch.
export function standalone(value) {
  if (Array.isArray(value)) return value.map(standalone);
  if (!value || typeof value !== 'object') return value;
  if (value.$ref) return standalone(schema.$defs[value.$ref.split('/').at(-1)]);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, standalone(item)]));
}

const string = {type:'string'}, number = {type:'number'}, boolean = {type:'boolean'};
const count = {type:'integer',minimum:0};
const array = items => ({type:'array',items});
const strings = array(string);
const object = (properties,required = Object.keys(properties)) => ({type:'object',properties,required});
const nullableNumber = {type:['number','null']};
const nextOffset = {type:['integer','null'],minimum:0};
const schemaVersion = {const:1};
const projectId = schema.$defs.identifier, revisionId = projectId;
const pinned = {projectId,revisionId};

export const homesSchema = object({
  homes:array(object({projectId,name:string,slug:string,url:string,status:string,role:string,managed:boolean},
    ['projectId','name','slug','url'])),
});
const branchHead = {projectId,branch:string,headRevisionId:revisionId};
export const initializeSchema = object({...branchHead,revisionId,viewerUrl:string},
  ['projectId','branch','headRevisionId','revisionId']);
export const renderSchema = standalone(schema.$defs.RoomPreview);

const room = standalone(schema.$defs.RoomContext);
const model = standalone(schema.$defs.HouseModel).properties;
export const roomContextSchema = object({
  ...room.properties,units:{const:'millimeters'},room:model.rooms.items,level:model.levels.items,
  walls:model.walls,openings:model.openings,furniture:array(standalone(schema.$defs.FurnitureInstance)),
  validation:object({valid:boolean}),
},[...room.required,'units','room','level','walls','openings','furniture']);

const item = {id:string,type:string};
export const modelObjectsSchema = object({
  ...pinned,completeness:string,units:{const:'millimeters'},availableComponents:strings,
  items:array(object({...item,name:string,levelId:string,roomIds:strings,wallId:string,assetRevision:string,
    lengthMm:number,heightMm:nullableNumber,widthMm:nullableNumber,depthMm:nullableNumber},['id','type'])),
  nextOffset,
  builtMeshes:object({status:string,outputId:string,added:count},['status']),
},['projectId','revisionId','units','availableComponents','items','nextOffset']);

export const measurementSchema = object({
  schemaVersion,...pinned,lengthUnit:string,areaUnit:string,totalArea:nullableNumber,
  items:array(object({...item,issue:string,basis:string,dimensions:{type:'object',additionalProperties:number},
    matchingNodes:count,nextNodeOffset:nextOffset,nodeId:string,nodeName:string,
    nodes:array(object({nodeId:string,name:string,geometryType:{type:['string','null']}})),
    surfaces:array(object({face:string,area:number}))},['id','type'])),
});

const diagnostic = object({kind:string,code:string,message:string},[]);
const measurement = object({
  query:object({type:string,instanceIds:strings,wallId:string},['type']),
  status:{enum:['measured','unknown']},reason:string,truncated:boolean,
  distanceMm:number,previousDistanceMm:number,levelId:string,
  wallId:string,bottomMm:number,topMm:number,lengthMm:number,
  runs:array(object({startMm:number,endMm:number,lengthMm:number})),
  roomIds:strings,openingIds:strings,attachmentIds:strings,mountedInstanceIds:strings,
},['query','status']);

// These fields are identical for a pinned query, an edit and each layout in
// a comparison. An unknown measurement must stay distinct from a zero gap.
export const spatialReportSchema = object({
  schemaVersion,units:{const:'mm'},scope:{const:'native_static_geometry'},
  status:{enum:['pass','warning','incomplete','blocked']},
  results:array(measurement),issues:array(diagnostic),warnings:array(diagnostic),
  constraints:array(standalone(schema.$defs.ConstraintResult)),
  counts:object({issues:count,warnings:count,constraints:count}),truncated:boolean,
});
const report = spatialReportSchema.properties;
const evaluation = object({
  projectId,baseRevisionId:{type:['string','null']},...report,branch:string,affectedObjectIds:strings,
  changedRooms:array(object({roomId:string,beforeAreaMm2:nullableNumber,afterAreaMm2:nullableNumber})),
},['projectId','baseRevisionId',...spatialReportSchema.required]);
evaluation.oneOf = [
  {properties:{baseRevisionId:{type:'null'}}},
  {properties:{baseRevisionId:revisionId},required:['branch','affectedObjectIds','changedRooms']},
];

const tool = object({name:string,description:string},['name']);
const documentation = object({
  schemaVersion,revisionId,editPath:{enum:['typed','working_copy','unavailable']},
  coordinatorVersion:string,appVersion:string,topic:string,text:string,topics:strings,
  capabilities:object({editTypes:strings,sourceAuthoring:boolean},[]),
  tools:array(tool),accountTools:array(tool),workflows:array(object({id:string,title:string,guide:string,tools:strings})),
  name:string,description:string,inputSchema:{type:'object'},outputSchema:{type:'object'},
},['schemaVersion']);
const branch = standalone(schema.$defs.Branch);
const branches = object({
  schemaVersion,projectId,defaultBranch:string,canEditDefault:boolean,
  branches:array(object({...branch.properties,canEdit:boolean,completeness:string,
    comparison:object({createdAt:string,roomIds:strings})},branch.required)),
},['schemaVersion','projectId','defaultBranch','branches']);
const revision = standalone(schema.$defs.ProjectRevision);
// History omits the resolved state and its potentially large schema.
const metadata = {...revision.properties};
delete metadata.state;
const changes = array(object({path:string,before:{},after:{},present:object({before:boolean,after:boolean})}));

export const projectOutputSchemas = {
  get_model_documentation:documentation,
  list_branches:branches,
  create_branch:object(branchHead),
  get_project_revision:{...revision,required:[...revision.required,'state']},
  list_project_history:object({
    headRevisionId:revisionId,revisions:array(object(metadata,revision.required)),nextCursor:{type:['string','null']},
  }),
  compare_revisions:object({fromRevisionId:revisionId,toRevisionId:revisionId,changes,
    groups:array(object({path:string,objectId:{type:['string','null']},kind:string,roomIds:strings,summary:string,changes})),
    viewerUrl:string,comparison:object({labelA:string,labelB:string,summary:string,roomId:string,roomName:string},
      ['labelA','labelB','summary'])},['fromRevisionId','toRevisionId','changes','groups']),
  query_geometry:object({...pinned,...report}),
  evaluate_project_edits:evaluation,
  apply_project_edits:standalone(schema.$defs.EditReceipt),
  // Receipts are the original store result, which depends on the operation.
  get_operation_receipt:object({...branchHead,revisionId,affectedObjectIds:strings},[]),
};
