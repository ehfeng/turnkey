// Benchmark adapter. The host must pin this complete room for the entire
// turn and discard the proposal on a change to identity, access or version.
import {commandPacket as packet,parseCommand as parse} from './save-commands.mjs';
import {validateToolArguments} from '../../../server/project-api.mjs';

// Prefer initials. A shorter ID wins a collision, with a stable tie-break
// independent of the order in which the room listed its pieces.
export function legend(context){
  const ids=context.furniture.map(item=>item.id).sort().sort((a,b)=>a.length-b.length);
  const names=new Map(),left=[];
  for(const id of ids){
    const letter=id[0]?.toLowerCase();
    if(letter&&/[a-z]/.test(letter)&&!names.has(letter))names.set(letter,id);
    else left.push(id);
  }
  for(const id of left){
    const letter=[...id.toLowerCase()].find(c=>/[a-z]/.test(c)&&!names.has(c));
    if(!letter)throw Error('No distinct mnemonic for this room. Use full IDs.');
    names.set(letter,id);
  }
  return names;
}

export function commandPacket(context,request,mode){
  if(mode!=='tiny'&&mode!=='tagged')return packet(context,request,mode);
  const result=packet(context,request,'tuples');
  const codes=Array.from(legend(context),([key,id])=>key+'='+id).join(', ');
  result.instructions='Run edit with one quoted JSON object {"do":["xy",100,"z",-90,...],"gaps":["xy",200,"yz",300]}. '+
    'Use flat lists of alternating codes and numbers. Two letters xy move x toward y in whole mm, one letter z rotates z by signed degrees. '+
    'For each gap use two letters then the whole-mm minimum. Codes: '+codes+'. '+
    'Include all actions and both minimum gaps in request order. The host binds the room, revision and conditional save. '+
    'Then run finish with one quoted sentence giving outcome and both gaps, with mm after each.';
  if(mode==='tagged')result.instructions=result.instructions.replace('"z"','"@z"').replace('one letter z','@z');
  return result;
}

const list=(minItems,maxItems=4)=>({type:'array',minItems,maxItems});
const shape={type:'object',properties:{do:list(2,32),gaps:list(4)},required:['do','gaps'],additionalProperties:false};

export function parseCommand(raw,mode,context){
  if(mode!=='tiny'&&mode!=='tagged')return parse(raw,mode,context);
  if(typeof raw!=='string')throw Error('Expected a JSON command.');
  const value=JSON.parse(raw);
  validateToolArguments(value,shape);
  // A valid command has no nested objects or string values containing colons.
  // Reject duplicate keys before expansion, even though JSON.parse keeps the last.
  if(raw.split(':').length!==3)throw Error('Expected exactly two command keys.');
  const names=legend(context);
  function expand(items,guard){
    const rows=[];
    for(let i=0;i<items.length;i+=2){
      const ref=items[i],amount=items[i+1];
      const turn=mode==='tagged'&&!guard&&typeof ref==='string'&&/^@[a-z]$/.test(ref);
      const code=turn?ref.slice(1):ref;
      const pairRequired=guard||(mode==='tagged'&&!turn);
      if(typeof code!=='string'||!(pairRequired?/^[a-z]{2}$/:/^[a-z]{1,2}$/).test(code)||
        !Number.isInteger(amount))throw Error('Expected a code and integer.');
      rows.push([...Array.from(code,c=>{
        if(!names.has(c))throw Error('Unknown letter.');
        return names.get(c);
      }),amount]);
    }
    return rows;
  }
  // Inherit the real action, threshold, identity, access and revision checks.
  const tuples={do:expand(value.do,false),gaps:expand(value.gaps,true)};
  return parse(JSON.stringify(tuples),'tuples',context);
}
