// A portable source receipt may keep the project-relative preview route.
// Resolve it in the current project on both the hosted site and a local restore.
export function sourcePreviewUrl(build,projectRoot) {
  if (!build) return undefined;
  if (build.viewerUrl==='/source-previews/'+build.outputId+'/index.html' && /^[a-f0-9]{64}$/.test(build.outputId)) {
    return projectRoot+build.viewerUrl;
  }
  return build?.viewerUrl;
}

// The editor delegates source rendering to the isolated, immutable build. Only
// camera commands and an explicitly requested raster image cross this boundary.
export function createAuthoredStage(host) {
  let frame, displayed, pending = null, pick;
  function clear() {
    pick?.reject(Error('The selected design changed.'));pick=undefined;
    if (pending) pending.reject(new Error('The selected design changed before capture.'));
    frame?.remove();
    frame = undefined;
    displayed = undefined;
    host.hidden = true;
  }
  function show(raw, room) {
    if (!raw) { clear(); return false; }
    const url = new URL(raw, location.href);
    if (!['https:','http:'].includes(url.protocol)) throw new Error('The retained build has an invalid preview URL.');
    url.searchParams.set('scope', room ? 'room/' + room : 'house');
    url.searchParams.set('compareCamera', '1');
    if (url.href === displayed) return true;
    clear();
    displayed = url.href;
    frame = document.createElement('iframe');
    frame.setAttribute('sandbox','allow-scripts');
    frame.referrerPolicy = 'no-referrer';
    frame.title = 'Authored 3D design';
    frame.src = displayed;
    host.hidden = false;
    host.append(frame);
    return true;
  }
  function message(event) {
    if(!frame || event.source!==frame.contentWindow) return;
    if(event.data?.type==='turnkey.preview.point' && pick && event.data.id===pick.id) {
      const {resolve,reject}=pick;pick=undefined;
      if(event.data.hit)resolve(event.data.hit);else reject(Error('Pick a visible surface in this room.'));
      return;
    }
    if (!pending ||
        event.data?.type !== 'turnkey.preview.image' || event.data.id !== pending.id) return;
    const image = event.data.image;
    if (image?.mimeType !== 'image/png' || image.width !== 640 || image.height !== 480 ||
        typeof image.dataUrl !== 'string' || image.dataUrl.length > 2*1024*1024 ||
        !image.dataUrl.startsWith('data:image/png;base64,')) pending.reject(new Error('The build returned an invalid preview image.'));
    else pending.resolve(image);
  }
  window.addEventListener('message', message);
  return {
    show, visible:() => Boolean(frame),
    fit:() => frame?.contentWindow?.postMessage({type:'turnkey.preview.fit'},'*'),
    cancelPick() {
      pick?.reject(Error('Placement cancelled.'));pick=undefined;
      frame?.contentWindow?.postMessage({type:'turnkey.preview.cancelPick'},'*');
    },
    pickSurface() {
      if(!frame) return Promise.reject(Error('Open a design to place an item.'));
      this.cancelPick();
      return new Promise((resolve,reject)=>{
        const id=crypto.randomUUID();pick={id,resolve,reject};
        frame.contentWindow.postMessage({type:'turnkey.preview.pick',id},'*');
      });
    },
    async capture() {
      if (!frame || pending) throw new Error('The authored preview is unavailable or already capturing.');
      const id = crypto.randomUUID();
      let timer;
      try {
        return await new Promise((resolve,reject) => {
          pending = {id,resolve,reject};
          timer = setTimeout(() => reject(new Error('The selected build could not capture its current view.')),5000);
          frame.contentWindow.postMessage({type:'turnkey.preview.capture',id},'*');
        });
      } finally { clearTimeout(timer); pending = null; }
    },
    dispose() { window.removeEventListener('message',message); clear(); }
  };
}
