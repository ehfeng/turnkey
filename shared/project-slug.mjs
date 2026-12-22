// One path segment, shared by browser suggestions and directory claims.
const reserved = new Set([
  'api', 'app', 'auth', 'design', 'edit', 'mcp', 'new', 'oauth', 'read-only', 'sign-in', 'sign-out', 'workspace',
]);

export function suggestSlug(name) {
  return name.normalize('NFKD').replace(/\p{Mark}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').slice(0, 63).replace(/^-|-$/g, '');
}

export function validSlug(slug) {
  return slug.length > 0 && slug.length <= 63 && slug === suggestSlug(slug) && !reserved.has(slug);
}
