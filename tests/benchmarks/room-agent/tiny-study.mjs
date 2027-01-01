// node tiny-study.mjs. Compares serialization and structural error detection,
// not inference speed. Mutations are exhaustive probes, not model samples.
import {fileURLToPath} from 'node:url';
import {roomEditContext} from '../../../server/room-edit-context.mjs';
import {hostedFixture} from './hosted-fixture.mjs';
import {expectedInputs,inputCases} from './input-cases.mjs';
import {expectedHoldouts,holdouts} from './spec-holdout.mjs';
import {median} from './input-summary.mjs';
import {commandPacket,parseCommand} from './tiny-commands.mjs';

// Independent examples for this fixture. Keep these out of the agent packet.
export const examples={
  arrange:{do:['st',450,'b',90,'cb',600],gaps:['st',1250,'bc',1800]},
  aisles:{do:['bs',1200,'i',90,'ct',900],gaps:['bs',2100,'ct',2400]},
  corner:{do:['sc',1500,'tc',1000,'c',-90],gaps:['st',800,'tc',2300]},
  dining:{do:['t',-90,'bc',750,'st',650],gaps:['st',1400,'bc',1250]},
  reading:{do:['cs',1250,'s',90,'ts',850],gaps:['ct',2300,'ts',1050]},
  walkway:{do:['sb',750,'tc',1150,'b',-90],gaps:['bs',2150,'ct',2200]},
  blocked:{do:['t',-90,'bc',750,'st',650],gaps:['st',1400,'bc',1251]},
};

export function tagged(input){
  return {...input,do:input.do.map(item=>typeof item==='string'&&item.length===1?'@'+item:item)};
}

export function tuples({actions,clearances}){
  return {do:actions.map(a=>a.targetId?[a.id,a.targetId,a.distanceMm]:[a.id,a.degrees]),
    gaps:clearances.map(g=>[...g.instanceIds,g.minimumMm])};
}

export async function fixture(){
  return roomEditContext({
    projectId:'test',listBranches:()=>[{name:'trial',headRevisionId:'seed'}],
    getRevision:()=>({state:hostedFixture()}),relatedDecisions:()=>[],
  },{branch:'trial',roomId:'sunroom'},{writer:true,names:new Set(['apply_project_edits'])});
}

export function study(context){
  const bytes=obj=>Buffer.byteLength(JSON.stringify(obj));
  const cases={...inputCases,...holdouts},keys={...expectedInputs,...expectedHoldouts};
  return ['tuples','tiny','tagged'].map(mode=>{
    const lengths=[],instructions=[];
    let deletions=0,accepted=0,swaps=0,swapped=0;
    for(const [name,input] of Object.entries(examples)){
      const wire=mode==='tuples'?tuples(keys[name]):mode==='tagged'?tagged(input):input;
      lengths.push(bytes(wire));
      instructions.push(bytes(commandPacket(context,cases[name].request,mode).instructions));
      // Delete either end of a move reference, then try swapping its direction.
      // For tuples the two references are distinct fields, for tiny two letters.
      const passes=data=>{
        try{parseCommand(JSON.stringify(data),mode,context);return true;}catch{return false;}
      };
      for(let i=0;i<input.do.length;i+=2){
        const code=input.do[i];
        if(code.length===1)continue;
        for(const op of [0,1,2]){
          const copy=structuredClone(wire);
          if(mode!=='tuples')copy.do[i]=op===2?code[1]+code[0]:code[op];
          else{
            const row=copy.do[i/2];
            if(op===2)[row[0],row[1]]=[row[1],row[0]];
            else row.splice(1-op,1);
          }
          if(op===2){swaps++;swapped+=Number(passes(copy));}
          else{deletions++;accepted+=Number(passes(copy));}
        }
      }
    }
    return {mode,medianBytes:median(lengths),instructionBytes:median(instructions),deletions,accepted,swaps,swapped};
  });
}

if(process.argv[1]===fileURLToPath(import.meta.url))console.table(study(await fixture()));
