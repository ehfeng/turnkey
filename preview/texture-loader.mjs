// WebGL ignores the pixel unpack flags on ImageBitmap uploads. Apply them
// during decode only when every texture using the image agrees.
function bitmapOrientations(textures) {
  const orientations = new Map();
  for (const { image, flipY = true, premultiplyAlpha = false, colorSpace = '' } of textures) {
    const compatible = typeof flipY === 'boolean' && premultiplyAlpha === false &&
      ['', 'srgb', 'srgb-linear'].includes(colorSpace) &&
      (!orientations.has(image) || orientations.get(image) === flipY);
    orientations.set(image, compatible ? flipY : null);
  }
  return orientations;
}

function bitmapSource(THREE, bitmap, url) {
  const source = new THREE.TextureSource(bitmap);
  // Serializing a pre-flipped bitmap through a canvas would flip it a second
  // time on re-load. Keep the original encoded image for Three's JSON export.
  source.toJSON = function (meta) {
    if (this.data !== bitmap) return THREE.TextureSource.prototype.toJSON.call(this, meta);
    if (meta?.images?.[this.uuid]) return meta.images[this.uuid];
    const image = { uuid: this.uuid, url };
    if (meta?.images) meta.images[this.uuid] = image;
    return image;
  };
  return source;
}

export function createTextureLoader(THREE, maxTextureSize = Infinity) {
  const loader = new THREE.ObjectLoader();
  const parseAsync = loader.parseAsync;
  const bitmaps = new Set();
  const pending = [];
  let active = 0, disposed = false;

  // Bound temporary buffers across concurrent assets in this stage.
  async function decode(url, header, flipY, cancelled) {
    if (active >= 8) await new Promise(resolve => pending.push(resolve));
    else active++;
    try {
      if (cancelled()) return;
      const bytes = Uint8Array.fromBase64(url.slice(header[0].length));
      return await createImageBitmap(new Blob([bytes], { type: header[1] }), {
        imageOrientation: flipY ? 'flipY' : 'from-image',
        premultiplyAlpha: 'none',
        colorSpaceConversion: 'none',
      });
    } catch {
      // Let Three try its usual image loader, including its error handling.
      return undefined;
    } finally {
      const next = pending.shift();
      if (next) next();
      else active--;
    }
  }

  loader.parseAsync = async function (document) {
    if (disposed) throw new Error('Texture loader disposed');
    if (!document.images?.length || !document.textures?.length ||
        typeof createImageBitmap !== 'function' || typeof Uint8Array.fromBase64 !== 'function') {
      return parseAsync.call(loader, document);
    }
    const orientations = bitmapOrientations(document.textures);
    const created = [];
    let failed = false;
    const cancelled = () => disposed || failed;

    async function parseImage(image) {
      const flipY = orientations.get(image.uuid);
      const header = typeof flipY === 'boolean' && typeof image.url === 'string' &&
        /^data:(image\/(?:jpeg|png|webp));base64,/i.exec(image.url);
      if (header) {
        const bitmap = await decode(image.url, header, flipY, cancelled);
        if (cancelled()) {
          bitmap?.close();
          throw new Error('Texture load cancelled');
        }
        // Three resizes oversized textures via a canvas, which would apply
        // the current WebGL unpack flags again to the pre-oriented pixels.
        if (bitmap && (bitmap.width > maxTextureSize || bitmap.height > maxTextureSize)) {
          bitmap.close();
        } else if (bitmap) {
          created.push(bitmap);
          bitmaps.add(bitmap);
          return [image.uuid, bitmapSource(THREE, bitmap, image.url)];
        }
      }
      const images = await loader.parseImagesAsync([image]);
      return [image.uuid, images[image.uuid]];
    }

    // ObjectLoader passes only images to this hook. Isolate the texture
    // settings for each concurrent parse without copying Three's parser.
    const parser = Object.create(loader);
    parser.parseImagesAsync = async images => Object.fromEntries(await Promise.all(images.map(parseImage)));
    try {
      const object = await parseAsync.call(parser, document);
      if (disposed) throw new Error('Texture loader disposed');
      return object;
    } catch (error) {
      failed = true;
      for (const bitmap of created) if (bitmaps.delete(bitmap)) bitmap.close();
      throw error;
    }
  };

  // Keep pixels for later texture uploads, including WebGL context restore.
  loader.dispose = () => {
    disposed = true;
    for (const bitmap of bitmaps) bitmap.close();
    bitmaps.clear();
  };
  return loader;
}
