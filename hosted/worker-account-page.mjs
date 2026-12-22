// An independently deployed account service can still serve the old policies
// on its HTML pages that link /app/house.css. Leave newer policies untouched.
const loginPolicies = [
  "default-src 'none'; style-src 'self'; frame-ancestors 'none'",
  "default-src 'none'; style-src 'self'; img-src 'self'; frame-ancestors 'none'",
];
const consentPolicies = loginPolicies.map(policy => policy + "; base-uri 'none'");

export async function fetchAccountPage(directory, request, pathname) {
  const response = await directory.fetch(request);
  if (request.method !== 'GET' || response.headers.get('Content-Type') !== 'text/html; charset=utf-8')
    return response;
  const policy = response.headers.get('Content-Security-Policy');
  const login = pathname === '/auth/google/callback' && [400, 403, 502].includes(response.status) && loginPolicies.includes(policy);
  const consent = /^\/oauth\/(?:account|projects\/[\w-]+)\/authorize$/.test(pathname) &&
    response.status === 200 && consentPolicies.includes(policy);
  if (!login && !consent) return response;
  const result = new Response(response.body, response);
  result.headers.set('Content-Security-Policy', policy + "; font-src 'self'");
  return result;
}
