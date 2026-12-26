// Share the slot search with the point scheduler. A missed last opening
// leaves only a lower bound, including when just one path runs out of slots.
export function permitStart(openings, start, now) {
  const earliest = Math.max(start,now);
  return openings.find(day=>day>=earliest);
}

const maxPaths=500;
const maxBins=6;

// A fixed permutation of stratified ranks per independent input. The key is
// stable across task reordering and report previews. Tasks drawing from the
// same comparable labor history use the same rank in every scenario.
function ranks(key) {
  let seed=2166136261;
  for (const char of key) seed=Math.imul(seed ^ char.charCodeAt(0),16777619);
  const values=Array.from({length:maxPaths},(_,i)=>(i+0.5)/maxPaths);
  for(let i=maxPaths-1;i>0;i--) {
    seed=(Math.imul(1664525,seed)+1013904223)>>>0;
    const j=Math.floor(seed/4294967296*(i+1));
    [values[i],values[j]]=[values[j],values[i]];
  }
  return values;
}

// Enumerate small products exactly. Common rank cells also support different
// numbers of prior measurements for two tasks done by the same crew.
function commonSize(a,b) {
  const product=a*b;
  while(b) [a,b]=[b,a%b];
  return Math.min(maxPaths+1,product/a);
}

function prepare(ordered) {
  const inputs=new Map();
  for(const entry of ordered) {
    const {task,durations}=entry;
    if(task.done) continue;
    const u=task.uncertainty;
    if(u || durations) {
      const key=u ? task.id : JSON.stringify([task.labor.crewId,task.labor.trade,task.labor.unit]);
      const days=entry.result.estimatedDays ?? task.days;
      // Offsets around a supplier ETA are dates. Around work, review or
      // lead time they are durations, floored to one calendar day.
      const center=entry.delivery ?? days;
      entry.choices=u ? [center-u.earlyDays,center,center,center,center+u.lateDays] : durations;
      const input=inputs.get(key) ?? {size:1};
      input.size=commonSize(input.size,entry.choices.length);
      inputs.set(key,input);
      entry.input=input;
      entry.source=u ? 'entered' : 'labor';
    } else if(entry.dependencies.some(dep=>dep.source)) entry.source='dependencies';
  }
  let size=1;
  for(const input of inputs.values()) {
    input.stride=size;
    size*=input.size;
    if(size>maxPaths) {
      for(const [key,dim] of inputs) dim.ranks=ranks(key);
      return {size:maxPaths,approximate:true};
    }
  }
  return {size:inputs.size ? size : 0,approximate:false};
}

function simulate(entry,path,now) {
  const {input,choices,task,delivery,openings,booked}=entry;
  if(task.done) return entry.finish;
  let begin=entry.start;
  for(const dependency of entry.dependencies) begin=Math.max(begin,dependency.current+1);
  if(openings) {
    const slot=permitStart(openings,begin,now);
    if(slot===undefined) {
      entry.provisional=true;
      entry.conditional=true;
    }
    begin=slot ?? Math.max(begin,now);
  }
  if((openings || booked!==undefined) && booked!==begin) entry.conditional=true;
  let value=delivery ?? entry.result.estimatedDays ?? task.days;
  if(input) {
    const rank=input.ranks?.[path] ?? (Math.floor(path/input.stride)%input.size+0.5)/input.size;
    value=choices[Math.floor(rank*choices.length)];
  }
  if(delivery!==undefined) {
    if(Math.max(entry.start,value)<begin) entry.provisional=true;
    return Math.max(now,begin,value);
  }
  return Math.max(now,begin+Math.max(1,value)-1);
}

function summarize(histogram,size,source,flags,target,iso,approximate) {
  const sorted=[...histogram].sort(([a],[b])=>a-b);
  function percentile(q) {
    let total=0;
    for(const [day,count] of sorted) {
      total+=count;
      if(100*total>=q*size) return iso(day);
    }
  }
  // Bin only for presentation and receipt size. Percentiles and deadline
  // odds use the complete weighted distribution on individual dates.
  const distribution=[];
  const bins=Math.min(sorted.length,maxBins);
  let onTime=0;
  for(let b=0;b<bins;b++) {
    const first=Math.floor(b*sorted.length/bins), end=Math.floor((b+1)*sorted.length/bins);
    let count=0;
    for(let i=first;i<end;i++) {
      count+=sorted[i][1];
      if(sorted[i][0]<=target) onTime+=sorted[i][1];
    }
    distribution.push({date:iso(sorted[first][0]),probability:count/size,
      ...(end>first+1 && {endDate:iso(sorted[end-1][0])})});
  }
  return {p10:percentile(10),p50:percentile(50),p90:percentile(90),distribution,source,
    ...(flags.durations && {sampleCount:flags.durations.length}), ...(approximate && {approximate}),
    ...(flags.provisional && {provisional:true}), ...(flags.conditional && {conditional:true}),
    ...(target!==undefined && !flags.provisional && {onTime:onTime/size})};
}

function count(histogram,day) {
  histogram.set(day,(histogram.get(day) ?? 0)+1);
}

// Operate on validated entries in topological order. Only the derived result
// gets a range. The stored inputs, calendar and deterministic forecast survive.
export function finishRanges(ordered,now,target,iso,lastDay,invalid) {
  const {size,approximate}=prepare(ordered);
  if(!size) return;
  const project=new Map();
  for(const entry of ordered) if(entry.source) entry.histogram=new Map();
  for(let path=0;path<size;path++) {
    let finish=-Infinity;
    for(const entry of ordered) {
      entry.current=simulate(entry,path,now);
      if(entry.current>=lastDay) invalid('The finish range for '+entry.task.title+' must end before 9999-12-31.');
      if(entry.histogram) count(entry.histogram,entry.current);
      finish=Math.max(finish,entry.current);
    }
    count(project,finish);
  }
  const flags={};
  for(const entry of ordered) {
    if(entry.task.done) continue;
    for(const flag of ['provisional','conditional']) {
      if(entry.dependencies.some(dep=>dep[flag])) entry[flag]=true;
      if(entry[flag]) flags[flag]=true;
    }
    if(entry.histogram) entry.result.finishRange=summarize(entry.histogram,size,entry.source,entry,entry.due,iso,approximate);
  }
  return summarize(project,size,'project',flags,target,iso,approximate);
}
