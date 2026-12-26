import {DesignError} from '../shared/design.mjs';
import {isReviewerHomeId} from '../shared/reviewer.mjs';

// Only the coordinator supplies a project ID. Directory membership and consent
// are checked there again, including the grant generation on every delivery.
export function createProjectWorkHistory({store,env,schedule}) {
  if (!env.HOME_DIRECTORY || !env.HOME_OBJECT || isReviewerHomeId(store.projectId)) return;
  const unavailable = () => new DesignError(503,'work_history_unavailable',
    'Work history is unavailable. Retry the same request with its original operationId.');
  async function request(action,input) {
    let result;
    try {
      const directory=env.HOME_DIRECTORY.get(env.HOME_DIRECTORY.idFromName(env.HOME_OBJECT));
      result=await directory.workHistory(store.projectId,action,input);
    } catch { throw unavailable(); }
    if (!result) throw unavailable();
    if (result.error) {
      const {status,code,message}=result.error;
      throw new DesignError(status,code,message,{documentationTopic:'work_history'});
    }
    return result;
  }

  async function arm(delay=1000) {
    if (!store.hasPendingPermitWork()) return;
    try { await schedule(Date.now()+delay); }
    catch { throw unavailable(); }
  }

  async function status(subject) {
    const settings=await request('status',{subject});
    store.setPermitSharing(settings);
    await arm();
    return settings;
  }

  return {
    projectId:store.projectId,
    status,
    async configure(subject,input) {
      try {
        const receipt=await request('configure',{...input,subject});
        // A replay can return an old receipt. Always mirror current consent.
        await status(subject);
        return receipt;
      } catch (error) {
        if (error.status===503) {
          store.requestPermitSync();
          await arm();
        }
        throw error;
      }
    },
    estimate:(subject,input)=>request('estimate',{...input,subject}),
    schedule:arm,
    async dispatch() {
      // A late acknowledgement must never remove a newer case update. A
      // permanent rejection (e.g. revoked consent) also finishes this attempt.
      if (!store.hasPendingPermitWork()) return;
      let delay=1000;
      try {
        // Archival or a change of owner can revoke consent outside this
        // coordinator. Check before sending even the first projection.
        const current=await request('deliveryStatus',{});
        store.setPermitSharing(current);
        for (const row of store.pendingPermitContributions()) {
          if (!current.enabled || row.consentVersion!==current.version) break;
          const result=await request('publish',row);
          if (typeof result.accepted!=='boolean') throw unavailable();
          store.acknowledgePermitContribution(row);
        }
      } catch {
        delay=60_000;
      }
      await arm(delay);
    },
  };
}
