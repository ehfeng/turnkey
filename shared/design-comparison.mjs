// This function also runs in an opaque, sandboxed MCP App frame. The host
// supplies both previews with one tool result. Flipping never reads the network.
function connectComparison(rendererUrl) {
  const root=document.querySelector('main'), link=root.querySelector('a');
  const status=root.querySelector('[role=status]'), card=root.querySelector('article');
  const flip=card.querySelector('button'), frame=card.querySelector('figure'), fallback=card.querySelector('small');
  const labels=[...flip.querySelectorAll('span')];
  const tools=card.querySelector('footer'), exploreButton=tools.querySelector('.explore'), reset=tools.querySelector('.reset');
  let observer,openLinks=false,id=1,received=false,loading,controller;
  const {send,theme,loadViewer,show,compat}={
    send(body) {parent.postMessage({jsonrpc:'2.0',...body},'*');},
    theme(context) {
      if (context?.theme) document.documentElement.dataset.theme=context.theme;
    },
    loadViewer() {
      if (window.turnkeyMountComparisonStage) return window.turnkeyMountComparisonStage;
      if (!rendererUrl) return;
      // Only the server's public viewer code may load here. Neither the home
      // nor its URL is sent to the script host. Model data arrives over MCP.
      return loading ??= new Promise(resolve=>{
        const script=document.createElement('script');
        script.crossOrigin='anonymous';
        script.referrerPolicy='no-referrer';
        const timer=setTimeout(()=>resolve(),10000);
        script.onload=script.onerror=()=>{
          clearTimeout(timer);
          resolve(window.turnkeyMountComparisonStage);
        };
        script.src=rendererUrl;
        document.head.append(script);
      });
    },
    async show(result,metadata) {
      controller?.abort();
      controller=new AbortController();
      const {signal}=controller;
      const info=result?.comparison;
      card.hidden=!info;
      status.hidden=!!info;
      frame.replaceChildren();
      tools.hidden=true;
      reset.onclick=null;
      fallback.hidden=false;
      fallback.textContent='Room previews unavailable.';
      flip.disabled=true;
      flip.removeAttribute('aria-label');
      flip.onclick=null;
      if (!info) {
        status.textContent='Comparison unavailable. Check the tool response for details.';
        return;
      }
      card.querySelector('h1').textContent=info.roomName || 'Saved designs';
      card.querySelector('p').textContent=info.summary;
      const titles=['A · '+info.labelA,'B · '+info.labelB];
      labels.forEach((el,i)=>{
        el.textContent=titles[i];
        el.classList.remove('active');
      });
      link.hidden=true;
      link.removeAttribute('href');
      try {
        const url=new URL(result.viewerUrl);
        if (['http:','https:'].includes(url.protocol) && !url.username && !url.password) {
          link.href=url.href;
          link.hidden=false;
        }
      } catch { /* A missing or unusable viewer URL leaves the summary intact. */ }
      let selected=0,stage,images=[];
      const {display,still}={
        display() {
          flip.disabled=!stage && !images.length;
          labels.forEach((el,i)=>el.classList.toggle('active',!flip.disabled && selected===i));
          images.forEach((img,i)=>img.hidden=selected!==i);
          if (flip.disabled) return flip.removeAttribute('aria-label');
          flip.setAttribute('aria-label','Showing '+titles[selected]+'. Switch to '+titles[1-selected]);
        },
        async still() {
          if (signal.aborted) return;
          stage?.dispose();
          stage=null;
          tools.hidden=true;
          frame.replaceChildren();
          fallback.hidden=false;
          fallback.textContent='Room previews unavailable.';
          const data=metadata?.comparisonImages;
          if (Array.isArray(data) && data.length===2 && data.every(s=>typeof s==='string' && s)) {
            const pair=data.map((png,i)=>{
              const image=new Image();
              image.alt=titles[i]+' schematic';
              image.src='data:image/png;base64,'+png;
              return image;
            });
            try {
              await Promise.all(pair.map(image=>image.decode()));
              if (signal.aborted) return;
              images=pair;
              frame.append(...images);
              fallback.textContent='Static preview';
            } catch { /* Keep the summary and link if either PNG is blocked. */ }
          }
          display();
        },
      };
      flip.onclick=async()=>{
        selected=1-selected;
        if (stage) {
          try { await stage.select(selected); }
          catch { return still(); }
        }
        if (!signal.aborted) display();
      };
      const states=metadata?.comparisonScene;
      if (!Array.isArray(states) || states.length!==2) return still();
      fallback.textContent='Loading 3D…';
      try {
        const mount=await loadViewer();
        if (signal.aborted) return;
        if (!mount) return still();
        const viewport=document.createElement('div');
        viewport.className='viewport';
        frame.append(viewport);
        const room=info.roomId ? states[0].model.rooms[0].id : undefined;
        stage=await mount(viewport,states,room,{signal,exploreButton});
        if (signal.aborted) return;
        viewport.addEventListener('webglcontextlost',still,{capture:true,once:true,signal});
        reset.onclick=()=>stage.reset();
        tools.hidden=false;
        fallback.hidden=!states.some(state=>state.design.instances.length);
        fallback.textContent='Furniture shown as measured boxes.';
        display();
      } catch { return still(); }
    },
    // Older ChatGPT hosts expose output and widget-only metadata separately.
    // https://developers.openai.com/plugins/reference
    compat(globals) {
      if (received || !globals) return;
      theme(globals);
      if (!globals.toolOutput && !globals.toolResponseMetadata) return;
      const metadata=globals.toolResponseMetadata ?? window.openai?.toolResponseMetadata;
      const envelope=metadata?.mcp_tool_result ?? metadata?.call_tool_result;
      const output=globals.toolOutput ?? envelope?.structuredContent ?? window.openai?.toolOutput;
      if (output) show(output,envelope?._meta ?? metadata);
    },
  };
  // https://apps.extensions.modelcontextprotocol.io/api/interfaces/app.McpUiOpenLinkRequest.html
  link.onclick=event=>{
    if (openLinks) {
      event.preventDefault();
      send({id:++id,method:'ui/open-link',params:{url:link.href}});
    } else if (window.openai?.openExternal) {
      event.preventDefault();
      window.openai.openExternal({href:link.href,redirectUrl:false});
    }
  };
  window.addEventListener('message',event=>{
    const msg=event.data;
    if (event.source!==parent || msg?.jsonrpc!=='2.0') return;
    if (msg.id===1 && msg.result && !observer) {
      theme(msg.result.hostContext);
      openLinks=!!msg.result.hostCapabilities?.openLinks;
      send({method:'ui/notifications/initialized',params:{}});
      observer=new ResizeObserver(()=>send({method:'ui/notifications/size-changed',
        params:{height:Math.ceil(root.getBoundingClientRect().height)}}));
      observer.observe(root);
    }
    if (msg.method==='ui/notifications/host-context-changed') theme(msg.params);
    if (msg.method==='ui/notifications/tool-result') {
      received=true;
      show(msg.params?.structuredContent,msg.params?._meta);
    }
    if (msg.method==='ui/resource-teardown') {
      controller?.abort();
      observer?.disconnect();
      send({id:msg.id,result:{}});
    }
  });
  compat(window.openai);
  window.addEventListener('openai:set_globals',event=>compat(event.detail?.globals));
  send({id:1,method:'ui/initialize',params:{appInfo:{name:'Turnkey',version:'1.0.0'},
    protocolVersion:'2026-01-26',appCapabilities:{}}});
}

export function designComparisonHtml(rendererUrl) {
  return `<!doctype html><html lang="en">
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Compare saved designs</title>
<style>
  :root {--paper:#fffdf9;--ink:#231f1b;--muted:#645e55;--line:#ded8ce;--link:#9d3c20}
  :root[data-theme=dark] {--paper:#252422;--ink:#fffaf1;--muted:#d6d0c6;--line:#5b574e;--link:#ffb18e}
  body {margin:0;background:var(--paper);color:var(--ink);font:14px/1.4 system-ui,sans-serif}
  main {padding:clamp(12px,3vw,18px);overflow-wrap:anywhere}
  header {display:flex;align-items:baseline;justify-content:space-between;gap:4px 12px;flex-wrap:wrap}
  h1 {margin:0;font-size:16px;letter-spacing:-.02em;font-weight:600}
  a {font-size:13px;color:var(--link);text-underline-offset:3px;white-space:nowrap}
  a:focus-visible,button:focus-visible {outline:2px solid var(--link);outline-offset:3px}
  p {margin:10px 0 0}
  small {color:var(--muted)}
  [hidden] {display:none!important}
  article>button {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));padding:0;margin:12px 0 0;
    background:none;width:100%;border:1px solid var(--line);border-radius:5px;color:var(--ink);
    font:500 13px/1.35 system-ui,sans-serif;overflow:hidden;cursor:pointer}
  button:disabled {cursor:default;opacity:1;border-width:1px 0;border-radius:0;text-align:left}
  button:disabled span {padding-left:0;border:0}
  article>button span {padding:8px;display:grid;align-items:center;min-height:28px;overflow-wrap:anywhere}
  article>button span+span {border-left:1px solid var(--line)}
  .active {background:#af4221;color:#fffdf9}
  figure {margin:10px 0 0;border-radius:5px;background:#fbfaf6}
  figure:empty {display:none}
  .viewport {position:relative;height:clamp(245px, 60vw,400px);overflow:hidden;border-radius:inherit}
  .viewport canvas {display:block;width:100%;height:100%;cursor:grab;touch-action:none}
  .viewport canvas:active {cursor:grabbing}
  .viewport canvas:focus-visible {outline:2px solid var(--link);outline-offset:-3px}
  footer {display:flex;gap:12px;align-items:center;justify-content:space-between;color:var(--muted);font-size:13px;margin:8px 0}
  footer button {background:none;border:0;padding:10px 0;color:var(--link);font:inherit;white-space:nowrap;cursor:pointer}
  .explore {min-width:96px;border:1px solid var(--line);border-radius:5px;color:var(--ink);font-weight:600;padding:9px 12px}
  .explore[data-active] {color:#fffdf9;background:#af4221;border-color:transparent}
  .explore:not([data-active])+span {visibility:hidden}
  @media(max-width:500px){footer span.details {display:none}}
  @media(max-width:355px){.explore+span {display:none}}
  @media(pointer:coarse){footer button{min-height:44px}}
  img:not([hidden]) {display:block;width:100%;max-height:320px;object-fit:contain;border-radius:inherit}
</style>
<main>
  <div role="status">Loading saved designs…</div>
  <article hidden>
    <header><h1></h1><a hidden target="_blank" rel="noopener noreferrer">Open in Turnkey ↗</a></header>
    <button type="button" disabled><span></span><span></span></button>
    <figure aria-live="polite"></figure>
    <footer hidden>
      <button class="explore" type="button">Explore 3D</button>
      <span>Drag to rotate<span class="details"> · Scroll or pinch to zoom</span></span>
      <button class="reset" type="button">Reset view</button>
    </footer>
    <small>Room previews unavailable.</small>
    <p></p>
  </article>
</main>
<script>(${connectComparison.toString()})(${JSON.stringify(rendererUrl ?? null).replaceAll('<','\\u003c')});</script></html>`;
}
