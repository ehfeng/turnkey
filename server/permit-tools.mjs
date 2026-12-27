import {renovationLimits} from '../shared/renovation.mjs';
import {minimumResponses, permitEventKinds, permitGroupPattern, permitSources} from '../shared/permit-history.mjs';

const groupKey = {type:'string', minLength:1, maxLength:64, pattern:permitGroupPattern};
const group = {
  jurisdiction:{...groupKey,description:'Public jurisdiction slug, e.g. us-or-example-city.'},
  permitType:{...groupKey,description:'Permit class, e.g. residential-alteration.'},
  pathway:{...groupKey,description:'Review pathway, e.g. standard.'},
};
const count = {type:'integer',minimum:0};
const enabled = {type:'boolean'};
const duration = {...count,maximum:36500};
const elapsedDays = {...duration,
  description:'Confirmed calendar days waiting since intake acceptance. Omit or use 0 for an unconditional estimate.'};
const percentile = {anyOf:[duration,{type:'null'}]};
const result = properties => ({type:'object', properties, required:Object.keys(properties)});

export function permitTools({input,taskId,date,revisionId,operationId}) {
  const caseId = {...taskId,description:'Stable project-local ID for a single application.'};
  const event = {
    type:'object', additionalProperties:false, required:['kind','occurredOn','source'],
    properties:{
      kind:{type:'string',enum:permitEventKinds},
      occurredOn:{...date,description:'Actual date of the milestone or confirmed wait.'},
      source:{type:'string',enum:permitSources},
      note:{type:'string',format:'multiline',maxLength:renovationLimits.notes,description:'Optional private context for project members.'},
      corrects:{type:'string',format:'uuid',description:'ID of the effective event replaced by this correction.'},
    },
  };
  const permit = {
    type:'object', additionalProperties:false, required:Object.keys(group),
    description:'Required only on creation. Use public categories without identifying details.',
    properties:{...group,taskId,revisionId},
  };
  const firstResponse = {anyOf:[result({days:duration,observed:{type:'boolean'}}),{type:'null'}]};
  const common = {caseId,version:count,status:{type:'string'},firstResponse};
  const summary = result({...common,permit});
  const recorded = {
    type:'object', required:[...event.required,'id','actorId','recordedAt'],
    properties:{...event.properties,id:{type:'string',format:'uuid'},actorId:{type:'string'},recordedAt:{type:'string'},
      supersededBy:{type:'string',format:'uuid'}},
  };
  const history = {
    type:'object', properties:{cases:{type:'array',items:summary},...summary.properties,events:{type:'array',items:recorded}},
    oneOf:[{required:['cases']},{required:[...summary.required,'events']}],
  };
  const estimate = {
    type:'object', required:['activity','status','elapsedDays'],
    properties:{activity:{type:'string',const:'first_response'},status:{type:'string',enum:['insufficient_data','estimated']},
      elapsedDays:duration,asOf:date,method:{type:'string',const:'kaplan_meier'},sampleCount:count,completed:count,pending:count,
      remainingDays:result({p10:percentile,p50:percentile,p90:percentile})},
    if:{properties:{status:{const:'estimated'}}},then:{required:['asOf','method','sampleCount','completed','pending','remainingDays']},
  };
  return [
    ['get_permit_history', 'List permit cases across design branches or supply caseId to read one case and its event history. Use its version for updates.',
      input({caseId},[]), false, history],
    ['record_permit_event', 'Append a confirmed milestone, waiting observation or correction. Supply permit only for a new case at expectedVersion 0. Never use planned dates. Does not submit permits or change the renovation schedule.', {
      ...input({caseId,expectedVersion:count,operationId,event,permit},['caseId','expectedVersion','operationId','event']),
      if:{properties:{expectedVersion:{const:0}}}, then:{required:['permit']}, else:{not:{required:['permit']}},
    }, true, result({...common,event:recorded})],
    ['get_work_history_sharing', 'Read whether this home contributes review timing to shared estimates, its settings version and whether you can change it.',
      input({}), false, result({enabled,version:count,canManage:{type:'boolean'}})],
    ['set_work_history_sharing', 'Only at the owner’s explicit request, enable or disable contribution of past and future permit timing for this home. Read get_work_history_sharing first.',
      input({enabled,expectedVersion:count,operationId}), true, result({enabled,version:count})],
    ['estimate_duration', 'Estimate remaining calendar days to first agency response. Supply only projectId and caseId for an accepted, pending case to use its confirmed wait. Otherwise supply projectId, jurisdiction, permitType, pathway and optional elapsedDays. Sharing is optional. Returns insufficient_data when evidence is sparse.', {
      ...input({caseId,...group,elapsedDays},[]),
      oneOf:[{required:['caseId'],maxProperties:2},{required:Object.keys(group),not:{required:['caseId']}}],
    }, false, estimate],
  ];
}

export const permitHistoryGuide = [
  'Use get_permit_history to find the application, then pass caseId for its events. Cases span design branches and have their own versions.',
  'Record only actual milestones with record_permit_event. Never infer an application or response from planned dates, design releases or completed tasks. These tools cannot file permits or change the schedule.',
  'Start at expectedVersion 0 with a new caseId, permit and a submitted or intake_accepted event. Use consistent public slugs for jurisdiction, permitType and pathway. Never include addresses, names or application numbers in those fields. Optionally link a permit taskId or a saved revisionId.',
  'For example, if the agency confirms intake on March 8, the first event can be {"kind":"intake_accepted","occurredOn":"2026-03-08","source":"agency"}. Submission alone does not start the review clock.',
  'When a source confirms a continuing wait, record still_waiting on that date. The first corrections_requested, approved or issued ends the first response interval. Later review rounds do not change this interval. firstResponse is null without accepted intake. When observed is false, days measures the confirmed wait through the last reported milestone, including withdrawal.',
  'For subsequent events omit permit, use the observed version and a new operationId. Reuse it only for identical retries. If the case changed, reread and reconcile. To correct a report send the full replacement event with corrects set to the current event ID. Ignore entries marked supersededBy when reconstructing the timeline. A case keeps up to 100 events including corrections.',
].join(' ');

export const workHistoryGuide = [
  'Use estimate_duration before applying or during review. Contributing data is optional.',
  'For a case with accepted intake still awaiting its first response, pass only projectId and caseId. Turnkey uses the case’s group and confirmed wait through the last recorded observation. Never extend the wait to today without confirmation. Withdrawn cases and later review rounds are ineligible.',
  'For a standalone estimate pass projectId, jurisdiction, permitType and pathway using the exact public lowercase slugs. Include elapsedDays only for confirmed waits.',
  'Measure calendar days from accepted intake to the first corrections request, approval or issuance. This estimates the first response only. Omit elapsedDays or pass 0 before review. For a pending application count only the days confirmed waiting since accepted intake.',
  'For example, if intake was March 8 and the applicant confirmed no response through March 11, pass elapsedDays 3. A p50 of 4 remaining days puts the median first response on March 15.',
  'Shared estimates use the most recently published eligible case per home for that group. Kaplan–Meier accounts for incomplete waits through the last confirmed observation. At least '+minimumResponses+' comparable homes must have completed responses. For insufficient_data, say there is too little evidence.',
  'Report the asOf date, sampleCount, completed and pending counts, and remainingDays p10, p50 and p90. A null percentile means follow-up is too short to estimate it. Never treat a percentile as a promised date. Schedule changes are separate.',
  'Contribution is off by default. Read get_work_history_sharing to check enabled, version and canManage. Use set_work_history_sharing only at the owner’s explicit request with the observed expectedVersion and a fresh operationId.',
  'Enabling includes past and future cases. Shared statistics use public group fields and review timing. Private notes, identities and evidence stay with the home. Disable sharing to withdraw contributions.',
].join(' ');
