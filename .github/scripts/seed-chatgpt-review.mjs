import {pathToFileURL} from 'node:url';
import {validSlug} from '../../shared/project-slug.mjs';
import {mapleHouse, verifyMapleHouse} from '../../tests/fixtures/maple-house.mjs';

export async function reviewHome(args, env, send = fetch) {
  const [action, slug = 'maple'] = args;
  if (args.length > 2 || !['--seed-empty-account','--verify'].includes(action) || !validSlug(slug))
    throw Error('Usage: node .github/scripts/seed-chatgpt-review.mjs --seed-empty-account|--verify [slug]');
  // Deliberately ignore normal development credentials and project endpoints.
  const {TURNKEY_REVIEW_MCP_URL:url, TURNKEY_REVIEW_TOKEN:token} = env;
  const endpoint = URL.parse(url);
  if (endpoint?.protocol !== 'https:' || url !== endpoint.origin+'/mcp')
    throw Error('Set TURNKEY_REVIEW_MCP_URL to the exact HTTPS account endpoint ending in /mcp.');
  if (!token || /\s/.test(token)) throw Error('Supply a dedicated TURNKEY_REVIEW_TOKEN.');
  let id = 0;
  const rpc = (method, params = {}) => send(url, {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(30_000),
    headers:{Authorization:'Bearer '+token, 'Content-Type':'application/json',
      Accept:'application/json, text/event-stream', 'MCP-Protocol-Version':'2025-06-18'},
    body:JSON.stringify({jsonrpc:'2.0', id:++id, method, params}),
  });
  if (action === '--seed-empty-account') await mapleHouse(rpc, slug);
  try {
    await verifyMapleHouse(rpc, endpoint.origin, slug);
  } catch {
    // Assertion errors can include private server responses.
    throw Error('Verification failed. Check the grant, account, slug, tool catalog and saved revisions.');
  }
  return 'Verified Maple House at '+endpoint.origin+'/'+slug+' with 18 m² across two rooms and both saved edits.';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(await reviewHome(process.argv.slice(2), process.env)); }
  catch (error) {
    console.error(error instanceof TypeError || error instanceof SyntaxError ? 'Check the MCP endpoint and its response.' : error.message);
    process.exitCode = 1;
  }
}
