// A review is measured in elapsed calendar days. Intake and response on the
// same date count as zero. A later review cycle is a different interval.
export const permitEventKinds = ['submitted','intake_accepted','corrections_requested','resubmitted',
  'approved','issued','still_waiting','withdrawn'];
export const permitSources = ['owner','contractor','agency'];
export const permitGroupPattern = '^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$';
const slug = new RegExp(permitGroupPattern);

export function validPermitGroup(value) {
  return ['jurisdiction','permitType','pathway'].every(key =>
    typeof value?.[key] === 'string' && slug.test(value[key]));
}

export function validDuration(days) {
  return Number.isInteger(days) && days >= 0 && days <= 36500;
}

// Each home has at most one case in a group. Apply the minimum again after
// conditioning on the wait, so an elapsedDays query cannot select a tiny tail.
export const minimumResponses = 5;

export function estimatePermit({bins, homeCount, elapsedDays=0, asOf}) {
  if (!validDuration(elapsedDays)) throw new RangeError('Invalid elapsed days.');
  const base = {activity:'first_response', elapsedDays};
  const insufficient = {...base,status:'insufficient_data'};
  if (homeCount < minimumResponses) return insufficient;

  // At day zero a caller can ask before review starts. Otherwise they have
  // confirmed no response through elapsedDays, including that entire day.
  const comparable = bins.filter(row=>!elapsedDays || row.days>elapsedDays).sort((a,b)=>a.days-b.days);
  let completed=0, pending=0;
  for (const row of comparable) {
    completed+=row.completed;
    pending+=row.pending;
  }
  if (completed < minimumResponses) return insufficient;

  // Kaplan–Meier product limit. Confirmed waits are right-censored at the
  // last observation, never converted to a response or extended to today.
  // For ties, the pending cases were still waiting when the responses landed.
  const sampleCount=completed+pending;
  const remainingDays={p10:null,p50:null,p90:null};
  let atRisk=sampleCount, survival=1;
  for (const row of comparable) {
    survival *= (atRisk-row.completed)/atRisk;
    atRisk-=row.completed+row.pending;
    for (const q of [10,50,90]) {
      if (survival <= (100-q)/100 + 1e-12) remainingDays['p'+q] ??= row.days-elapsedDays;
    }
  }
  return {...base,status:'estimated',method:'kaplan_meier',asOf,sampleCount,completed,pending,remainingDays};
}
