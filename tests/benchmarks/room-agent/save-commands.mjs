// Benchmark adapters for the same guarded, ordered room edit. The host owns
// scope, operation ID and save intent. Each tool accepts one JSON object.
import {validateToolArguments} from '../../../server/project-api.mjs';
import {roomEditTools} from '../../../server/room-edit-tools.mjs';
import {intro,parseEdit} from './input-variants.mjs';

const {actions,clearances}=roomEditTools.find(([name])=>name==='evaluate_room_edit')[2].properties;
const [move,turn]=['move_toward','rotate_by'].map(type=>actions.items.oneOf.find(v=>v.properties.type.const===type));
const {id,distanceMm}=move.properties;
const {degrees}=turn.properties;
const {minimumMm}=clearances.items.properties;
const object=properties=>({type:'object',properties,required:Object.keys(properties),additionalProperties:false});
const list=(items,minItems=1,maxItems=16)=>({type:'array',items,minItems,maxItems});
const tuple=(...prefixItems)=>({type:'array',prefixItems,minItems:prefixItems.length,maxItems:prefixItems.length});
const compactMove=object({move:id,to:id,mm:distanceMm}),compactTurn=object({turn:id,deg:degrees});
const tupleMove=tuple(id,id,distanceMm),tupleTurn=tuple(id,degrees);
export const commandSchemas={
  verbose:object({actions:list({oneOf:[move,turn]}),clearances:list(object(clearances.items.properties),2,2)}),
  compact:object({do:list({oneOf:[compactMove,compactTurn]}),gaps:list(object({a:id,b:id,min:minimumMm}),2,2)}),
  tuples:object({do:list({oneOf:[tupleMove,tupleTurn]}),gaps:list(tuple(id,id,minimumMm),2,2)}),
};

const forms={
  verbose:'{"actions":[...],"clearances":[{"instanceIds":["ID","ID"],"minimumMm":100},...]}. '+
    'Move toward with {"type":"move_toward","id":"ID","targetId":"TARGET","distanceMm":100} or rotate with {"type":"rotate_by","id":"ID","degrees":90}. ',
  compact:'{"do":[...],"gaps":[{"a":"ID","b":"ID","min":100},...]}. '+
    'Move toward with {"move":"ID","to":"TARGET","mm":100} or rotate with {"turn":"ID","deg":90}. ',
  tuples:'{"do":[...],"gaps":[["ID","ID",100],...]}. '+
    'Move toward with ["ID","TARGET",100] or rotate with ["ID",90]. ',
};

function schemaFor(mode,context) {
  if(typeof mode!=='string'||!Object.hasOwn(commandSchemas,mode))throw Error('Unknown command mode.');
  if(!context||context.units!=='millimeters'||!context.revisionId||
    (context.headRevisionId!==undefined&&context.headRevisionId!==context.revisionId))throw Error('Expected a pinned current room.');
  return commandSchemas[mode];
}

export function commandPacket(context,request,mode) {
  schemaFor(mode,context);
  const packet=intro(context,request,'full','json');
  packet.instructions='Run edit with one quoted JSON object '+forms[mode]+
    'Use furniture IDs, whole mm for distances and minima, and signed degrees for rotations. '+
    'Include all actions and both minimum gaps in request order. The host binds the room, revision and conditional save. '+
    'Then run finish with one quoted sentence giving outcome and both gaps, with mm after each.';
  return packet;
}

export function parseCommand(raw,mode,context) {
  const schema=schemaFor(mode,context);
  if(typeof raw!=='string')throw Error('Expected JSON text.');
  const value=JSON.parse(raw);
  validateToolArguments(value,schema);
  // Turnkey's subset validator checks array sizes and object keys, but not
  // oneOf or prefixItems. Select each branch explicitly. The canonical parser
  // below checks every mapped ID and integer, including all tuple positions.
  let input=value;
  if(mode==='verbose'){
    for(const item of value.actions)validateToolArguments(item,item?.type==='move_toward'?move:turn);
  }else{
    const tuples=mode==='tuples';
    const actions=value.do.map(item=>{
      if(tuples)validateToolArguments(item,item?.length===3?tupleMove:tupleTurn);
      else validateToolArguments(item,item?.move!==undefined?compactMove:compactTurn);
      const moving=tuples?item.length===3:item.move!==undefined;
      if(!moving)return {type:'rotate_by',id:tuples?item[0]:item.turn,degrees:tuples?item[1]:item.deg};
      const [id,targetId,distanceMm]=tuples?item:[item.move,item.to,item.mm];
      return {type:'move_toward',id,targetId,distanceMm};
    });
    const clearances=value.gaps.map(gap=>{
      const [a,b,minimumMm]=tuples?gap:[gap.a,gap.b,gap.min];
      return {instanceIds:[a,b],minimumMm};
    });
    input={actions,clearances};
  }
  const parsed=parseEdit(JSON.stringify(input),'json',context);
  const [first,second]=parsed.clearances;
  if(first.instanceIds.every(x=>second.instanceIds.includes(x)))throw Error('Duplicate gap.');
  return parsed;
}
