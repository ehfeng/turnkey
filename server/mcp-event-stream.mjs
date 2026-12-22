const utf8 = new TextEncoder();

// Each POST reads from the durable log in its own request context. A writer
// only wakes pending readers, never buffers events or writes another response.
export function createEventStreams({log, authorize}) {
  const waiting = new Set();
  function notify() {
    for (const wake of waiting) wake();
  }

  function open({identity, id, params, after, truncated, signal}) {
    const heartbeatMs = Math.max(1000, Math.min(30_000, params.heartbeatMs ?? 30_000));
    const _meta = {'io.modelcontextprotocol/subscriptionId':id};
    let controller, wake, deadline, stopped = false, retry = false;
    function send(message) {
      controller.enqueue(utf8.encode('data: ' + JSON.stringify({jsonrpc:'2.0', ...message}) + '\n\n'));
      deadline = Date.now() + heartbeatMs;
    }
    function notice(kind, fields) {
      send({method:'notifications/events/'+kind, params:{...fields, _meta}});
    }
    function stop() {
      stopped = true;
      signal?.removeEventListener('abort', abort);
      wake?.();
    }
    function abort() {
      if (stopped) return;
      stop();
      controller.close();
    }
    function terminate() {
      notice('terminated', {error:{code:-32024, message:'Forbidden', data:{reason:'Access revoked'}}});
      send({id, result:{resultType:'complete', _meta}});
      abort();
    }
    async function wait(ms) {
      let timer;
      try {
        await new Promise(resolve => {
          wake = resolve;
          waiting.add(wake);
          timer = setTimeout(wake, ms);
        });
      } finally {
        clearTimeout(timer);
        waiting.delete(wake);
        wake = undefined;
      }
    }

    const body = new ReadableStream({
      start(target) {
        controller = target;
        if (signal?.aborted) return abort();
        signal?.addEventListener('abort', abort, {once:true});
        notice('active', {cursor:log.cursor(after), truncated, heartbeatMs});
      },
      async pull() {
        // Deliver one occurrence per pull. While a client is slow the only
        // retained position is its last cursor, and a retry resumes from it.
        if (retry) {
          await wait(Math.max(0, deadline - Date.now()));
          retry = false;
        }
        while (!stopped) {
          try {
            const access = await authorize(identity);
            if (stopped) return;
            if (!access || access.subject !== identity.subject) return terminate();
            const [event] = log.read({...access, name:params.name, requestId:params.arguments.requestId, after, limit:1});
            if (event) {
              const {ordinal, ...payload} = event;
              notice('event', {...payload, cursor:log.cursor(ordinal)});
              after = ordinal;
              return;
            }
            const remaining = deadline - Date.now();
            if (remaining <= 0) return notice('heartbeat', {cursor:log.cursor(after)});
            await wait(remaining);
          } catch (error) {
            if (stopped) return;
            if ([401, 403, 404].includes(error.status)) return terminate();
            retry = true;
            return notice('error', {error:{code:-32603, message:'UpstreamError'}});
          }
        }
      },
      cancel:stop,
    }, {highWaterMark:0});
    return new Response(body, {headers:{'Content-Type':'text/event-stream', 'Cache-Control':'no-store, no-transform'}});
  }

  return {open, notify};
}
