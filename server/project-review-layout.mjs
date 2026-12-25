import {validateReviewImport} from '../shared/review-import.mjs';
import {isReviewerSubject} from '../shared/reviewer.mjs';
import {nativeRenderer} from './project-native-preview.mjs';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const label = (s,n=256) => typeof s==='string' && s.trim()===s && s.length>0 && s.length<=n && !/[\u0000-\u001f]/.test(s);
const object = value => value && typeof value==='object' && !Array.isArray(value);
const select = (o,keys) => Object.fromEntries(keys.filter(k=>Object.hasOwn(o,k)).map(k=>[k,o[k]]));
const fail = (status,message) => { throw Object.assign(Error(message),{status}); };
const head = (store,name) => store.listBranches().find(b=>b.name===name)?.headRevisionId;

function reviewSummary(report,branch) {
  const intent='Update furniture layout on '+branch;
  const scopes=[...report.roomIds,...(report.shared?[null]:[])];
  const summaries=scopes.map(roomId=>({roomId,text:(roomId?report.byRoom[roomId]:report.globalChanges).join('. ').slice(0,2048)||intent}));
  return {intent,summaries};
}

function validateReview(input) {
  if(typeof input.operationId!=='string'||!uuid.test(input.operationId)||!label(input.revisionId)||!label(input.branch,120)||
    (input.alternative!=null && input.alternative!=='' && !label(input.alternative,120))||
    !Array.isArray(input.edits)||input.edits.length>100||!Array.isArray(input.imports)||input.imports.length>8||
    (!input.edits.length&&!input.imports.length)||input.edits.some(e=>!object(e)||!['place_furniture','move_furniture','remove_furniture'].includes(e.type)))
    fail(400,'Choose a furniture change and a branch to review.');
}

function requireNativeLayout(state) {
  if(state.viewer?.renderer!==nativeRenderer || state.source)
    fail(409,'Open a native project revision to edit furniture.');
}

function hasReceipt(store,operationId) {
  try { store.receipt(operationId); return true; }
  catch(error) { if(error.code==='not_found')return false; throw error; }
}

function saveNativeLayout(store,input,{actor},transaction) {
  validateReview(input);
  if(input.imports.length || Object.keys(input).some(k=>!['revisionId','branch','alternative','operationId','edits','imports'].includes(k)))
    fail(400,'Save furniture changes using items from this project.');
  const {revisionId:baseRevisionId,branch:sourceBranch,edits}=input;
  const branch=input.alternative || sourceBranch, alternative=branch!==sourceBranch;
  if(!store.allowsBranchWrite(branch,actor))fail(403,'You cannot change this branch.');
  requireNativeLayout(store.getRevision(baseRevisionId).state);
  const operationId='house-layout:'+input.operationId+':save';
  function save() {
    // Only a committed receipt can bypass the head check. applyEdits checks
    // the complete request and actor again, even after a later branch advance.
    if(!hasReceipt(store,operationId)) {
      const current=head(store,sourceBranch);
      if(alternative) {
        if(!current || current!==baseRevisionId && store.commonBase(current,baseRevisionId)!==baseRevisionId)
          fail(409,'Choose a revision from this branch.');
        if(head(store,branch))fail(409,'Choose a new alternative name.');
        store.createBranch({actor,name:branch,fromRevisionId:baseRevisionId,operationId:operationId+':branch'});
      } else if(current!==baseRevisionId) {
        fail(409,'The branch has advanced. Your draft is preserved. Save it as a new alternative or reopen the branch.');
      }
    }
    const {revisionId}=store.applyEdits({actor,operationId,sourceBranch,branch,baseRevisionId,edits,
      message:'Update furniture layout on '+branch});
    return {revisionId,branch};
  }
  if(!alternative)return save();
  // Roll back the new branch as well as its receipt if placement validation fails.
  if(!transaction)fail(503,'Saving alternatives is unavailable.');
  return transaction(save);
}

async function reviewedLayout(source,draft,ctx) {
  const version={workingCopyId:draft.workingCopyId,draftVersion:draft.draftVersion};
  const report=await source.review(version,ctx);
  if(report.diagnostics?.length)fail(409,report.diagnostics[0].message||'Placement needs correction.');
  return report;
}

function openLayout(source,branch,fromRevisionId,operationId,alternative,ctx) {
  // Native source receipts bind the complete open request to its actor and operation.
  return source.open({branch,fromRevisionId,operationId,reviewTarget:alternative},ctx);
}

async function prepareLayout(runtime,input,ctx) {
  validateReview(input);
  const {store,sourceAuthoring:source,retained}=runtime;
  const base=store.getRevision(input.revisionId);
  if(!base.state.source?.build?.outputId)fail(409,'Open a source-backed revision.');
  const alternate=input.alternative && input.alternative!==input.branch ? input.alternative : null;
  if(alternate && head(store,alternate))fail(409,'Choose a new alternative name.');
  if(!alternate && head(store,input.branch)!==base.id)fail(409,'The branch has advanced. Your draft is preserved. Save it as a new alternative or reopen the branch.');
  const imports=[];
  const catalog=structuredClone(base.state.catalog??{schemaVersion:1,assets:[]});
  for(const item of input.imports){
    const approved=await validateReviewImport(item);
    if(catalog.assets.some(a=>a.id===approved.asset.id))fail(409,'That product already exists in this catalog.');
    imports.push(approved);
    catalog.assets.push(approved.asset);
  }
  const op='house-layout:'+input.operationId;
  // Opening on the source ancestry leaves every shared branch unchanged during review.
  let draft=await openLayout(source,input.branch,base.id,op+':open',alternate,ctx);
  for(const {asset,document} of imports){
    const bytes=new TextEncoder().encode(JSON.stringify(document));
    await retained.put({sha256:asset.sha256,mimeType:'application/json',byteLength:bytes.length},bytes);
  }
  if(imports.length){
    draft=await source.replaceInputs({workingCopyId:draft.workingCopyId,expectedDraftVersion:draft.draftVersion,components:{catalog},operationId:op+':catalog'},ctx);
  }
  if(input.edits.length)draft=await source.updateModel({workingCopyId:draft.workingCopyId,expectedDraftVersion:draft.draftVersion,edits:input.edits,operationId:op+':edit'},ctx);
  const report=await reviewedLayout(source,draft,ctx);
  const {summaries}=reviewSummary(report,alternate||draft.branch);
  return {summary:summaries.map(s=>s.text).join(' · '),previewUrl:report.viewerUrl,commit:{
    workingCopyId:draft.workingCopyId,expectedDraftVersion:draft.draftVersion,expectedHeadRevisionId:base.id,
    reportId:report.reportId,operationId:input.operationId,alternative:alternate}};
}

async function saveLayout({store,sourceAuthoring:source},input,ctx) {
  if(!uuid.test(input.operationId)||!label(input.workingCopyId)||!label(input.reportId)||
      !Number.isSafeInteger(input.expectedDraftVersion)||input.expectedDraftVersion<0||!label(input.expectedHeadRevisionId)||
      (input.alternative!=null&&!label(input.alternative,120)))fail(400,'Review the layout first.');
  const original=source.get({workingCopyId:input.workingCopyId},ctx);
  if(original.baseRevisionId!==input.expectedHeadRevisionId||original.draftVersion!==input.expectedDraftVersion)fail(409,'The reviewed layout has changed.');
  const op='house-layout:'+input.operationId;
  const opening=await openLayout(source,original.branch,original.baseRevisionId,op+':open',input.alternative??null,ctx);
  if(opening.workingCopyId!==original.workingCopyId)fail(409,'Save the branch and layout that were reviewed.');
  let draft=original, report=await reviewedLayout(source,original,ctx);
  if(report.reportId!==input.reportId)fail(409,'Review the current version of this layout.');
  if(input.alternative && input.alternative!==original.branch) {
    // All writes below have actor- and argument-bound native retry receipts.
    // A name collision is rejected even when an existing branch shares this base.
    store.createBranch({name:input.alternative,fromRevisionId:original.baseRevisionId,actor:ctx.actor,operationId:op+':branch'});
    draft=await source.open({branch:input.alternative,fromRevisionId:original.baseRevisionId,operationId:op+':fork'},ctx);
    const version={workingCopyId:original.workingCopyId,draftVersion:original.draftVersion};
    const components={};
    for(const component of ['design','catalog']){
      const {value}=source.readInput({...version,component},ctx);
      if(value)components[component]=value;
    }
    draft=await source.replaceInputs({workingCopyId:draft.workingCopyId,expectedDraftVersion:draft.draftVersion,components,operationId:op+':copy'},ctx);
    report=await reviewedLayout(source,draft,ctx);
    const fork={workingCopyId:draft.workingCopyId,draftVersion:draft.draftVersion};
    const [before,after]=await Promise.all([source.preview(version,ctx,false),source.preview(fork,ctx,false)]);
    if(before.status!=='ready'||after.status!=='ready'||!before.outputId||before.outputId!==after.outputId||draft.sourceCommit!==original.sourceCommit)
      fail(409,'The alternative differs from the reviewed design. Reopen and review it before saving.');
  }
  const result=await source.commit({workingCopyId:draft.workingCopyId,expectedDraftVersion:draft.draftVersion,
    expectedHeadRevisionId:draft.baseRevisionId,reportId:report.reportId,operationId:input.operationId,
    ...reviewSummary(report,draft.branch)},ctx);
  return {revisionId:result.revisionId,branch:draft.branch};
}

// Only the project service calls this, after it authorizes the request. The
// context carries that actor, so no layout input can choose who is editing.
export function createLayoutEditor({store,sourceAuthoring,retained,native=false,transaction}) {
  const runtime={store,sourceAuthoring,retained};
  return async function editLayout(action,input,ctx) {
    if(!object(input))fail(400,'Invalid layout request.');
    if(!native && !sourceAuthoring)fail(503,'Source authoring is unavailable.');
    if(action==='catalog'){
      if(!label(input.revisionId))fail(400,'Choose a revision.');
      const {state}=store.getRevision(input.revisionId);
      if(native)requireNativeLayout(state);
      else if(!state.source?.build?.outputId)fail(409,'Open a source-backed revision to edit furniture.');
      const assets=(state.catalog?.assets??[]).map(asset=>{
        const item=select(asset,['id','name','label','widthMm','depthMm','heightMm','offsetMm','format','sha256','placementEnvelope']);
        return item;
      });
      return {design:state.design,catalog:{schemaVersion:1,assets}};
    }
    if(native) {
      if(action!=='save')fail(404,'Unknown layout action.');
      return saveNativeLayout(store,input,ctx,transaction);
    }
    if(action==='review')return prepareLayout(runtime,input,ctx);
    if(action==='save')return saveLayout(runtime,input,ctx);
    fail(404,'Unknown layout action.');
  };
}

export const isLayoutSubject = subject => label(subject) && !isReviewerSubject(subject);

// The app shows these messages beside the draft that is still in the browser.
export async function layoutReply(edit) {
  try { return {status:200,value:await edit()}; }
  catch(error) { return {status:error.status??400,value:{error:error.message}}; }
}
