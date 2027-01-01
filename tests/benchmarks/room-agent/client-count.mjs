// Offline only. NODE_PATH must supply js-tiktoken 1.0.21.
import {createRequire} from 'node:module';
import {submissions,replayClient} from './client-replay.mjs';
import {priorNames} from './client-study.mjs';

const {getEncoding}=createRequire(import.meta.url)('js-tiktoken');
const enc=getEncoding('o200k_base');
const count=x=>x===undefined?0:enc.encode(JSON.stringify(x)).length;
const rows=[];
for(const row of submissions){
  const {arm,model,scenario,retry}=row;
  const {prompt,command,fresh,args,shortArgs,result,receipt}=await replayClient(row);
  const extra=retry?count(prompt)+enc.encode(retry).length:0;
  rows.push({arm,model,scenario,outputs:retry?2:1,prompt:count(prompt),command:count(command),extra,
    fresh:count(fresh),args:count(args),shortArgs:count(shortArgs),result:count(result),receipt:count(receipt)});
}
for(const row of rows){
  const {arm,model,scenario,outputs,prompt,command,extra}=row;
  const newTokens=prompt+command+extra;
  const history=priorNames(scenario).reduce((total,name)=>{
    const prior=rows.find(r=>r.arm===arm&&r.model===model&&r.scenario===name);
    return total+prior.prompt+prior.command+prior.extra;
  },0);
  // Sensitivity only. Count earlier task messages on each model call. The
  // one retry replays both the initial prompt and its verbatim echo.
  const replayTokens=newTokens+outputs*history+(outputs-1)*2*prompt;
  console.log(JSON.stringify({...row,newTokens,replayTokens}));
}
