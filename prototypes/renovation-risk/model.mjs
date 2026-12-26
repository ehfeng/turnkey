// Synthetic May 2027 scenario, expressed in day-of-month numbers. Input weights
// illustrate possible outcomes, not calibrated historical probabilities.
// Kept self-contained to run in the conversation as well as the local preview.
export function renovationRisk({report='before', confirmed=false, earlierSlot=false, target=20}={}) {
  const observations = {
    before:null,
    early:{day:4,activeDays:4},
    slow:{day:9,activeDays:9},
    wait:{day:9,activeDays:6},
  };
  if (!Object.hasOwn(observations,report) || !Number.isInteger(target) || target<1 || target>31) {
    throw new RangeError('Choose a kitchen report and a date in May.');
  }
  const actual = observations[report];
  const samples = [{title:'Entry tile',quantity:200,activeDays:4}];
  if (actual) samples.push({title:'Kitchen tile',quantity:300,activeDays:actual.activeDays});
  const quantity = samples.reduce((sum,s)=>sum+s.quantity,0);
  const activeDays = samples.reduce((sum,s)=>sum+s.activeDays,0);
  const pace = {samples,quantity,activeDays,rate:quantity/activeDays};

  // [value, percent weight]. A confirmed shipping update narrows the ETA but
  // doesn't establish receipt. A shared speed draw keeps both tile jobs linked.
  const speeds = [[1.3,20],[1,60],[0.8,20]];
  const deliveries = confirmed ? [[12,90],[14,7],[18,3]] : [[11,15],[12,50],[14,18],[18,17]];
  const fitDays = [[2,85],[3,15]];
  const lateSlots = [[22,85],[26,15]];
  const paths = [];
  for (const [speed,a] of speeds) for (const [delivery,b] of deliveries)
    for (const [fit,c] of fitDays) for (const [late,d] of lateSlots) {
      const rate = pace.rate*speed;
      const kitchen = actual?.day ?? Math.ceil(300/rate);
      const bath = kitchen+Math.ceil(350/rate);
      const ready = Math.max(bath,delivery);
      const fitted = ready+fit;
      // Keep May 19 if still feasible. May 15 is a hypothetical opening.
      // May 26 fits every remaining path, including a missed May 22 slot.
      const inspection = [earlierSlot && 15,19,late,26].find(day=>day>fitted);
      paths.push({weight:a*b*c*d,intervals:{
        kitchen:[1,kitchen], bath:[kitchen+1,bath], vanity:[delivery,delivery],
        fit:[ready+1,fitted], inspection:[inspection,inspection], move:[inspection+1,inspection+1],
      }});
    }

  // Compute quantiles of the resulting dates, never a sum of task percentiles.
  const total = paths.reduce((sum,p)=>sum+p.weight,0);
  // A Gantt bar covers every day in a task's elapsed span, including waits.
  // Count each path on those days only, leaving gaps between possible slots.
  function occupancy(id) {
    const counts = new Map();
    for (const {weight,intervals} of paths) {
      const [first,last] = intervals[id];
      for (let day=first;day<=last;day++) counts.set(day,(counts.get(day) ?? 0)+weight);
    }
    return [...counts].sort(([a],[b])=>a-b).map(([day,weight])=>({day,probability:weight/total}));
  }
  function summarize(id,project) {
    const counts = new Map();
    for (const {weight,intervals} of paths) {
      const day = project(...intervals[id]);
      counts.set(day,(counts.get(day) ?? 0)+weight);
    }
    const sorted = [...counts].sort(([a],[b])=>a-b);
    function percentile(percent) {
      let sum=0;
      for (const [day,weight] of sorted) {
        sum+=weight;
        if (100*sum>=percent*total) return day;
      }
    }
    return {p10:percentile(10),p50:percentile(50),p90:percentile(90),
      distribution:sorted.map(([day,weight])=>({day,probability:weight/total}))};
  }
  const tasks = Object.entries({
    kitchen:'Kitchen tile', bath:'Bath tile', vanity:'Vanity delivery', fit:'Final fit-out',
    inspection:'Inspection', move:'Move-in',
  }).map(([id,title])=>{
    const start = summarize(id,first=>first);
    const days = summarize(id,(first,last)=>last-first+1);
    return {id,title,occupancy:occupancy(id),start:start.p50,startP10:start.p10,startP90:start.p90,
      days:days.p50,daysP10:days.p10,daysP90:days.p90,...summarize(id,(_,last)=>last)};
  });
  const {p10,p50,p90,distribution} = tasks.at(-1);
  const onTime = paths.reduce((sum,p)=>sum+(p.intervals.move[1]<=target?p.weight:0),0)/total;
  return {tasks,p10,p50,p90,distribution,onTime,pace,target,report,confirmed,earlierSlot};
}
