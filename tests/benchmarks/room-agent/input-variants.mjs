// Benchmark only. All variants use the same host-bound scope and safety checks.
import {validateToolArguments} from '../../../server/project-api.mjs';
import {roomEditTools} from '../../../server/room-edit-tools.mjs';

const {actions,clearances}=roomEditTools.find(([name])=>name==='evaluate_room_edit')[2].properties;
const schema={type:'object',properties:{actions,clearances},required:['actions','clearances'],additionalProperties:false};

function check(ok,message) {
  if (!ok) throw new Error(message);
}

function roomIds(context) {
  check(context.scope==='native' && context.editPath==='typed' && context.canEdit===true && context.stale===false &&
    [context.constraints,context.relatedDecisions,context.unchecked].every(Array.isArray) &&
    !context.incomplete && !context.truncated && !Object.keys(context.omitted??{}).length,
    'Expected a complete editable native room.');
  const ids=context.furniture.map(item=>item.id);
  check(ids.length && ids.every(id=>typeof id==='string' && /^[A-Za-z0-9_-]+$/.test(id)) &&
    new Set(ids).size===ids.length,'Expected unique unambiguous furniture IDs.');
  return ids;
}

function compact(context) {
  const {room,coordinates,walls,openings,selection,constraints,relatedDecisions,recordedDecisions,unchecked}=context;
  check(context.units==='millimeters' && coordinates.furniture==='room-local' &&
    coordinates.polygonAndWalls==='level-local','Unsupported coordinate frame.');
  const furniture=context.furniture.map(item=>{
    const {id,name,xMm,yMm,zMm,yawDeg,widthMm,depthMm,heightMm}=item;
    check(item.placementEnvelope==='measured' && item.support==='floor' &&
      !item.bounds && !item.offsetMm && !item.wallMount && !item.supportInstanceId &&
      [xMm,yMm,zMm,yawDeg].every(Number.isFinite) &&
      [widthMm,depthMm,heightMm].every(n=>Number.isFinite(n) && n>0),
      'Compact trials require measured floor pieces with centered footprints and complete poses.');
    return [id,xMm,yMm,zMm,yawDeg,widthMm,depthMm,heightMm,...(name && name!==id?[name]:[])];
  });
  return {
    room:{name:room.name,originMm:room.originMm,yawDeg:room.yawDeg,polygonMm:room.polygonMm},
    canEdit:context.canEdit,units:'mm, yaw in degrees. Furniture room-local, room and walls level-local.',
    columns:'Measured floor pieces: id x y z yaw width depth height [name]',furniture,
    wallColumns:'id start end height thickness',
    walls:walls.map(w=>[w.id,w.startMm,w.endMm,w.heightMm,w.thicknessMm]),
    openings,selection,constraints,relatedDecisions,...(recordedDecisions && {recordedDecisions}),unchecked,
  };
}

const guidance={
  json:'Run edit with one quoted JSON object {"actions":[...],"clearances":[{"instanceIds":["ID","ID"],"minimumMm":0}]}. '+
    'Include both pairs in order. Omit minimumMm when no minimum is given. '+
    'Use actions {"type":"move_toward","id":"ID","targetId":"ID","distanceMm":100} or {"type":"rotate_by","id":"ID","degrees":90}. ',
  short:'Run edit with one quoted comma-separated list. Actions: toward ID TARGET MM or turn ID DEGREES. '+
    'Then both pairs in order: gap ID ID [MIN_MM]. Omit MIN_MM when no minimum is given. ',
  indexed:'Run edit with one quoted comma-separated list. Use furniture row numbers starting at 1. '+
    'Actions: t ROW TARGET DISTANCE (toward) or r ROW DEGREES (turn). Then both pairs in order: g ROW ROW [MIN]. '+
    'Omit MIN when no minimum is given. Distances and minima require units, e.g. 12cm, 0.7m or 830mm. ',
};

export function intro(context,request,contextMode,commandMode) {
  check(contextMode==='full'||contextMode==='compact','Unknown context mode.');
  check(typeof commandMode==='string' && Object.hasOwn(guidance,commandMode),'Unknown command mode.');
  roomIds(context);
  return {request,context:contextMode==='full'?context:compact(context),
    instructions:guidance[commandMode]+
      'The host binds the room, revision and requested preview or conditional save. '+
      (commandMode==='indexed'?'Use whole-mm precision. ':'Use whole mm. ')+
      'Then run finish with one quoted sentence giving outcome and both gaps, with mm after each.'};
}

function integer(token) {
  check(/^[+-]?\d+$/.test(token),'Expected a signed integer.');
  return Number(token);
}

// Shift the decimal point exactly. A fractional mm is never silently rounded.
function lengthMm(token) {
  const match=/^([+-]?)(\d+)(?:\.(\d+))?(mm|cm|m)$/.exec(token);
  check(match,'Expected a length with mm, cm or m units.');
  const [,sign,whole,fraction='',unit]=match;
  const places={mm:0,cm:1,m:3}[unit];
  check(!/[1-9]/.test(fraction.slice(places)),'Expected whole-mm precision.');
  return Number(sign+whole+fraction.slice(0,places).padEnd(places,'0'));
}

function positional(raw,indexed,ids) {
  const actions=[],clearances=[];
  const length=indexed?lengthMm:integer;
  const aliases=new Map([['t','toward'],['a','away'],['b','by'],['r','turn'],['g','gap']]);
  function ref(value) {
    if (!indexed) return value;
    check(/^[1-9]\d*$/.test(value) && Number(value)<=ids.length,'Unknown furniture row.');
    return ids[Number(value)-1];
  }
  for (const segment of raw.split(',')) {
    const words=segment.trim().split(/\s+/);
    const [verb,a,b,c]=words;
    const op=indexed?aliases.get(verb):verb;
    if (op==='gap') {
      check(words.length===3||words.length===4,'Expected a pair and optional minimum.');
      clearances.push({instanceIds:[ref(a),ref(b)],...(c!==undefined && {minimumMm:length(c)})});
      continue;
    }
    check(!clearances.length,'Actions must precede gaps.');
    check(words.length===(op==='turn'?3:4),'Wrong action argument count.');
    const id=ref(a);
    if (op==='toward'||op==='away') actions.push({type:'move_'+op,id,targetId:ref(b),distanceMm:length(c)});
    else if (op==='turn') actions.push({type:'rotate_by',id,degrees:integer(b)});
    else if (op==='by') actions.push({type:'move_by',id,dxMm:length(b),dyMm:length(c)});
    else throw Error('Unknown action.');
  }
  return {actions,clearances};
}

export function parseEdit(raw,commandMode,context) {
  check(typeof commandMode==='string' && Object.hasOwn(guidance,commandMode),'Unknown command mode.');
  check(typeof raw==='string' && raw.trim(),'Expected a quoted edit.');
  const ids=context && roomIds(context);
  check(commandMode!=='indexed'||ids,'Indexed edits require the original room.');
  const input=commandMode==='json'?JSON.parse(raw):positional(raw,commandMode==='indexed',ids);
  validateToolArguments(input,schema);
  const known=id=>check(!ids||ids.includes(id),'Unknown furniture ID.');
  for (const action of input.actions) {
    const variant=actions.items.oneOf.find(v=>v.properties.type.const===action.type);
    check(variant,'Unknown action.');
    validateToolArguments(action,variant);
    known(action.id);
    if (action.targetId!==undefined) {
      known(action.targetId);
      check(action.id!==action.targetId,'Expected distinct furniture IDs.');
    }
    if (action.type==='move_by') check(action.dxMm||action.dyMm,'Expected nonzero movement.');
    if (action.type==='rotate_by') check(action.degrees,'Expected a nonzero rotation.');
  }
  for (const rule of input.clearances) rule.instanceIds.forEach(known);
  return input;
}
