// Serialized into the sandboxed MCP App. Home data only arrives with an
// authorized tool result. The renderer URL is supplied by the server.
function connectComparison(rendererUrl) {
  const root=document.querySelector('main'), link=root.querySelector('a');
  const status=root.querySelector('[role=status]'), card=root.querySelector('article');
  const flip=card.querySelector('.switch'), labels=[...flip.children];
  const photos=card.querySelector('.photos'), expand=card.querySelector('.expand');
  const viewport=card.querySelector('.viewport'), fallback=card.querySelector('small');
  const tools=card.querySelector('footer'), reset=tools.querySelector('button');
  let observer,openLinks=false,id=1,received=false,loading,controller,current;
  let expanded=false,modes,pending,legacyResult;
  const {send,context,canExpand,requestExpansion,loadViewer,show,compat}={
    send(body) {parent.postMessage({jsonrpc:'2.0',...body},'*');},
    context(patch) {
      if (!patch) return;
      if (patch.theme) document.documentElement.dataset.theme=patch.theme;
      if (patch.safeAreaInsets) {
        for (const edge of ['top','bottom','left','right']) {
          const inset=patch.safeAreaInsets[edge];
          root.style.setProperty('--'+edge,Number.isFinite(inset)?inset+'px':'0px');
        }
      }
      // Keep the camera and reset control above a floating chat composer.
      // https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#occluding-rects
      const rects=patch['openai/occludingRects'];
      if (Array.isArray(rects)) {
        const top=Math.min(...rects.filter(r=>r?.height>0 && r.width>0 && r.y>0).map(r=>r.y));
        if (Number.isFinite(top)) root.style.setProperty('--composer-top',top+'px');
        else root.style.removeProperty('--composer-top');
      }
      if (Array.isArray(patch.availableDisplayModes)) modes=patch.availableDisplayModes;
      if (patch.displayMode) {
        const next=patch.displayMode==='fullscreen';
        if (next!==expanded) {
          expanded=next;
          pending=undefined;
          current?.changeMode();
          return;
        }
      }
      current?.display();
    },
    canExpand() {
      return modes ? modes.includes('fullscreen') : typeof window.openai?.requestDisplayMode==='function';
    },
    // Ask on the user's gesture. The host chooses a side panel or fullscreen.
    // A refusal must never turn the chat itself into an interactive canvas.
    async requestExpansion() {
      const request=pending=++id;
      if (modes) return send({id:request,method:'ui/request-display-mode',params:{mode:'fullscreen'}});
      try {
        const result=await window.openai.requestDisplayMode({mode:'fullscreen'});
        // Legacy hosts may report the new mode only via openai:set_globals.
        if (pending!==request || !result?.mode) return;
        if (result.mode==='fullscreen') context({displayMode:result.mode});
        else current?.declined();
      } catch { if (pending===request) current?.declined(); }
    },
    loadViewer() {
      if (window.turnkeyRenderComparisonStills || !rendererUrl) return;
      return loading ??= new Promise(resolve=>{
        const script=document.createElement('script');
        script.crossOrigin='anonymous';
        script.referrerPolicy='no-referrer';
        const timer=setTimeout(resolve,10000);
        script.onload=script.onerror=()=>{
          clearTimeout(timer);
          resolve();
        };
        script.src=rendererUrl;
        document.head.append(script);
      });
    },
    async show(result,metadata) {
      controller?.abort();
      controller=new AbortController();
      const {signal}=controller;
      current=pending=undefined;
      const info=result?.comparison;
      card.hidden=!info;
      status.hidden=!!info;
      photos.replaceChildren();
      viewport.replaceChildren();
      root.removeAttribute('data-live');
      tools.hidden=expand.hidden=viewport.hidden=true;
      flip.onclick=expand.onclick=reset.onclick=null;
      flip.disabled=true;
      flip.removeAttribute('aria-label');
      fallback.hidden=false;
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
      let url;
      try {
        const base=new URL(result.viewerUrl);
        if (['http:','https:'].includes(base.protocol) && !base.username && !base.password) {
          url=base;
          link.href=url.href;
          link.hidden=false;
        }
      } catch { /* A missing viewer URL still allows a local comparison. */ }

      const states=metadata?.comparisonScene;
      const room=info.roomId ? states?.[0]?.model?.rooms?.[0]?.id : undefined;
      let selected=0,pair,stage,session,failed=false;
      const view=current={
        updateLink() {
          if (!url) return;
          const target=new URL(url);
          if (selected) target.searchParams.set('side','b');
          const pose=stage?.readPose() ?? pair?.pose;
          if (pose) target.searchParams.set('camera',JSON.stringify(pose));
          link.href=target.href;
        },
        display() {
          flip.disabled=!pair || !!session && !stage;
          labels.forEach((el,i)=>el.classList.toggle('active',!!pair && selected===i));
          if (pair) {
            pair.images.forEach((img,i)=>img.hidden=selected!==i);
            flip.setAttribute('aria-label','Showing '+titles[selected]+'. Switch to '+titles[1-selected]);
          }
          photos.hidden=!!session;
          expand.hidden=!pair || !!session || !(url || view.expandable());
          expand.setAttribute('aria-label','View in 3D · '+titles[selected]);
          view.updateLink();
        },
        expandable() {
          return !expanded && !failed && pair?.pose && canExpand();
        },
        declined() {
          pending=undefined;
          fallback.hidden=false;
          fallback.textContent=url ? 'Couldn’t expand here. Use Open in Turnkey.' : 'Couldn’t expand this comparison.';
        },
        async decode(sources,pose) {
          const images=sources.map((src,i)=>{
            const image=new Image();
            image.alt=titles[i]+(pose?' rendered view':' schematic');
            image.draggable=false;
            image.src=src;
            return image;
          });
          await Promise.all(images.map(image=>image.decode()));
          if (signal.aborted || session) return;
          pair={images,pose};
          photos.replaceChildren(...images);
          fallback.hidden=!!pose && !states.some(state=>state.design.instances.length);
          fallback.textContent=pose ? 'Furniture shown as measured boxes.' : 'Schematic preview';
          view.display();
        },
        async render(pose) {
          const stills=await window.turnkeyRenderComparisonStills(states,room,{signal,pose});
          if (!signal.aborted) await view.decode(stills.images,stills.pose);
        },
        close() {
          session?.abort();
          session=null;
          stage=null;
          reset.onclick=null;
          viewport.hidden=tools.hidden=true;
          root.removeAttribute('data-live');
          view.display();
        },
        lost() {
          if (signal.aborted) return;
          failed=true;
          view.close();
          fallback.hidden=false;
          fallback.textContent='Interactive view unavailable. Showing the saved previews.';
        },
        async changeMode() {
          if (!expanded) {
            // The host may move a panel while someone is typing in chat.
            const restoreFocus=document.hasFocus();
            const pose=stage?.readPose();
            view.close();
            if (restoreFocus && !expand.hidden) expand.focus({preventScroll:true});
            if (pose && JSON.stringify(pose)!==JSON.stringify(pair?.pose)) {
              // Keep the previous pair clickable while the new angle renders.
              try { await view.render(pose); } catch { /* Keep both original views. */ }
            }
            return;
          }
          if (!pair?.pose || failed || session) return view.display();
          const mount=session=new AbortController();
          signal.addEventListener('abort',()=>mount.abort(),{once:true,signal:mount.signal});
          root.setAttribute('data-live','');
          fallback.hidden=!states.some(state=>state.design.instances.length);
          fallback.textContent='Furniture shown as measured boxes.';
          view.display();
          viewport.hidden=tools.hidden=false;
          try {
            const viewer=await window.turnkeyMountComparisonStage(viewport,states,room,
              {signal:mount.signal,selected,pose:pair.pose});
            if (mount.signal.aborted) return;
            stage=viewer;
            stage.canvas.addEventListener('webglcontextlost',view.lost,{once:true,signal:mount.signal});
            stage.onFrame(view.updateLink);
            reset.onclick=()=>stage.reset();
            view.display();
            if (document.hasFocus()) stage.canvas.focus({preventScroll:true});
          } catch {
            if (!mount.signal.aborted) view.lost();
          }
        },
      };
      flip.onclick=async()=>{
        selected=1-selected;
        const active=stage;
        if (active) {
          try { await active.select(selected); }
          catch { if (active===stage) view.lost(); }
        }
        if (!signal.aborted) view.display();
      };
      expand.onclick=()=>view.expandable() ? requestExpansion() : link.click();
      fallback.textContent='Loading previews…';
      if (Array.isArray(states) && states.length===2) {
        try {
          await loadViewer();
          if (signal.aborted) return;
          if (window.turnkeyRenderComparisonStills && window.turnkeyMountComparisonStage) {
            await view.render();
            if (!signal.aborted && expanded) await view.changeMode();
            return;
          }
        } catch { /* Try both schematics if WebGL or the renderer is unavailable. */ }
      }
      if (signal.aborted) return;
      const data=metadata?.comparisonImages;
      if (Array.isArray(data) && data.length===2 && data.every(s=>typeof s==='string' && s)) {
        try { return await view.decode(data.map(png=>'data:image/png;base64,'+png)); }
        catch { /* Leave the summary and private link available. */ }
      }
      if (!signal.aborted) fallback.textContent='Room previews unavailable.';
    },
    // Older ChatGPT hosts expose output and widget-only metadata separately.
    // https://developers.openai.com/plugins/reference
    compat(globals) {
      if (!globals) return;
      context(globals);
      if (received || !globals.toolOutput && !globals.toolResponseMetadata) return;
      const metadata=globals.toolResponseMetadata ?? window.openai?.toolResponseMetadata;
      const envelope=metadata?.mcp_tool_result ?? metadata?.call_tool_result;
      const output=globals.toolOutput ?? envelope?.structuredContent ?? window.openai?.toolOutput;
      if (!output) return;
      // A legacy host can repeat the whole result on every mode change.
      // Only new comparison data should replace the current side and camera.
      const meta=envelope?._meta ?? metadata;
      const snapshot=JSON.stringify([output.fromRevisionId,output.toRevisionId,output.comparison,
        output.viewerUrl,meta?.comparisonScene,meta?.comparisonImages]);
      if (snapshot===legacyResult) return;
      legacyResult=snapshot;
      show(output,meta);
    },
  };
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
      context(msg.result.hostContext);
      openLinks=!!msg.result.hostCapabilities?.openLinks;
      send({method:'ui/notifications/initialized',params:{}});
      observer=new ResizeObserver(()=>{
        if (!expanded) send({method:'ui/notifications/size-changed',params:{height:Math.ceil(root.getBoundingClientRect().height)}});
      });
      observer.observe(root);
    }
    if (pending && msg.id===pending && (msg.result || msg.error)) {
      pending=undefined;
      if (msg.result?.mode==='fullscreen') context({displayMode:'fullscreen'});
      else current?.declined();
    }
    if (msg.method==='ui/notifications/host-context-changed') context(msg.params);
    if (msg.method==='ui/notifications/tool-result') {
      received=true;
      legacyResult=undefined;
      show(msg.params?.structuredContent,msg.params?._meta);
    }
    if (msg.method==='ui/resource-teardown') {
      controller?.abort();
      current=pending=undefined;
      observer?.disconnect();
      send({id:msg.id,result:{}});
    }
  });
  compat(window.openai);
  window.addEventListener('openai:set_globals',event=>compat(event.detail?.globals));
  send({id:1,method:'ui/initialize',params:{appInfo:{name:'Turnkey',version:'1.0.0'},
    protocolVersion:'2026-01-26',appCapabilities:{availableDisplayModes:['inline','fullscreen']}}});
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
  .switch {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));padding:0;margin:12px 0 0;
    background:none;width:100%;border:1px solid var(--line);border-radius:5px;color:var(--ink);
    font:500 13px/1.35 system-ui,sans-serif;overflow:hidden;cursor:pointer}
  .switch:disabled {cursor:default;opacity:1;border-width:1px 0;border-radius:0;text-align:left}
  .switch:disabled span {padding-left:0;border:0}
  .switch span {padding:8px;display:grid;align-items:center;min-height:28px;overflow-wrap:anywhere}
  .switch span+span {border-left:1px solid var(--line)}
  .active {background:#af4221;color:#fffdf9}
  figure {position:relative;margin:12px 0 0;border-radius:7px;overflow:hidden;background:#f3ede1}
  .photos:empty {display:none}
  img {display:block;width:100%;height:auto;max-height:390px;object-fit:contain}
  .expand {position:absolute;inset:0;width:100%;height:100%;background:none;border:0;padding:0;cursor:zoom-in}
  .expand:focus-visible {outline-offset:-3px}
  .expand span {position:absolute;top:10px;right:10px;display:flex;align-items:center;gap:6px;
    padding:6px 9px;background:var(--paper);color:var(--ink);font:600 13px/1.4 system-ui,sans-serif;
    border-radius:6px;border:1px solid var(--line)}
  .expand:hover span,.expand:focus-visible span {color:var(--link);border-color:currentColor}
  small {display:block;margin-top:8px}
  [data-live] {box-sizing:border-box;height:min(100dvh,var(--composer-top,100dvh));padding-top:calc(12px + var(--top,0px));
    padding-bottom:calc(12px + var(--bottom,0px));padding-left:calc(12px + var(--left,0px));padding-right:calc(12px + var(--right,0px))}
  [data-live] article {height:100%;display:flex;flex-direction:column}
  [data-live] .switch {order:1;flex:none}
  [data-live] figure {order:2;flex:1;min-height:145px}
  [data-live] footer {order:3}
  [data-live] small {order:4;margin:0}
  [data-live] p {display:none}
  .viewport {position:absolute;inset:0}
  .viewport canvas {display:block;width:100%;height:100%;cursor:grab;touch-action:none}
  .viewport canvas:active {cursor:grabbing}
  .viewport canvas:focus-visible {outline:2px solid var(--link);outline-offset:-3px}
  footer {display:flex;gap:12px;align-items:center;justify-content:space-between;color:var(--muted);font-size:13px}
  footer button {background:none;border:0;padding:12px 0;color:var(--link);font:inherit;white-space:nowrap;cursor:pointer}
  @media(max-width:410px){footer .details {display:none}}
  @media(pointer:coarse){footer button{min-height:44px}}
</style>
<main>
  <div role="status">Loading saved designs…</div>
  <article hidden>
    <header><h1></h1><a hidden target="_blank" rel="noopener noreferrer">Open in Turnkey ↗</a></header>
    <figure aria-live="polite">
      <div class="photos"></div>
      <button class="expand" type="button" hidden aria-label="View in 3D">
        <span>3D <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2H14v4.5M14 2 9 7M6.5 14H2V9.5M2 14l5-5"/></svg></span>
      </button>
      <div class="viewport" hidden></div>
    </figure>
    <button class="switch" type="button" disabled><span></span><span></span></button>
    <footer hidden>
      <span>Drag to rotate<span class="details"> · Scroll or pinch to zoom</span></span>
      <button type="button">Reset view</button>
    </footer>
    <small>Room previews unavailable.</small>
    <p></p>
  </article>
</main>
<script>(${connectComparison.toString()})(${JSON.stringify(rendererUrl ?? null).replaceAll('<','\\u003c')});</script></html>`;
}
