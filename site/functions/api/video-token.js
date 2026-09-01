// Public endpoint: returns a short-lived signed Bunny Stream embed URL for a video guid.
// The token security key stays server-side. token = sha256hex(tokenKey + guid + expires)
const BUNNY_LIBRARY_ID = '741179';

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const guid = (url.searchParams.get('guid') || '').trim();
  if (!guid || !/^[a-f0-9-]{20,}$/i.test(guid)) {
    return Response.json({ error: 'Invalid guid' }, { status: 400 });
  }
  const tokenKey = env.BUNNY_STREAM_TOKEN_KEY;
  const base = `https://iframe.mediadelivery.net/embed/${BUNNY_LIBRARY_ID}/${guid}`;
  if (!tokenKey) {
    // Token auth not yet configured: unsigned embed so the page still works.
    return Response.json({ url: `${base}?autoplay=true&preload=true`, signed: false });
  }
  const expires = Math.floor(Date.now() / 1000) + 6 * 3600;
  const token = await sha256Hex(`${tokenKey}${guid}${expires}`);
  return Response.json({ url: `${base}?token=${token}&expires=${expires}&autoplay=true&preload=true`, expires, signed: true });
}
