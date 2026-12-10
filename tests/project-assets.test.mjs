import test from 'node:test';
import assert from 'node:assert/strict';
import {crc32, deflateSync} from 'node:zlib';
import {createProjectAssetService,describeProjectImage} from '../server/project-assets.mjs';
const bytes=Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==','base64'));
test('stored asset digest and PNG dimensions come from bytes, unauthorized reads never hit storage',async()=>{
  const asset=await describeProjectImage(bytes);assert.equal(asset.width,1);assert.equal(asset.height,1);
  const data=new Map();let reads=0;
  const serve=createProjectAssetService({projectId:'fixture',authorize:r=>r.headers.get('Authorization')==='Bearer test',backend:{put:(a,b)=>data.set(a.storageKey,{body:b,mimeType:a.mimeType}),get:k=>{reads++;return data.get(k)}}});
  const base='https://example.com/api/projects/fixture/assets';
  assert.equal((await serve(new Request(base+'/'+asset.sha256))).status,403);assert.equal(reads,0);
  const response=await serve(new Request(base,{method:'POST',headers:{Authorization:'Bearer test'},body:bytes}));assert.equal(response.status,201);
  const result=await serve(new Request(base+'/'+asset.sha256,{headers:{Authorization:'Bearer test'}}));assert.equal(result.status,200);assert.deepEqual(new Uint8Array(await result.arrayBuffer()),bytes);
  const conditional={'If-None-Match':result.headers.get('etag')};
  assert.equal(result.headers.get('Cache-Control'),'private, no-cache');
  assert.equal((await serve(new Request(base+'/'+asset.sha256,{headers:{Authorization:'Bearer test',...conditional}}))).status,304);
  assert.equal((await serve(new Request(base+'/'+asset.sha256,{headers:conditional}))).status,403);
  assert.equal(reads,2);

});

test('truncated PNG and tampered chunk contents fail before storing',async()=>{
  await assert.rejects(()=>describeProjectImage(bytes.slice(0,24)),/incomplete|truncated/);
  const bad=bytes.slice();bad[20]^=1;await assert.rejects(()=>describeProjectImage(bad),/checksum/);
});

test('indexed PNG without a palette and unknown critical chunks are rejected',async()=>{
  const indexed=bytes.slice();indexed[25]=3;new DataView(indexed.buffer).setUint32(29,crc32(indexed.subarray(12,29)));
  await assert.rejects(()=>describeProjectImage(indexed),/palette/);
  const chunk=new Uint8Array(12);chunk.set(new TextEncoder().encode('ABCD'),4);new DataView(chunk.buffer).setUint32(8,crc32(chunk.subarray(4,8)));
  const unknown=new Uint8Array(bytes.length+chunk.length);unknown.set(bytes.subarray(0,33));unknown.set(chunk,33);unknown.set(bytes.subarray(33),45);
  await assert.rejects(()=>describeProjectImage(unknown),/critical chunk/);
});

function grayscalePng(width,height,interlace,scanlines) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width,0);
  header.writeUInt32BE(height,4);
  header[8] = 8;
  header[12] = interlace;
  function chunk(type,data) {
    const result = Buffer.alloc(12+data.length);
    result.writeUInt32BE(data.length,0);
    result.write(type,4);
    data.copy(result,8);
    result.writeUInt32BE(crc32(result.subarray(4,-4)),result.length-4);
    return result;
  }
  return Buffer.concat([bytes.subarray(0,8),chunk('IHDR',header),chunk('IDAT',deflateSync(scanlines)),chunk('IEND',Buffer.alloc(0))]);
}

test('PNG filter positions follow wide scanlines and variable-width interlace passes', async () => {
  for (const [width,height,interlace,rowWidths] of [
    [131072,3,0,[131072,131072,131072]],
    [4,4,1,[1,1,2,2,2,4,4]], // Nonempty Adam7 passes on a 4 × 4 image.
  ]) {
    const pixels = Buffer.concat(rowWidths.map(size => Buffer.concat([Buffer.from([4]),Buffer.alloc(size,255)])));
    const png = data => grayscalePng(width,height,interlace,data);
    const asset = await describeProjectImage(png(pixels));
    assert.deepEqual([asset.width,asset.height],[width,height]);
    await assert.rejects(describeProjectImage(png(pixels.subarray(0,-1))),/does not match dimensions/);
    await assert.rejects(describeProjectImage(png(Buffer.concat([pixels,Buffer.from([0])]))),/exceeds dimensions/);
    pixels[pixels.length-rowWidths.at(-1)-1] = 5;
    await assert.rejects(describeProjectImage(png(pixels)),/Invalid PNG filter/);
  }
});

// Independently encoded 3 × 2 fixtures (baseline JPEG, lossy, lossless and animated WebP).
const samples = [
  ['image/jpeg', '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAACAAMDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCCAI0Zf//Z'],
  ['image/webp', 'UklGRjgAAABXRUJQVlA4ICwAAACQAQCdASoDAAIAAgA0JaACdLoAA5gA/u8pR8TxdvIb/6MP/xpH/GkfDmAAAA=='],
  ['image/webp', 'UklGRhwAAABXRUJQVlA4TBAAAAAvAkAAAAdQwChg/wMR0f8A'],
  ['image/webp', 'UklGRr4AAABXRUJQVlA4WAoAAAACAAAAAgAAAQAAQU5JTQYAAAD/////AABBTk1GRAAAAAAAAAAAAAIAAAEAAGQAAAJWUDggLAAAAJABAJ0BKgMAAgACADQloAJ0ugADmAD+7ylHxPF28hv/ow//Gkf8aR8OYAAAQU5NRkYAAAAAAAAAAAACAAABAABkAAAAVlA4IC4AAADUAQCdASoDAAIAAAA0JaACdLoB+AADsAD+9Q5f/wZ34M78Gd/3R/+B/WK0qAAA'],
];

test('decoded JPEG and WebP assets report their original dimensions', async () => {
  for (const [mimeType, data] of samples) {
    const asset = await describeProjectImage(Buffer.from(data,'base64'));
    assert.deepEqual([asset.mimeType, asset.width, asset.height], [mimeType, 3, 2]);
  }
});

test('invalid JPEG and WebP images are rejected before storage', async () => {
  const serve = createProjectAssetService({projectId:'fixture', authorize:() => true,
    backend:{put:() => assert.fail('Invalid image reached storage')}});
  const jpeg = Buffer.from(samples[0][1], 'base64');
  const webp = Buffer.from(samples[1][1], 'base64');
  const animation = Buffer.from(samples[3][1], 'base64');
  // Preserve the outer container while removing the image or corrupting a later frame.
  const missingScan = Buffer.concat([jpeg.subarray(0, jpeg.indexOf(Buffer.from([255,218]))), jpeg.subarray(-2)]);
  const noBitstream = Buffer.from(webp);
  noBitstream.write('JUNK',12);
  const invalidFrame = Buffer.from(animation);
  invalidFrame[invalidFrame.lastIndexOf('VP8 ') + 11] = 0;
  for (const body of [missingScan, noBitstream, invalidFrame, webp.subarray(0,-1)]) {
    const response = await serve(new Request('https://example.com/api/projects/fixture/assets', {method:'POST', body}));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'invalid_image');
  }
});

test('a changed account cannot upload an image for the previous editor', async () => {
  const stored=[];
  const serve=createProjectAssetService({projectId:'sample',authorize:()=>({actor:{id:'bob',issuer:'test'}}),
    backend:{put:asset=>stored.push(asset)}});
  function upload(editor) {
    return serve(new Request('https://example.com/api/projects/sample/assets',{
      method:'POST',body:Buffer.from(samples[1][1],'base64'),headers:{'X-Turnkey-Editor':editor}
    }));
  }
  const request=await upload(encodeURIComponent(JSON.stringify(['test','alice'])));
  assert.equal(request.status,409);
  assert.equal((await request.json()).code,'editor_changed');
  assert.equal((await upload('%')).status,400);
  assert.equal(stored.length,0);
  assert.equal((await upload(encodeURIComponent(JSON.stringify(['test','bob'])))).status,201);
  assert.equal(stored.length,1);
});
