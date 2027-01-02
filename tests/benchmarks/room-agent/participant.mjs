// The benchmark records the participant chosen in the model host. Never
// silently relabel a run, especially when importing older study plans.
export function requireSol(model){
  if(model!=='sol')throw Error('Select GPT-6.2 Sol at Medium in the model host and use the participant label sol.');
  return model;
}
