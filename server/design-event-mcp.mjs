import {designRequestEventActions} from './design-request-events.mjs';
import {validateToolArguments} from './project-api.mjs';

const descriptions = {
  'design_request.submitted':'A contributor submitted a design request or revised an existing submission.',
  'design_request.reviewed':'Someone commented on a design request, requested changes or closed it.',
  'design_request.merged':'The owner merged a reviewed design request into the accepted design.',
};
const identifier = {type:'string', minLength:1, maxLength:256};
const object = (properties,required=Object.keys(properties)) => ({type:'object',properties,required,additionalProperties:false});
const filters = projectId => object({
  projectId:{...identifier, ...(projectId && {const:projectId}), description:'Project ID from the shared design link.'},
  requestId:{...identifier, description:'Limit updates to one visible design request.'},
}, ['projectId']);

function eventDefinitions(projectId, delivery) {
  return Object.entries(designRequestEventActions).map(([name,actions])=>({
    name, delivery, description:descriptions[name]+' Owners see all requests. Contributors see their own. Read details with get_design_request.',
    inputSchema:filters(projectId),
    payloadSchema:object({
      projectId:identifier, requestId:identifier, version:{type:'integer',minimum:1},
      status:{type:'string',enum:['open','changes_requested','closed','merged']},
      action:{type:'string',enum:actions},
    }),
  }));
}

export function eventError(rpcCode,message,data) {
  return Object.assign(new Error(message),{rpcCode,data});
}
export const forbidden = () => eventError(-32024,'Design request events are unavailable for this account or selection.');

// Account discovery never enumerates protected project IDs. The coordinator
// checks the selected project again before opening a stream or sending a POST.
export function designEventEndpoint({projectId,origins=[],bind,invoke}) {
  const webhook=origins.length>0;
  return {
    webhook,
    list({legacy}) {
      return {events:eventDefinitions(projectId,[...(!legacy ? ['push'] : []), ...(webhook ? ['webhook'] : [])])};
    },
    async call({request,grant,legacy,method,params,id}) {
      if (!Object.hasOwn(designRequestEventActions,params.name)) throw eventError(-32023,'Unknown event.',{kind:'event'});
      if (method==='events/poll' || (!webhook && method!=='events/stream'))
        throw eventError(-32026,'Unsupported delivery mode.',{feature:'deliveryMode',value:method==='events/poll'?'poll':'webhook'});
      try {
        validateToolArguments(params.arguments,filters(projectId));
      } catch {
        throw eventError(-32602,'Supply a projectId and optionally a requestId for this event.');
      }
      // The account app may allow fewer receivers than the project. The
      // coordinator also checks its own list before every outbound request.
      if (method==='events/subscribe') {
        const url=params.delivery?.url;
        if (typeof url!=='string' || !URL.canParse(url) || !origins.includes(new URL(url).origin))
          throw eventError(-32602,'Invalid webhook subscription parameters.');
      }
      const {cursor,maxAgeMs,heartbeatMs} = params;
      if (cursor!=null && (typeof cursor!=='string' || !cursor || cursor.length>1024) ||
          maxAgeMs!==undefined && (!Number.isSafeInteger(maxAgeMs) || maxAgeMs<0) ||
          heartbeatMs!==undefined && (!Number.isSafeInteger(heartbeatMs) || heartbeatMs<1) ||
          method==='events/stream' && Object.keys(params).some(k=>!['name','arguments','_meta','cursor','maxAgeMs','heartbeatMs'].includes(k)))
        throw eventError(-32602,'Invalid cursor, replay window or stream options.');
      const identity=await bind(request.headers.get('Authorization'),params.arguments.projectId);
      if (!identity || identity.subject!==grant.actor?.id) throw forbidden();
      const response=await invoke({identity,legacy,method,params,id},request.signal);
      // Typed errors do not survive a private Worker RPC as exceptions.
      if (response?.error) throw eventError(response.error.code,response.error.message,response.error.data);
      return response;
    },
  };
}
