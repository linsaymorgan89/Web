// Admin login for /admin and the write side of /api/admin.
//
// The password and the signing key live ONLY in Cloudflare Pages encrypted
// env vars (ADMIN_PASSWORD, ADMIN_SESSION_KEY), never in this public repo.
// The login cookie is signed (HMAC-SHA256) and expires after 30 days.
// Changing ADMIN_PASSWORD logs everyone out. If either env var is missing,
// the admin stays locked (fails closed).

export const SESSION_COOKIE = 'tem_admin';
export const SESSION_DAYS = 30;

const enc = new TextEncoder();

function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacHex(keyStr, msg) {
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(keyStr), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
}

async function sha256Hex(s) {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
}

// constant-time string compare (compares SHA-256 digests so lengths match)
async function safeEqual(a, b) {
  const [x, y] = await Promise.all([sha256Hex(String(a)), sha256Hex(String(b))]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

export function adminConfigured(env) {
  return Boolean(env && env.ADMIN_PASSWORD && env.ADMIN_SESSION_KEY);
}

export async function checkPassword(env, submitted) {
  if (!adminConfigured(env) || !submitted) return false;
  return safeEqual(submitted, env.ADMIN_PASSWORD);
}

async function signature(env, exp) {
  const pw = await sha256Hex(env.ADMIN_PASSWORD);
  return hmacHex(env.ADMIN_SESSION_KEY, 'v1|' + exp + '|' + pw);
}

export async function makeSessionCookie(env) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400;
  const value = exp + '.' + (await signature(env, exp));
  return `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`;
}

function readCookie(request, name) {
  for (const part of (request.headers.get('cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > -1 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

export async function isAdmin(request, env) {
  if (!adminConfigured(env)) return false;
  const v = readCookie(request, SESSION_COOKIE);
  const m = v.match(/^(\d{9,12})\.([0-9a-f]{64})$/);
  if (!m) return false;
  const exp = Number(m[1]);
  if (exp < Math.floor(Date.now() / 1000)) return false;
  return safeEqual(m[2], await signature(env, exp));
}

export function unauthorized() {
  return Response.json(
    { error: 'Your admin login has expired. Reload the page and log in again.' },
    { status: 401, headers: { 'cache-control': 'no-store' } }
  );
}
