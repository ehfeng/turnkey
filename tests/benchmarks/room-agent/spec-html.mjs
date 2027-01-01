// node spec-html.mjs builds a standalone offline report in the project's dist/.
import assert from 'node:assert/strict';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';

const url=name=>new URL(name,import.meta.url);
function verified(name){
  return readFileSync(url(name+'-observations.jsonl'),'utf8').trim().split(/\r?\n/)
    .map(line=>JSON.parse(line)).filter(r=>!r.excluded&&r.verified===true);
}
const old=r=>r.progressive&&r.posesOK&&r.gapsOK;
const original=verified('hosted').filter(old),inputs=verified('input').filter(old);
const full=mode=>inputs.filter(r=>r.contextMode==='full'&&r.commandMode===mode);
const json=full('json'),short=full('short');
const trials=verified('spec').sort((a,b)=>a.id.localeCompare(b.id));
assert.ok(original.length&&json.length&&short.length&&trials.length);
assert.equal(new Set(trials.map(r=>r.id)).size,trials.length);
for(const r of trials){
  assert.ok(/^st\d+$/.test(r.id)&&['sol','terra'].includes(r.model));
  assert.ok(['pass','blocked','clarify'].includes(r.status));
  if(r.status==='pass'){
    assert.ok(r.saved&&typeof r.compiled==='boolean'&&r.firstMs<=r.checkedMs&&r.checkedMs<=r.savedMs);
    if(!r.compiled)assert.equal(r.firstMs,r.checkedMs);
  }else assert.ok(!r.saved&&r.firstMs==null&&r.checkedMs==null);
}
const passes=trials.filter(r=>r.status==='pass');
const early=passes.filter(r=>r.compiled),fallback=passes.filter(r=>!r.compiled);
const count=(rows,predicate)=>rows.filter(predicate).length;
function med(rows,field){
  const xs=rows.map(r=>typeof field==='string'?r[field]:field(r)).sort((a,b)=>a-b);
  if(!xs.length)return null;
  assert.ok(xs.every(x=>Number.isFinite(x)&&x>=0),'Expected nonnegative timings');
  const i=xs.length>>1;
  return xs.length%2?xs[i]:(xs[i-1]+xs[i])/2;
}
const time=x=>x==null?'—':x<1000?Math.round(x)+' ms':(x/1000).toFixed(2)+' s';
const pct=x=>Math.round(100*x)+'%';
const hit=(rows,k)=>count(rows,r=>r[k]<1000)+' / '+rows.length;
const seconds=x=>x==null?'—':(x/1000).toFixed(3);
const timing=(rows,k)=>time(med(rows,k));
const share=med(json,r=>r.editMs/r.visibleMs);
const under=count(inputs,r=>r.visibleMs-r.editMs<1000);
const writeTail=inputs.filter(r=>r.writeMs>10000);
const stale=JSON.parse(readFileSync(url('spec-evidence/stale.json'),'utf8'));
const example=early.find(r=>r.id==='st702');
assert.ok(example?.scenario==='reading'&&example.model==='terra');
const frames=[['before','Start',0],['speculative','Proposed',example.firstMs],
  ['immediate','Checked',example.checkedMs],['saved','Saved',example.savedMs]];
const replay=frames.map(([file,label,t])=>{
  const image=readFileSync(url('spec-evidence/'+file+'.png')).toString('base64');
  return `<input type="radio" id="${file}" name="frame" ${file==='speculative'?'checked':''}>
    <label for="${file}">${label} · ${time(t)}</label>
    <img src="data:image/png;base64,${image}" alt="${label} frame. The prototype is at left, and the right panel waits for the reply.">`;
}).join('');
function bars(items){
  const data=items.filter(([,n])=>n!=null);
  const max=Math.max(1,...data.map(([,n])=>n));
  return data.map(([label,n,kind=''])=>`<div class="bar ${kind}">
    <span>${label}</span><div class="rail"><i style="width:${100*n/max}%"></i></div><strong>${time(n)}</strong>
  </div>`).join('');
}
const route=r=>r.status==='clarify'?'Clarification':r.status==='blocked'?'Blocked':r.compiled?'Local preview':'Agent first';
const summary=[
  [early,'Local preview'],[fallback,'Agent first'],[passes,'All saved edits'],
].filter(([rows])=>rows.length).map(([rows,label])=>`<tr><th scope="row">${label}</th><td>${hit(rows,'firstMs')}</td><td>${hit(rows,'checkedMs')}</td><td>${timing(rows,'savedMs')}</td></tr>`).join('');
const details=trials.map(r=>`<tr><th scope="row">${r.id}</th><td>${r.model==='sol'?'Sol':'Terra'}</td><td>${route(r)}</td>${['firstMs','checkedMs','agentMs','savedMs','answerMs'].map(k=>`<td>${seconds(r[k])}</td>`).join('')}</tr>`).join('');
const report=`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<title>Turnkey · How soon does a room edit appear?</title>
<style>
:root{--ink:#183e37;--muted:#4a625e;--line:#d5dfda;--green:#067363;--rust:#a94724;--paper:#fcfcf8}
*{box-sizing:border-box}
body{margin:0;background:#ecf0ec;color:var(--ink);font:16px/1.48 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1050px;margin:2rem auto;background:var(--paper);padding:min(3.8%,44px) min(5%,56px);border-top:5px solid var(--green)}
header,.head{display:flex;align-items:center;justify-content:space-between;gap:12px}
header{font-size:.75rem;text-transform:uppercase;letter-spacing:.14em;font-weight:700}
header span:last-child{color:var(--muted);font-weight:500;letter-spacing:.07em}
h1,h2,.value{font-family:Georgia,"Times New Roman",serif;font-weight:400;line-height:1.1;letter-spacing:-.025em}
h1{font-size:clamp(2.1rem,4.3vw,3.4rem);margin:.55em 0 .25em}
h2{margin:0 0 .65em;font-size:1.65rem}
p{margin:.7em 0;color:var(--muted)}
.lead{max-width:79ch;font-size:1.11rem;margin-bottom:1.5em}
strong{color:var(--ink)}
.metrics,.columns{display:grid;grid-template-columns:repeat(3,1fr);gap:1.6rem}
.metrics{border-block:1px solid var(--line);padding:1.45rem 0}
.metric{display:flex;flex-direction:column;gap:.22rem}
.metric b{font-size:.91rem}
.value{font-size:clamp(2rem,4.1vw,3.05rem);color:var(--green)}
.metric:first-child .value{color:var(--rust)}
small,.note,.metric span:last-child{font-size:.83rem;color:var(--muted)}
.columns{grid-template-columns:1fr 1fr;gap:2.4rem;padding:1.8rem 0;border-bottom:1px solid var(--line)}
.columns>section{min-width:0}
.columns p{font-size:.93rem;margin-bottom:0}
.bar{display:grid;grid-template-columns:9.15em 1fr 4.35em;align-items:center;gap:.65em;margin:.74em 0;font-size:.85rem}
.bar strong{text-align:right}
.rail{background:#e7ebe6;height:10px}
.rail i{display:block;min-width:2px;height:100%;background:#79918c}
.current i{background:var(--green)}
.local i{background:var(--rust)}
.results{padding:1.55rem 0 .9rem}
table{border-collapse:collapse;width:100%;font-size:.9rem;text-align:right}
th,td{padding:.62em .45em;border-bottom:1px solid var(--line)}
th:first-child{text-align:left}
thead th{font-size:.85em;color:var(--muted);font-weight:600;vertical-align:bottom}
tbody th{font-weight:500}
.results tr:last-child td,.results tbody tr:last-child th{font-weight:700}
aside{border-left:3px solid var(--green);padding:.65em 1em;background:#edf3ed;font-size:.92em}
aside p{margin:0}
details{margin:1.3rem 0}
summary{cursor:pointer;font-weight:650;padding:.5rem 0}
summary:focus-visible{outline:2px solid var(--rust)}
.scroll{overflow:auto}
.replay{margin:1.5rem 0;border-bottom:1px solid var(--line);padding-bottom:1.4rem}
fieldset{border:0;padding:0;margin:0;display:flex;gap:.4em;flex-wrap:wrap;min-width:0}
legend{padding:0;font-weight:600;margin:0 0 .75em}
fieldset label{font-size:.86rem;cursor:pointer;border:1px solid var(--line);padding:.5em .8em;border-radius:.45em}
fieldset input{position:absolute;opacity:0}
fieldset input:focus-visible+label{outline:3px solid var(--rust);outline-offset:1px}
fieldset input:checked+label{background:var(--green);color:white}
fieldset img{display:none;order:3;width:100%;height:auto;margin-top:.35rem}
fieldset input:checked+label+img{display:block}
details table{font-size:.82rem;white-space:nowrap}
details tbody tr:hover{background:#eff3f0}
details :is(td,th):nth-child(2),details :is(td,th):nth-child(3){text-align:left}
footer{border-top:1px solid var(--line);padding-top:.65rem}
@media(max-width:740px){
  main{margin:0;padding:6vw}
  .columns{grid-template-columns:1fr;gap:1.7rem}
  .metrics{grid-template-columns:1fr;gap:.9rem}
  .metric{display:grid;grid-template-columns:42% 1fr;align-items:center}
  .value{grid-column:1;grid-row:1/3}
  .bar{font-size:.78rem}
  .results table{font-size:.81rem}
}
@page{size:auto;margin:14mm}
@media print{
  *{print-color-adjust:exact;-webkit-print-color-adjust:exact}
  html{font-size:12px}
  body{background:white;line-height:1.35}
  main{max-width:none;margin:0;padding:.8rem 0 0;background:white}
  .columns{grid-template-columns:1fr 1fr;gap:2rem;padding:1.2rem 0}
  .metrics{grid-template-columns:repeat(3,1fr);padding:1rem 0}
  .results{padding:1.1rem 0 .55rem}
  .metric{display:flex;align-items:stretch}
  h1{font-size:2.65rem}
  .value{font-size:2.5rem}
  details{break-before:page}
  .replay{display:none}
  details::details-content{display:block;content-visibility:visible;height:auto}
  details>summary{list-style:none;font:2rem Georgia,serif}
  .scroll{overflow:visible}
  tr,section,aside{break-inside:avoid}
}
</style></head><body><main>
<header><span>Turnkey &nbsp; / &nbsp; Room editing</span><span>Sol + Terra · 31 Dec 2026</span></header>
<h1>How soon does a room edit appear?</h1>
<p class="lead">In the earlier full-room JSON trials, <strong>${pct(share)} of the wait</strong> for the first change went into getting the agent’s command. For precise requests, Turnkey can calculate and show a provisional layout while the agent and hosted checks run.</p>
<div class="metrics">
${[['First visible change','firstMs','Local proposal, still checking'],['Checked layout','checkedMs','Hosted clearance checks passed'],['Confirmed save','savedMs','Matching agent edit and write receipt']].map(([label,k,sub])=>`<div class="metric"><b>${label}</b><span class="value">${timing(early,k)}</span><span>${sub}</span></div>`).join('')}
</div>
<p class="note">Medians from prompt delivery for the ${early.length} saved edits with local previews. Each request changed three pieces and required two minimum gaps.</p>
<div class="columns">
<section><h2>Where the wait went</h2>
${bars([['Agent command',med(original,'editMs')],['Hosted check',med(original,'checkMs')],['Card rendering',med(original,r=>r.visibleMs-r.pushMs)],['Hosted write',med(original,'writeMs')],['Receipt to reply',med(original,r=>r.answerMs-r.resultMs)]])}
<p>In the original ${original.length} trials, the checked layout appeared at <strong>${timing(original,'visibleMs')}</strong>. Waiting for the reply showed it at <strong>${timing(original,'controlMs')}</strong>. These stage durations can overlap.</p>
<p>Across the later ${inputs.length} trials, ${under} layouts appeared within one second of command submission. The card took ${timing(inputs,r=>r.visibleMs-r.pushMs)} to draw.</p>
</section>
<section><h2>When the layout appeared</h2>
${bars([['JSON · checked',med(json,'visibleMs')],['Short · checked',med(short,'visibleMs')],['New · checked',med(early,'checkedMs'),'current'],['New · proposed',med(early,'firstMs'),'local']])}
<p>Shorter commands reduced the wait for submission from <strong>${timing(json,'editMs')}</strong> to <strong>${timing(short,'editMs')}</strong>. Local proposals let the room move before the agent finishes. Its command still arrived at ${timing(early,'agentMs')}.</p>
<p class="note">Elapsed medians for earlier full-room trials (${json.length} JSON, ${short.length} short) and new local previews (${early.length}). Request mixes differ. Each chart uses its own scale.</p>
</section></div>
<section class="results"><h2>How often did we beat one second?</h2>
<table><thead><tr><th>Route</th><th>First change &lt; 1 s</th><th>Checked &lt; 1 s</th><th>Median saved</th></tr></thead><tbody>${summary}</tbody></table>
<p>Two everyday rephrasings fell outside the parser’s rules. Across ${fallback.length} attempts their first change took <strong>${timing(fallback,'firstMs')}</strong>. Of ${trials.length} trials, ${passes.length} saved, ${count(trials,r=>r.status==='blocked')} missed a clearance by 1 mm and ${count(trials,r=>r.status==='clarify')} needed clarification. The latter two groups left the room unchanged.</p>
</section>
<aside><p><strong>Why saving takes longer.</strong> The agent confirms the same moves and minimum gaps independently. The prototype waits for agreement and hosted validation before saving. The write alone took ${timing(early,'writeMs')} at the median. The local proposal lets people see the layout during that wait.</p></aside>
<p class="note">In the earlier ${inputs.length} trials, ${writeTail.length} hosted writes took over ten seconds. Connector and scheduling time are included. These observations cannot isolate the cause.</p>
<section class="replay"><h2>What changed on screen</h2>
<p>Terra’s reading layout moved the chair diagonally, rotated the sofa and shifted the table. Switch between captured frames to compare the new preview on the left with a client that waits for the reply on the right.</p>
<fieldset><legend>Trial st702 · time from request</legend>${replay}</fieldset></section>
<details open><summary>Trial timings in seconds · ${trials.length} verified</summary>
<p class="note">Elapsed from prompt delivery. Command and reply mark when the agent submitted each. A dash marks an event that did not occur.</p>
<div class="scroll"><table><thead><tr><th>Trial</th><th>Agent</th><th>Route or outcome</th><th>First</th><th>Checked</th><th>Command</th><th>Saved</th><th>Reply</th></tr></thead><tbody>${details}</tbody></table></div>
</details>
<footer><p class="note"><strong>What a failed check looks like.</strong> In a separate read-only test, a stale version produced a proposal at ${time(stale.proposedMs)}. The host rejected it at ${time(stale.rejectedMs)}. The previous view returned at ${time(stale.restoredMs)}. Refreshing to the latest revision would be a separate step.</p>
<p class="note"><strong>Accuracy.</strong> All saved revisions matched the expected poses and gaps. In st708 Terra said “both edits” for three changes. Deriving the count from the receipt would prevent that error.</p>
<p class="note"><strong>Scope.</strong> Warm local Chromium card, preloaded synthetic room, real hosted checks and writes. The benchmark supplied save permission. Agent timing includes model work, orchestration and command transport. The clock excludes startup, production chat delivery and full 3D rendering. Medians use verified trials. These deliberately chosen prompts do not estimate coverage of everyday requests.</p></footer>
</main></body></html>`;
mkdirSync(url('../../../dist/'),{recursive:true});
writeFileSync(url('../../../dist/room-edit-report.html'),report+'\n');
