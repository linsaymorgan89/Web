// Deploy-token broker for the GitHub "Publish site" workflow.
//
// The workflow proves who it is with a GitHub Actions OIDC token (signed by
// GitHub, valid ~5 minutes). If the token really comes from the publish.yml
// workflow on the main branch of linsaymorgan89/Web, this returns the
// Cloudflare Pages deploy token stored in this project's encrypted env var
// PAGES_DEPLOY_TOKEN. Anything else gets 401. This lets GitHub deploy without
// a GitHub repository secret.

const ISSUER = 'https://token.actions.githubusercontent.com';
const JWKS_URL = ISSUER + '/.well-known/jwks';
const AUDIENCE = 'theeroticmorgan-deploy';
const REPO = 'linsaymorgan89/Web';
const REPO_ID = '1337930756';
const WORKFLOW_REF = REPO + '/.github/workflows/publish.yml@refs/heads/main';
const EVENTS = ['push', 'schedule', 'workflow_dispatch', 'repository_dispatch'];

let jwksCache = null;
let jwksAt = 0;

function b64urlToBytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function getJwks(force) {
  if (!force && jwksCache && Date.now() - jwksAt < 3600e3) return jwksCache;
  const r = await fetch(JWKS_URL, { cf: { cacheTtl: 3600 } });
  if (!r.ok) throw new Error('jwks fetch failed');
  jwksCache = (await r.json()).keys || [];
  jwksAt = Date.now();
  return jwksCache;
}

async function verify(jwt) {
  const parts = jwt.split('.');
  if (parts.length !== 3) throw new Error('malformed');
  const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0])));
  if (header.alg !== 'RS256' || !header.kid) throw new Error('bad header');
  let jwk = (await getJwks(false)).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await getJwks(true)).find((k) => k.kid === header.kid);
  if (!jwk) throw new Error('unknown key');
  const key = await crypto.subtle.importKey(
    'jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']
  );
  const ok = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5', key, b64urlToBytes(parts[2]),
    new TextEncoder().encode(parts[0] + '.' + parts[1])
  );
  if (!ok) throw new Error('bad signature');
  const c = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1])));
  const now = Math.floor(Date.now() / 1000);
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (c.iss !== ISSUER) throw new Error('iss');
  if (!aud.includes(AUDIENCE)) throw new Error('aud');
  if (typeof c.exp !== 'number' || c.exp < now - 30) throw new Error('expired');
  if (typeof c.nbf === 'number' && c.nbf > now + 60) throw new Error('nbf');
  if (c.repository !== REPO || String(c.repository_id) !== REPO_ID) throw new Error('repo');
  if (c.ref !== 'refs/heads/main') throw new Error('ref');
  if (c.workflow_ref !== WORKFLOW_REF) throw new Error('workflow');
  if (!EVENTS.includes(c.event_name)) throw new Error('event');
  return c;
}

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

export async function onRequestPost({ request, env }) {
  const auth = request.headers.get('authorization') || '';
  const m = auth.match(/^Bearer\s+(\S+)$/i);
  if (!m) return json({ ok: false, error: 'unauthorized' }, 401);
  try {
    await verify(m[1]);
  } catch (e) {
    return json({ ok: false, error: 'unauthorized' }, 401);
  }
  if (!env.PAGES_DEPLOY_TOKEN) return json({ ok: false, error: 'not configured' }, 503);
  return json({ ok: true, token: env.PAGES_DEPLOY_TOKEN }, 200);
}

export async function onRequest() {
  return json({ ok: false, error: 'method not allowed' }, 405);
}
