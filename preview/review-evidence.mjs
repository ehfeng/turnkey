import {readComparisonPair} from '../shared/saved-view.mjs';
import * as THREE from 'three';
import {addShortcut, learnShortcut, matchesPlainKey, shortcutKeys} from './keyboard-hints.mjs';
import {createReviewVersions} from './review-versions.mjs';
import {historicalReviewLocation} from './review-location.mjs';
import {reviewEvidenceStyles} from './review-evidence-styles.mjs';
import {button, createReviewGallery, element as el, field, setOptions} from './review-gallery.mjs';

const ns='http://www.w3.org/2000/svg';
const filePattern=/^[a-f0-9]{64}\.(?:jpg|jpeg|avif|webp|png|svg|json\.gz)$/;
const modeFrom=q=>q.get('compare') || ({existing:'before',demolition:'removals'}[q.get('condition')]) || q.get('option') || '';

function positionPanel(host, panel) {
  const nav = host.querySelector(':scope > .tk-review-nav');
  if (!nav) return () => {};
  const layout = () => {
    const end = host.clientWidth - nav.offsetLeft - nav.offsetWidth;
    const canAlign = host.clientWidth >= 640 && end >= 176 && nav.offsetHeight < 48;
    panel.style.setProperty('--evidence-top', canAlign ? '.65rem' : `calc(${nav.offsetTop + nav.offsetHeight}px + .45rem)`);
  };
  const observer = new ResizeObserver(layout);
  observer.observe(nav);
  observer.observe(host);
  layout();
  return () => observer.disconnect();
}
function release(root) {
  const owned=new Set();
  root?.traverse(node=>{
    if(node.geometry)owned.add(node.geometry);
    for(const mat of [].concat(node.material || [])){owned.add(mat);for(const value of Object.values(mat))if(value?.isTexture)owned.add(value);}
  });
  for(const resource of owned)resource.dispose();
}
export function reviewScopeMatch(scope,itemScope,rooms) {
  if(scope==='house' || scope===itemScope)return true;
  const [kind,id]=scope.split('/');
  return kind==='wall' && itemScope==='room/'+id ||
    kind==='level' && itemScope.startsWith('room/') && rooms.some(r=>r.id===itemScope.slice(5)&&r.levelId===id);
}
export function reviewReferenceModels(models,scope,id) {
  if(!id || scope.startsWith('wall/'))return [];
  if(scope==='house')return models.filter(m=>m.id===id&&m.scope.startsWith('level/'));
  return models.filter(m=>m.id===id&&m.scope===scope);
}

// The host supplies a revision-selected manifest of public assets. A historical study
// is always identified by the source revision that supplied it, even if its title says “selected”.
export async function mountReviewEvidence({host,stage,state,params=new URLSearchParams(),revisionId,manifestUrl,navigate,onChange,loadHistory,projectId}) {
  // Display saved comparison links even on homes without a photo collection.
  const versions = projectId && (manifestUrl || params.has('compareTo'))
    ? createReviewVersions({host,projectId,state,stage,revisionId}) : null;
  let warning;
  if (versions && params.has('compareTo')) {
    try {
      const pair = readComparisonPair(params, revisionId);
      await versions.open(params.get('scope') || 'house', null, pair);
    } catch (error) {
      warning = el('output', error.message);
      warning.setAttribute('role','alert');
      host.append(warning);
    }
  }
  function disposeVersions(){versions?.dispose();warning?.remove();}
  if(!manifestUrl)return {refresh(){},dispose:disposeVersions};
  if(!loadHistory && projectId) {
    loadHistory=async head=>{
      const rows=[];
      let cursor;
      do {
        const q=new URLSearchParams({head,limit:'50'});
        if(cursor)q.set('cursor',cursor);
        const res=await fetch('/api/projects/'+encodeURIComponent(projectId)+'/history?'+q);
        if([401,403].includes(res.status))return rows;
        if(!res.ok)throw Error('Version history unavailable.');
        const page=await res.json();
        for(const item of page.revisions||[]){
          if(item.completeness==='source-only')continue;
          const affected=(item.summaries||[]).map(s=>s.roomId).filter(Boolean);
          rows.push({revision:item.id,title:item.message||item.id,date:item.createdAt,scopes:affected.length?affected.map(id=>'room/'+id):['house']});
        }
        cursor=page.nextCursor;
      } while(cursor);
      return rows;
    };
  }
  const base=new URL(manifestUrl,location.href);
  if(base.origin!==location.origin)throw Error('Review evidence must be hosted by the project.');
  const panel = el('details');
  panel.className = 'tk-review-evidence';
  const toggle = el('summary', 'Visual review');
  addShortcut(toggle, 'review.close');
  const body = el('div');
  body.className = 'tk-review-evidence-panel';
  const loading = el('output', 'Loading visual review…');
  loading.className = 'tk-evidence-section';
  body.append(loading);
  panel.append(toggle, body);
  panel.open = params.has('history') || params.has('previews') || Boolean(modeFrom(params));
  panel.addEventListener('keydown', event => {
    if (!panel.open || !matchesPlainKey(event, shortcutKeys('review.close')) || document.fullscreenElement ||
        event.target.closest('select, input, textarea, [contenteditable]')) return;
    event.preventDefault();
    learnShortcut('review.close');
    panel.open = false;
    toggle.focus();
  });
  const style = el('style');
  style.textContent = reviewEvidenceStyles;
  host.append(style,panel);
  const stopPositioning = positionPanel(host, panel);
  function removePanel() { disposeVersions();stopPositioning(); panel.remove(); style.remove(); }
  let manifest;
  try {
    const res=await fetch(base);if(!res.ok)throw Error();
    manifest=await res.json();
    if(manifest.schemaVersion!==1 || !Array.isArray(manifest.images) || !Array.isArray(manifest.models) || typeof manifest.sourceRevision!=='string' || !manifest.sourceRevision.trim())throw Error();
  } catch {
    loading.textContent = 'The review collection is unavailable.';
    return {refresh() {}, dispose: removePanel};
  }
  const fileUrl=name=>{if(!filePattern.test(name))throw Error('Invalid review asset.');return new URL(name,base).href;};
  const stamp=manifest.sourceRevision.slice(0,7);
  let query, scope, comparison, modelKey = '', reference, disposed = false, sequence = 0;
  let browserHistory = [], historyState = '', historyScope, optionsKey = '';
  function change(updates) {
    const next=new URLSearchParams(query);
    for(const [key,value] of Object.entries(updates)){if(value)next.set(key,value);else next.delete(key);}
    if(navigate)navigate(next);else{refresh(next);onChange?.(next);}
  }
  function cleanSheets() {
    for(const svg of host.querySelectorAll('[data-review-reference-sheet]')){
      svg.removeAttribute('data-review-reference-sheet');svg.querySelector('.tk-reference-image')?.remove();
    }
  }
  function clearReference() {
    stage.setReviewReference?.(null);release(reference);reference=undefined;
    host.removeAttribute('data-review-reference');cleanSheets();
  }
  function applyPlans(models) {
    let applied = false;
    for(const sheet of host.querySelectorAll('.tk-review-sheet svg[data-level-id]')) {
      const m=models.find(row=>scope==='house'?row.scope==='level/'+sheet.dataset.levelId:row.scope===scope);
      if(!m?.plan || !filePattern.test(m.plan) || m.bounds?.length!==4)continue;
      const image=document.createElementNS(ns,'image');image.classList.add('tk-reference-image');
      for(const [i,k] of ['x','y','width','height'].entries())image.setAttribute(k,String(m.bounds[i]));
      image.setAttribute('preserveAspectRatio','none');image.setAttribute('href',fileUrl(m.plan));
      sheet.querySelector('.tk-reference-image')?.remove();sheet.append(image);sheet.setAttribute('data-review-reference-sheet','');
      applied = true;
    }
    return applied;
  }
  async function updateReference(models) {
    const key=[scope,comparison,query.get('view')].join('|');
    if(key===modelKey){if(models.length&&query.get('view')==='plan')applyPlans(models);return;}
    modelKey=key;const request=++sequence;clearReference();referenceStatus.textContent='';
    if(!comparison)return;
    if(!models.length){referenceStatus.textContent='No recorded comparison for this view.';return;}
    if(query.get('view')==='plan'){
      if (applyPlans(models)) host.dataset.reviewReference = comparison;
      else referenceStatus.textContent = 'No recorded plan for this view.';
      return;
    }
    host.dataset.reviewReference=comparison;
    referenceStatus.textContent = 'Loading historical reference…';
    const group=new THREE.Group();
    try {
      for(const m of models){
        const response=await fetch(fileUrl(m.file));if(!response.ok)throw Error();
        const bytes=new Uint8Array(await response.arrayBuffer());
        const json=bytes[0]===0x1f&&bytes[1]===0x8b ? await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).json() : JSON.parse(new TextDecoder().decode(bytes));
        if(!json.object || json.images?.some(i=>typeof i.url==='string'&&!i.url.startsWith('data:')))throw Error();
        const object=await new THREE.ObjectLoader().parseAsync(json);
        group.add(object);if(disposed||request!==sequence){release(group);return;}
      }
      reference=group;stage.setReviewReference(reference);
      referenceStatus.textContent = '';
    } catch {release(group);if(request===sequence&&!disposed){host.removeAttribute('data-review-reference');referenceStatus.textContent='Reference model unavailable. Showing the current design.';}}
  }
  const comparisonSection = el('div');
  comparisonSection.className = 'tk-evidence-comparison';
  const compareStatus = el('output');
  const sideBySide = button('Compare side by side or A/B', async () => {
    if (sideBySide.hasAttribute('aria-disabled')) return;
    sideBySide.setAttribute('aria-disabled', 'true');
    compareStatus.textContent = 'Loading project versions…';
    try {
      await versions.open(scope, sideBySide);
      compareStatus.textContent = '';
    } catch (error) {
      compareStatus.textContent = error.message;
    } finally {
      sideBySide.removeAttribute('aria-disabled');
    }
  }, 'tk-evidence-primary');
  sideBySide.setAttribute('aria-haspopup', 'dialog');
  const compare = field('Compare design');
  compare.input.onchange = () => {
    const value = compare.input.value;
    const renovationMode = ['before', 'removals'].includes(value);
    change({compare: renovationMode ? value : null, option: value && !renovationMode ? value : null, condition: null});
  };
  const referenceStatus = el('output');
  const referenceInfo = el('div');
  referenceInfo.className = 'tk-evidence-feedback tk-evidence-reference';
  const provenance = el('small', `Historical reference · ${stamp} · viewing ${revisionId.slice(0, 8)}`);
  const exit = button('Exit comparison', () => {
    change({compare: null, condition: null, option: null});
    if (!comparisonSection.hidden && !compare.wrapper.hidden) compare.input.focus();
    else (compareTab.hidden ? toggle : compareTab).focus();
  });
  referenceInfo.append(provenance, referenceStatus, exit);
  comparisonSection.append(compare.wrapper, sideBySide, compareStatus);

  const sections = el('div');
  sections.className = 'tk-evidence-sections';
  sections.setAttribute('role', 'group');
  sections.setAttribute('aria-label', 'Review sections');
  const compareTab = button('Compare', () => {
    if (query.has('previews') || query.has('history')) change({previews: null, history: null});
  });
  const photos = button('Photos & previews', () => change({previews: query.get('previews') || 'on', history: null}));
  const changes = button('Changes', () => change({history: 'on', previews: null}));
  changes.setAttribute('aria-label', 'Changes in this view');
  sections.append(compareTab, photos, changes);
  const gallery = createReviewGallery({host, stage, revisionId, stamp, fileUrl,
    onCollectionChange: value => change({previews: value === 'all' ? 'all' : 'on'})});

  const history = el('section');
  history.className = 'tk-evidence-section';
  history.setAttribute('aria-label', 'Changes in this view');
  const historyStatus = el('output');
  const historyFeedback = el('div');
  historyFeedback.className = 'tk-evidence-feedback';
  const retry = button('Retry loading changes', requestHistory);
  historyFeedback.append(historyStatus, retry);
  const historyList = el('ol');
  historyList.className = 'tk-evidence-history';
  const historyEmpty = el('p', 'No public room changes recorded in this collection.');
  historyEmpty.className = 'tk-evidence-empty';
  history.append(el('small', 'Viewing revision '+revisionId.slice(0, 8)), historyFeedback, historyList, historyEmpty);
  body.replaceChildren(sections, referenceInfo, comparisonSection, gallery.section, history);

  async function requestHistory() {
    if (historyState === 'loading') return;
    historyState = 'loading';
    renderHistory();
    try {
      const rows = await loadHistory(revisionId);
      if (Array.isArray(rows)) browserHistory = rows;
      historyState = 'loaded';
      historyScope = undefined;
    } catch {
      historyState = 'failed';
    }
    if (!disposed && query.has('history')) renderHistory();
  }

  function renderHistory() {
    if (historyScope !== scope) {
      historyScope = scope;
      const records = [...browserHistory, ...(manifest.history ?? [])]
        .filter(row => row.revision && (scope === 'house' || row.scopes?.some(item => reviewScopeMatch(scope, item, state.model.rooms))));
      const activeLink = historyList.contains(document.activeElement) ? document.activeElement.href : undefined;
      const entries = [...new Map(records.map(row => [row.revision, row])).values()].map(row => {
        const item = el('li');
        const link = el('a', row.title);
        link.href = historicalReviewLocation(location.href, row.revision, scope).href;
        const date = row.date?.slice(0, 10);
        const shortId = row.revision.replace(/^git:/, '').slice(0, 8);
        const meta = el('small', date ? '' : shortId);
        if (date) {
          const time = el('time', date);
          time.dateTime = date;
          meta.append(time, ' · '+shortId);
        }
        item.append(link, meta);
        return item;
      });
      historyList.replaceChildren(...entries);
      if (activeLink) [...historyList.querySelectorAll('a')].find(link => link.href === activeLink)?.focus();
    }
    const pending = historyState === 'loading';
    const failed = historyState === 'failed';
    historyStatus.textContent = pending ? 'Loading changes…' : failed ? 'Couldn’t load project changes.' : '';
    if (retry === document.activeElement && historyState === 'loaded') changes.focus();
    retry.hidden = !(failed || pending && !retry.hidden);
    if (pending) retry.setAttribute('aria-disabled', 'true');
    else retry.removeAttribute('aria-disabled');
    historyFeedback.hidden = !pending && !failed;
    historyList.hidden = !historyList.children.length;
    historyEmpty.hidden = !historyList.hidden || pending || failed;
  }

  function refreshGallery() {
    const visible = photos.getAttribute('aria-pressed') === 'true' && panel.open;
    const collection = query.get('previews') === 'all' ? 'all' : 'room';
    const matches = row => reviewScopeMatch(scope, row.scope, state.model.rooms);
    const rows = visible ? manifest.images.filter(row => (collection === 'all' || matches(row)) && (comparison !== 'before' || row.kind === 'original')) : [];
    const panorama = comparison !== 'before' && manifest.panoramas?.find(matches);
    gallery.refresh({visible, scope, view: query.get('view'), comparison, collection,
      rows: [...new Map(rows.map(row => [row.file, row])).values()], panorama});
  }
  panel.addEventListener('toggle', refreshGallery);

  function refresh(next) {
    const lastScope = scope;
    const lastView = query?.get('view');
    const lastSelection = [query?.get('previews'), query?.get('history'), comparison];
    query = new URLSearchParams(next);
    scope = query.get('scope') || 'house';
    comparison = modeFrom(query);
    if ([query.get('previews'), query.get('history'), comparison].some((value, i) => value && value !== lastSelection[i])) panel.open = true;

    sideBySide.hidden = !versions || ['plan', 'wall'].includes(query.get('view')) || !(scope === 'house' || scope.startsWith('room/'));
    if (lastScope !== scope || lastView !== query.get('view')) compareStatus.textContent = '';
    const available = scope === 'house' ? manifest.models.filter(row => row.scope.startsWith('level/')) : manifest.models.filter(row => row.scope === scope);
    const modes = new Map(available.map(row => [row.id, row.title]));
    if (comparison && !modes.has(comparison)) modes.set(comparison, 'Unavailable in this view');
    const choices = [['', 'This version'], ...modes];
    const nextOptions = JSON.stringify(choices);
    if (nextOptions !== optionsKey) {
      setOptions(compare.input, choices, comparison);
      optionsKey = nextOptions;
    } else compare.input.value = comparison;
    compare.wrapper.hidden = !modes.size;
    referenceInfo.hidden = !comparison;
    const hasComparison = !sideBySide.hidden || !compare.wrapper.hidden;
    const showHistory = query.has('history');
    const showPhotos = query.has('previews') || !showHistory && !hasComparison;
    comparisonSection.hidden = showPhotos || showHistory;
    compareTab.hidden = !hasComparison;
    compareTab.setAttribute('aria-pressed', String(!comparisonSection.hidden));
    photos.setAttribute('aria-pressed', String(showPhotos));
    changes.setAttribute('aria-pressed', String(showHistory));
    refreshGallery();
    history.hidden = !showHistory;
    if (!history.hidden) {
      if (loadHistory && !historyState) void requestHistory();
      else renderHistory();
    }
    void updateReference(reviewReferenceModels(manifest.models, scope, comparison));
  }
  retry.hidden = true;
  refresh(params);
  return {refresh, dispose() {
    disposed = true;
    sequence++;
    panel.removeEventListener('toggle', refreshGallery);
    gallery.dispose();
    clearReference();
    removePanel();
  }};
}
