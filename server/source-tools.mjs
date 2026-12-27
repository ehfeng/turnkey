export const sourceReadBatchSize=16;
const id={type:'string',minLength:1,maxLength:1024};
const workingPath={...id,maxLength:2048};
const number={type:'integer',minimum:0};
const positive={type:'integer',minimum:1,maximum:10000000};
const sourceText={type:'string',format:'source-text',maxLength:1024*1024};
const version={workingCopyId:id,draftVersion:number};
const mutation={workingCopyId:id,expectedDraftVersion:number,operationId:id};
export const summaryFields={
  intent:{type:'string',minLength:1,maxLength:2048},
  summaries:{type:'array',maxItems:1000,items:{type:'object',properties:{roomId:{},text:{type:'string',minLength:1,maxLength:2048}},required:['roomId','text'],additionalProperties:false}}
};
export function sourceWorkingTools(service, workingEditSchema) {
  const definitions=[
    ['open_working_copy','open',true,'Open a private working copy of an exact revision on this branch.',{branch:id,fromRevisionId:id,operationId:id}],
    ['get_working_copy','get',false,'Resume your private working copy and inspect its base, version and current validation status.',{workingCopyId:id}],
    ['list_working_files','list',false,'List one directory in a pinned authoring snapshot.',{...version,directory:{type:'string'},cursor:id},Object.keys(version)],
    ...(service.search ? [['search_working_files','search',false,'Search case-sensitive literal text in regular UTF-8 files up to 1 MiB and 24 directory levels deep in a pinned private draft. Returns one excerpt per matching line and page-local skip counts. Follow nextCursor, even on an empty page.',{...version,
      query:{type:'string',minLength:1,maxLength:256},directory:{type:'string',maxLength:2048},limit:{type:'integer',minimum:1,maximum:100},cursor:{type:'string',minLength:1,maxLength:20000}},[...Object.keys(version),'query']]] : []),
    ['read_working_file','read',false,'Read file lines or binary metadata from an exact working version.',{...version,path:workingPath,startLine:positive,maxLines:{type:'integer',minimum:1,maximum:1000}},[...Object.keys(version),'path']],
    ...(service.readBatch ? [['read_working_files','readBatch',false,'Read up to 16 distinct files from an exact working version. Use read_working_file for any result marked readIndividually.',
      {...version,paths:{type:'array',minItems:1,maxItems:sourceReadBatchSize,items:workingPath}}]] : []),
    ['edit_working_files','edit',true,'Atomically write, replace, move, delete or attach project files in a private Git snapshot.',{...mutation,
      edits:{type:'array',minItems:1,maxItems:100,items:{type:'object',properties:{op:{type:'string',enum:['write','replace','move','delete','attach']},
        path:workingPath,from:workingPath,to:workingPath,sha256:id,text:sourceText,oldText:sourceText,newText:sourceText},additionalProperties:false,required:['op']}}}],
    ['read_working_input','readInput',false,'Read a typed component, collection or single named record from this exact working version.',{...version,component:{type:'string',enum:['model','design','catalog','records']},group:id,id},[...Object.keys(version),'component']],
    ['set_working_inputs','replaceInputs',true,'Replace the supplied model, design, catalog or records components on this private draft. Use this for new catalog assets, measured support geometry and incomplete multi-step edits. Review validates the assembled result.',{...mutation,components:{type:'object',properties:Object.fromEntries(['model','design','catalog','records'].map(name=>[name,{type:'object'}])),additionalProperties:false}}],
    ['edit_working_model','updateModel',true,'Edit rooms, walls, doors, windows, furniture, catalog assets or records in a private source draft. Put type and operation fields in each edit. Use expectedDraftVersion from the last draft response.',{...mutation,edits:{type:'array',minItems:1,maxItems:100,items:workingEditSchema},selection:{type:'object'}},[...Object.keys(mutation),'edits']],
    ['preview_working_copy','preview',true,'Open a private 3D preview. A draftRoomId identifies a room-only draft which may have reduced detail. Omit view.roomId for a full preview. Returns build timings or the source of a reused build. On supported hosts profile.host separates startup and transfer, and profile.work measures builder runs, bytes and time. Renderable placement problems are shown with diagnostics. Full builds may include advisory renderWarnings for overlapping surfaces.',{...version,view:{type:'object',properties:{
      roomId:{...id,description:'Show this room. On configured hosts, compile only the room and its shared geometry.'},
      orbitDeg:{type:'number',minimum:-360,maximum:360,description:'With roomId, orbit the preview and optional still relative to the default camera. Use 180 for the opposite side.'},
      includeStill:{type:'boolean',description:'Return a rendered image of the house or selected room. Camera changes can reuse the compiled scene.'},
      reuseHouseScene:{type:'boolean',description:'With roomId and includeStill:true, prefer a room image from the full house preview of this draft version and validation mode. Fall back to a normal room preview if unavailable. Incompatible with cleanBuild.'},
      backgroundValidation:{type:'boolean',description:'Return a draft as soon as it renders and run full validation in the background. Check validation.status with get_working_copy and call review_working_copy for the report. Incompatible with cleanBuild.'},
      cleanBuild:{type:'boolean',description:'Rebuild the full scene at original detail without using a previous build.'}
    },additionalProperties:false}},Object.keys(version)],
    ['review_working_copy','review',true,'Review the complete design at full detail before publication. A validated full preview can be reused. A strict build can reuse exact draft geometry and still runs full validation. See profile.incremental and profile.work for compiler work. Record-only reviews return reusedGeometry when the accepted scene is verified and independent of the changed values. A room draft requires a full build and can have a different output ID. Returns affected rooms, shared changes, any advisory renderWarnings, a viewer URL and a separate report ID.',{...version,
      cleanBuild:{type:'boolean',description:'Run a fresh strict review with every part rebuilt.'}},Object.keys(version)],
    ['reconcile_working_copy','reconcile',true,'Merge a pinned working version onto the current branch head into a separate working copy.',{...version,ontoRevisionId:id,operationId:id}],
    ['commit_working_copy','commit',true,'Publish the verified design, review ID, intent and room summaries at its exact expected branch head.',{...mutation,expectedHeadRevisionId:id,reportId:id,...summaryFields}],
  ];
  return definitions.map(([name,method,mutates,description,fields,required=Object.keys(fields)])=>({
    name,mutates,description,inputSchema:{type:'object',properties:{projectId:id,...fields},required:['projectId',...required],additionalProperties:false},
    annotations:{readOnlyHint:!mutates,
      destructiveHint:['edit_working_files','set_working_inputs','edit_working_model','commit_working_copy'].includes(name),
      idempotentHint:true,openWorldHint:false},
    execute:(input,ctx)=>service[method](input,ctx)
  }));
}
