// This function also runs in an opaque, sandboxed MCP App frame. The host
// supplies both previews with one tool result. Flipping never reads the network.
function connectComparison() {
  const root=document.querySelector('main'), link=root.querySelector('a');
  const status=root.querySelector('[role=status]'), card=root.querySelector('article');
  const flip=card.querySelector('button'), frame=card.querySelector('figure'), fallback=card.querySelector('small');
  const labels=[...flip.querySelectorAll('span')];
  let observer,openLinks=false,id=1,generation=0,received=false;
  const {send,theme,show,compat}={
    send(body) {parent.postMessage({jsonrpc:'2.0',...body},'*');},
    theme(context) {
      if (context?.theme) document.documentElement.dataset.theme=context.theme;
    },
    async show(result,metadata) {
      const version=++generation;
      const info=result?.comparison;
      card.hidden=!info;
      status.hidden=!!info;
      frame.replaceChildren();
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
      const data=metadata?.comparisonImages;
      fallback.hidden=Array.isArray(data) && data.length===2 && data.every(s=>typeof s==='string' && s);
      if (!fallback.hidden) return;
      const images=data.map((png,i)=>{
        const image=new Image();
        image.alt=titles[i]+' schematic';
        image.src='data:image/png;base64,'+png;
        return image;
      });
      // If a client strips or blocks either PNG, keep both labels, summary
      // and the deep link. Don't mix a late preview with newer labels.
      try {await Promise.all(images.map(image=>image.decode()));}
      catch {
        if (version===generation) fallback.hidden=false;
        return;
      }
      if (version!==generation) return;
      let selected=0;
      const {display}={
        display() {
          labels.forEach((el,i)=>el.classList.toggle('active',selected===i));
          images.forEach((img,i)=>img.hidden=selected!==i);
          flip.setAttribute('aria-label','Showing '+titles[selected]+'. Switch to '+titles[1-selected]);
        },
      };
      display();
      frame.append(...images);
      flip.disabled=false;
      flip.onclick=()=>{selected=1-selected;display();};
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
      observer?.disconnect();
      send({id:msg.id,result:{}});
    }
  });
  compat(window.openai);
  window.addEventListener('openai:set_globals',event=>compat(event.detail?.globals));
  send({id:1,method:'ui/initialize',params:{appInfo:{name:'Turnkey',version:'1.0.0'},
    protocolVersion:'2026-01-26',appCapabilities:{}}});
}

export function designComparisonHtml() {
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
  button {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));padding:0;margin:12px 0 0;
    background:none;width:100%;border:1px solid var(--line);border-radius:5px;color:var(--ink);
    font:500 13px/1.35 system-ui,sans-serif;overflow:hidden;cursor:pointer}
  button:disabled {cursor:default;opacity:1;border-width:1px 0;border-radius:0;text-align:left}
  button:disabled span {padding-left:0;border:0}
  span {padding:8px;display:grid;align-items:center;min-height:28px;overflow-wrap:anywhere}
  span+span {border-left:1px solid var(--line)}
  .active {background:#af4221;color:#fffdf9}
  figure {margin:10px 0 0;border-radius:5px;background:#fbfaf6}
  figure:empty {display:none}
  img:not([hidden]) {display:block;width:100%;max-height:320px;object-fit:contain;border-radius:inherit}
</style>
<main>
  <div role="status">Loading saved designs…</div>
  <article hidden>
    <header><h1></h1><a hidden target="_blank" rel="noopener noreferrer">Open in Turnkey ↗</a></header>
    <button type="button" disabled><span></span><span></span></button>
    <figure aria-live="polite"></figure>
    <p></p>
    <small>Room previews unavailable.</small>
  </article>
</main>
<script>(${connectComparison.toString()})();</script></html>`;
}
