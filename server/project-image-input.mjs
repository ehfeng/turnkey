import { DesignError } from '../shared/design.mjs';

export const maxProjectImageBytes = 32 * 1024 * 1024;
const tooLarge = () => new DesignError(413, 'too_large', 'Image exceeds 32 MiB.');

// Use the same streamed byte limit for binary HTTP uploads and chat attachments.
export async function readProjectImageBody(message) {
  if (Number(message.headers.get('Content-Length')) > maxProjectImageBytes) {
    await message.body?.cancel();
    throw tooLarge();
  }
  const reader = message.body?.getReader();
  if (!reader) throw new DesignError(400, 'invalid_image', 'Missing image.');
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxProjectImageBytes) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function downloadProjectImage(file, origins = ['https://files.oaiusercontent.com']) {
  const url = URL.parse(file.download_url);
  if (!url || url.protocol !== 'https:' || url.username || url.password || !Array.isArray(origins) || !origins.includes(url.origin)) {
    throw new DesignError(400, 'unsupported_file_origin', 'Use an attachment from a configured file host or send imageBase64.');
  }
  // The download URL already grants access to this file. Never forward project
  // credentials or follow redirects beyond the selected origin.
  try {
    const response = await fetch(url, {credentials:'omit', redirect:'error', signal:AbortSignal.timeout(30_000)});
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Download failed');
    }
    return await readProjectImageBody(response);
  } catch (error) {
    if (error instanceof DesignError) throw error;
    throw new DesignError(400, 'attachment_unavailable', 'Could not download the attachment. Select it again or send imageBase64.');
  }
}
