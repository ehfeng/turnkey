// Private, negotiated input transport. Each record is a 64-byte digest,
// a big-endian uint32 payload length and exactly that many bytes.
export const packetLimit=16;
export const smallAssetLimit=65536;
const header=68;
export const packetByteLimit=packetLimit*(header+smallAssetLimit);
const digest=/^[a-f0-9]{64}$/;
const invalid=()=>Object.assign(Error('Invalid input asset packet.'),{status:400});

export function encodeAssetPacket(entries) {
  if(!Array.isArray(entries) || !entries.length || entries.length>packetLimit) throw invalid();
  const seen=new Set();
  let size=0;
  for(const entry of entries) {
    if(!Array.isArray(entry) || entry.length!==2) throw invalid();
    const [sha,bytes]=entry;
    if(typeof sha!=='string' || !digest.test(sha) || seen.has(sha) ||
      !(bytes instanceof Uint8Array) || bytes.length>smallAssetLimit) throw invalid();
    seen.add(sha);
    size+=header+bytes.length;
  }
  const packet=new Uint8Array(size),view=new DataView(packet.buffer),encoder=new TextEncoder();
  let offset=0;
  for(const [sha,bytes] of entries) {
    packet.set(encoder.encode(sha),offset);
    view.setUint32(offset+64,bytes.length);
    packet.set(bytes,offset+header);
    offset+=header+bytes.length;
  }
  return packet;
}

export function decodeAssetPacket(packet) {
  if(!(packet instanceof Uint8Array) || !packet.length || packet.length>packetByteLimit) throw invalid();
  const view=new DataView(packet.buffer,packet.byteOffset,packet.byteLength);
  const entries=new Map();
  for(let offset=0;offset<packet.length;) {
    if(entries.size===packetLimit || offset+header>packet.length) throw invalid();
    const sha=String.fromCharCode(...packet.subarray(offset,offset+64));
    const size=view.getUint32(offset+64);
    offset+=header;
    if(!digest.test(sha) || entries.has(sha) || size>smallAssetLimit || offset+size>packet.length) throw invalid();
    entries.set(sha,packet.subarray(offset,offset+size));
    offset+=size;
  }
  return entries;
}
