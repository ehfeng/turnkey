// Frozen viewers build their own URLs and cannot import the current loader.
// Only adapt their first simple GET of each selected model file. Requests
// for evidence, drafts, APIs and all other documents use normal fetch.
const {member, output} = document.body.dataset;
const key = /^\/api\/review-model\/[^/]+\/[a-f0-9]{64}\/(cache-v\d+-[a-f0-9]{64})\/$/.exec(output)?.[1];
if (member === 'true' && key) {
  const original = window.fetch.bind(window);
  const requested = new Set();
  window.fetch = (input, options) => {
    if (typeof input === 'string' && input.startsWith(output) &&
        /^(scene\.json|blobs\/[a-f0-9]{64})$/.test(input.slice(output.length)) &&
        !requested.has(input) && !options?.headers && !options?.cache &&
        (!options?.method || options.method === 'GET')) {
      requested.add(input);
      return original(input, {...options, cache:'force-cache', headers:{'X-Turnkey-View':key}});
    }
    return original(input, options);
  };
}
