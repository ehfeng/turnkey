import {projectError} from '../shared/project.mjs';
import {spatialReport} from './spatial-tools.mjs';
import {spatialReportSchema} from './public-schemas.mjs';

const previewLimit = 3;
const resultLimit = 2 * 1024 * 1024;
const id = {type:'string',minLength:1,maxLength:1024};
const candidateId = {...id,maxLength:128};
const candidateLimit = 50;
const scope = {projectId:id,branch:id,baseRevisionId:id,roomId:id};
const object = (properties,required=Object.keys(properties)) =>
  ({type:'object',properties,required,additionalProperties:false});

export function layoutInputSchema(queries,editVariants) {
  const edits = {type:'array',minItems:1,maxItems:10,items:{type:'object',required:['type'],oneOf:editVariants}};
  return {
    ...object({...scope,queries,
      candidates:{type:'array',minItems:1,maxItems:candidateLimit,items:object({id:candidateId,edits}),
        description:'Use a unique ID for each independent layout. Only move, place or remove furniture in the selected room.'},
      preview:{type:'boolean',description:'For up to three layouts, include same-frame PNG schematics for non-blocked candidates.'},
    },[...Object.keys(scope),'candidates']),
    if:{properties:{preview:{const:true}},required:['preview']},
    then:{properties:{candidates:{maxItems:previewLimit}}},
  };
}

const preview = object({
  view:{const:'isometric-schematic'},cameraPreset:{const:'isometric'},frameRevisionId:id,
  width:{const:640},height:{const:480},mimeType:{const:'image/png'},
  data:{type:'string',contentEncoding:'base64'},legend:{type:'string'},
});
const candidate = {
  id:candidateId,...spatialReportSchema.properties,
  affectedObjectIds:{type:'array',items:id},changedRooms:{type:'array',maxItems:0},
};
export const layoutOutputSchema = object({...scope,candidates:{
  type:'array',minItems:1,maxItems:candidateLimit,items:object({...candidate,preview},Object.keys(candidate)),
}});

function blocked(id,kind,message) {
  return {id,schemaVersion:1,units:'mm',scope:'native_static_geometry',status:'blocked',
    results:[],issues:[{kind,message}],warnings:[],constraints:[],counts:{issues:1,warnings:0,constraints:0},
    affectedObjectIds:[],changedRooms:[],truncated:false};
}

export async function evaluateLayouts(store,input,actor) {
  const {branch,baseRevisionId,roomId,candidates,queries=[],preview=false} = input;
  if (preview && candidates.length>previewLimit)
    throw projectError(400,'invalid_arguments','Request previews for at most three layouts.',{path:'/candidates'});
  if (new Set(candidates.map(row=>row.id)).size!==candidates.length)
    throw projectError(400,'invalid_arguments','Each layout needs a unique ID.',{path:'/candidates'});

  const render = preview && (await import('./room-preview.mjs')).renderRoomPlan;
  const {base,evaluate} = store.createEditEvaluator({branch,baseRevisionId,actor});
  if (!base.state.model.rooms.some(room=>room.id===roomId))
    throw projectError(404,'room_not_found','Select a room from the base revision.',{roomId});
  const outside = new Set(base.state.design.instances.filter(item=>item.roomId!==roomId).map(item=>item.id));

  function evaluateOne({id,edits}) {
    if (edits.some(edit=>outside.has(edit.id) || (edit.instance && edit.instance.roomId!==roomId) ||
        (edit.pose?.roomId!==undefined && edit.pose.roomId!==roomId)))
      return blocked(id,'outside_room','Only edit furniture within the selected room.');
    let result;
    try {
      result = evaluate(edits);
    } catch (error) {
      // Invalid targets affect just this layout. Authentication, stale heads
      // and unexpected failures must still fail the whole request.
      if (![400,404,409,422].includes(error.status) || !error.code) throw error;
      return blocked(id,error.code,error.message);
    }
    const {state,issues,affectedObjectIds} = result;
    const report = spatialReport(state,queries,issues,base.state);
    return {id,...report,affectedObjectIds,changedRooms:[],
      ...(render && report.status!=='blocked' && {preview:render({
        revision:{state},roomId,cameraPreset:'isometric',frameRevision:base,
      })})};
  }

  // Drop each evaluated state before constructing the next. Bound repeated
  // query results and diagnostics even for projects with many constraints.
  const rows = [];
  const encoder = new TextEncoder();
  let bytes = 0;
  for (const option of candidates) {
    const row = evaluateOne(option);
    bytes += encoder.encode(JSON.stringify(row)).byteLength;
    if (bytes>resultLimit) throw projectError(413,'layout_result_too_large',
      'Layout reports exceed 2 MiB. Send fewer candidates or queries.',{documentationTopic:'spatial'});
    rows.push(row);
  }
  return {projectId:store.projectId,branch,baseRevisionId,roomId,candidates:rows};
}
