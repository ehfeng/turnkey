/** Show the private source materials retained by this project revision, on demand. */
export function showProjectMaterials(container, projectApi, revision) {
  const receipt = revision.state?.records?.evidence?.find(item=>item.id==='turnkey:project-materials');
  if (!/^[a-f0-9]{64}$/.test(receipt?.sha256 ?? '')) {
    container.hidden = true;
    container.replaceChildren(); delete container.dataset.revision;
    return;
  }
  if (container.dataset.revision === revision.id) return;
  container.hidden = false;
  container.dataset.revision = revision.id;
  const base = new URL(projectApi+'/materials/'+encodeURIComponent(revision.id)+'/',location.href);
  const details = document.createElement('details'), summary = document.createElement('summary');
  const history = document.createElement('select'), folder = document.createElement('p');
  const list = document.createElement('ul'), status = document.createElement('output');
  summary.textContent = 'Project files';
  history.setAttribute('aria-label','Source version');
  status.setAttribute('aria-live','polite');
  details.append(summary, history, folder, list, status);
  container.replaceChildren(details);
  let path = [], serial = 0, opened = false;
  function address(parts) {
    const url = new URL(parts.map(encodeURIComponent).join('/'),base);
    if (history.value) url.searchParams.set('sourceRevision',history.value);
    return url;
  }
  async function read(url) {
    const response = await fetch(url,{credentials:'same-origin'});
    if (!response.ok) throw Error('Project files are unavailable ('+response.status+').');
    return response.json();
  }
  async function browse(parts) {
    path = parts;
    const request = ++serial;
    list.replaceChildren();folder.replaceChildren();status.textContent='Loading files…';
    try {
      const {entries} = await read(address(parts));
      if (request !== serial) return;
      if (parts.length) {
        const up = document.createElement('button');up.textContent='Up one folder';
        up.onclick=()=>void browse(parts.slice(0,-1));
        folder.append(up,' '+parts.join('/'));
      }
      for (const {name,type} of entries) {
        const item = document.createElement('li'), next = [...parts,name];
        const link = document.createElement(type==='directory'?'button':'a');
        if (type==='directory') link.onclick=()=>void browse(next);
        else { link.href=address(next).href; link.download=name; }
        link.textContent=name;item.append(link);list.append(item);
      }
      status.textContent=entries.length?'':'Empty folder.';
    } catch (error) { if (request===serial) status.textContent=error.message; }
  }
  history.onchange=()=>void browse([]);
  details.addEventListener('toggle',async ()=>{
    if (opened || !details.open) return;
    opened=true;
    history.append(new Option('Current files',''));
    void browse(path);
    try {
      const url=new URL(base);url.searchParams.set('history','1');
      const {revisions}=await read(url);
      for (const item of revisions.sort((a,b)=>String(b.date).localeCompare(String(a.date))))
        history.append(new Option([item.date?.slice(0,10),item.title || item.id].filter(Boolean).join(' · '),item.id));
    } catch { history.hidden=true; }
  });
}
