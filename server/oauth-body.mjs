// Enforce the same limit in the issuer and its public URL adapter, including
// when the request streams in without a Content-Length header.
export async function readOAuthBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > 16384) return null;
    chunks.push(chunk);
  }
  return new Blob(chunks);
}
