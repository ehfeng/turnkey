import {designOwner} from './design-request-tools.mjs';
import {designEventEndpoint,eventError,forbidden} from './design-event-mcp.mjs';
import {createEventStreams} from './mcp-event-stream.mjs';
import {createEventWebhooks} from './mcp-event-webhooks.mjs';

// One delivery engine per protected project. Both the browser and the MCP
// tools use the same transaction and wake the same consumers after commit.
export function designEventDelivery({projectId,env,sql,log,schedule,send}) {
  const directory=()=>env.HOME_DIRECTORY.get(env.HOME_DIRECTORY.idFromName(env.HOME_OBJECT));
  const binding=env.MCP_EVENT_WEBHOOK_ORIGINS ?? [];
  const origins=typeof binding==='string' ? JSON.parse(binding) : binding;
  async function authorize(identity) {
    const grant=await directory().eventAccess(identity,projectId);
    if (!grant) return null;
    const owner=grant.member && identity.subject===designOwner(env,projectId);
    // A contributor watch must never expand if the user becomes the owner.
    if (identity.owner && !owner) return null;
    return {subject:identity.subject,owner:identity.owner ?? owner};
  }
  const streams=createEventStreams({log,authorize});
  const webhooks=createEventWebhooks({sql,projectId,origins,send,schedule,authorize,
    read:log.read,latest:log.latest,encode:log.cursor});

  async function invoke({identity,legacy,method,params,id},signal) {
    if (params.arguments.projectId!==projectId) throw forbidden();
    const access=await authorize(identity);
    if (!access) throw forbidden();
    const filter={...access,name:params.name,requestId:params.arguments.requestId};
    identity={...identity,owner:access.owner};
    // The ChatGPT draft uses a different webhook message ID convention even
    // on MCP 2026-07-28. A client declaring the beta gets beta semantics.
    const beta=params._meta?.['io.modelcontextprotocol/clientCapabilities']?.extensions?.['io.modelcontextprotocol/events'];
    const draft=legacy || (identity.chatgpt && !beta);
    if (method==='events/unsubscribe') return webhooks.unsubscribe({identity,params,legacy:draft});
    let position;
    try {
      const ordinal=params.cursor==null ? log.latest(filter) : log.ordinal(params.cursor);
      position=log.resolve({...filter,after:ordinal ?? log.latest(filter),maxAgeMs:params.cursor==null ? undefined : params.maxAgeMs});
      if (ordinal===undefined) position.truncated=true;
    } catch (error) {
      if ([401,403,404].includes(error.status)) throw forbidden();
      throw error;
    }
    if (method==='events/stream') return streams.open({identity,params,id,signal,...position});
    if (method!=='events/subscribe' || !origins.length)
      throw eventError(-32026,'Webhook delivery is unavailable.',{feature:'deliveryMode',value:'webhook'});
    return webhooks.subscribe({identity,params,...position,legacy:draft});
  }
  const endpoint=designEventEndpoint({projectId,origins,invoke,
    bind:authorization=>directory().bindEventGrant(authorization,projectId,false)});
  function notify() {
    streams.notify();
    return schedule(webhooks.nextDeadline());
  }
  return {endpoint,invoke,webhooks,notify};
}
