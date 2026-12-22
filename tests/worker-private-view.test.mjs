import {test} from 'node:test';
import assert from 'node:assert/strict';
import {privateArchivePage, privateViewSegment} from '../hosted/worker-private-view.mjs';
import {RENDER_VERSION} from '../hosted/browser-geometry.mjs';
import {digest} from '../hosted/worker-storage.mjs';

const project = 'kiln', revision = 'study draft', output = 'b'.repeat(64);
const viewer = {subject:'studio-owner'};
const account = '__Host-turnkey-account='+'a'.repeat(64);
const editor = '__Host-turnkey-editor='+'c'.repeat(64);
const request = cookie => new Request('https://studio.example/kiln', {headers:{Cookie:cookie}});
const key = (cookie, ...args) => privateViewSegment(request(cookie), ...(args.length ? args : [project, revision, output, viewer]));

test('a private view is scoped to the authenticated sessions, member and exact project output', async () => {
  const both = account+'; '+editor;
  const value = await key(both);
  assert.match(value,new RegExp('^cache-v'+RENDER_VERSION+'-[a-f0-9]{64}$'));
  assert.equal(await key('preferences=blue; '+editor+'; '+account), value);
  for (const token of [account,editor].map(cookie => cookie.split('=')[1])) {
    assert.ok(!value.includes(token));
    assert.ok(!value.includes(await digest(new TextEncoder().encode(token))));
  }
  for (const variant of [
    key(account), key(editor), key(account+'; __Host-turnkey-editor='+'d'.repeat(64)),
    key(editor+'; __Host-turnkey-account='+'d'.repeat(64)),
    key(both, project, revision, output, {subject:'tenant'}),
    key(both, 'loft', revision, output, viewer), key(both, project, 'other', output, viewer),
    key(both, project, revision, '0'.repeat(64), viewer),
  ]) {
    const next = await variant;
    assert.ok(next);
    assert.notEqual(value,next);
  }
  for (const invalid of ['', 'theme=light', account+'; '+account, editor+'; '+editor,
    '__Host-turnkey-editor=truncated', '__Host-turnkey-account=truncated']) assert.equal(await key(invalid), '');
  for (const absent of [undefined, null, {}, {subject:''}]) assert.equal(await key(both,project,revision,output,absent), '');
});

const directory = '/api/review-model/'+encodeURIComponent(revision)+'/'+output+'/';
const moduleTag = '<script type="module" src="/api/house-review-assets/'+'f'.repeat(64)+'/house-review.js"></script>';
const markup = '<!doctype html><html><head>'+moduleTag+'</head><body data-project-revision="'+revision+'" '+
  'data-branch="main" data-output="'+directory+'" data-editor-key="owner" data-member="true">'+
  '<main id="review-stage"></main></body></html>';
const headers = {'Content-Type':'text/html; charset=utf-8','Cache-Control':'private, no-store', Vary:'Cookie',
  'Content-Security-Policy':"default-src 'none'; script-src 'self'", 'Referrer-Policy':'no-referrer'};

test('the archived viewer keeps its own module, content and security headers', async () => {
  const segment = await key(editor);
  for (const url of [undefined, '/app/private-view.js?v='+'e'.repeat(64)]) {
    const original = new Response(markup,{headers:{...headers,'Content-Length':String(markup.length),ETag:'"old"'}});
    const result = await privateArchivePage(original, revision, output, segment, url);
    assert.equal(result.status,200);
    for (const [name,value] of Object.entries(headers)) assert.equal(result.headers.get(name),value);
    assert.equal(result.headers.has('Content-Length'),false);
    assert.equal(result.headers.has('ETag'),false);
    const before = '<script type="module" src="'+(url ?? '/app/private-view.js')+'"></script>';
    assert.equal(await result.text(),markup.replace(moduleTag,before+moduleTag).replace(directory,directory+segment+'/'));
  }
});

test('a mismatched, unauthenticated or unrecognized archive is returned unchanged', async () => {
  const segment = await key(editor);
  for (const [body, overrides, variant = segment, script, status = 200] of [
    [null], [markup,{},segment,undefined,403], [markup,{'Cache-Control':'private, no-cache'}],
    [markup,{'Cache-Control':'public, no-store'}], [markup,{'Content-Type':'application/json'}],
    [markup,{},''], [markup,{},segment+'"'], [markup,{},segment,'//external.example/private-view.js'],
    [markup.replace('data-member="true"', 'data-member="false"')],
    [markup.replace(revision,'other')], [markup.replace(output,'d'.repeat(64))],
    [markup.replace(directory,'/api/public/kiln/preview/'+output+'/')],
    [markup.replace(moduleTag,'<script type="module" src="/app/house-review.js"></script>')],
    [markup.replace(moduleTag,moduleTag+moduleTag)],
    [markup.replace('<body ','<body data-member="false" ')],
  ]) {
    const original = new Response(body, {headers:{...headers,...overrides},status});
    const result = await privateArchivePage(original,revision,output,variant,script);
    assert.equal(result,original);
    assert.equal(await original.text(),body ?? '');
  }
});
