/**
 * Admin API: load/save content to KV (TEM_USERS namespace with 'admin:' prefix) for Morgan's easy content editing.
 * The admin page at /admin/ talks to this endpoint.
 * Flow:
 * - GET /api/admin?model=rates|tours|posts → load current JSON from KV (admin:site, admin:rates, etc.)
 * - POST /api/admin with action=save → write JSON to KV (admin:site, etc.)
 * - POST /api/admin with action=publish → write JSON to KV and set publish_pending flag (admin:publish_pending)
 *
 * KV namespace: TEM_USERS (reuse existing)
 * Keys: admin:site, admin:rates, admin:tours, admin:posts, admin:publish_pending (boolean timestamp)
 *
 * Note: On first load, returns seed data from src/data JSON files if KV is empty.
 */

import siteSeed from '../../src/data/site.json';
import ratesSeed from '../../src/data/rates.json';
import toursSeed from '../../src/data/tours.json';
import postsSeed from '../../src/data/posts.json';
import gallerySeed from '../../src/data/gallery.json';
import servicesSeed from '../../src/data/services.json';
import videosSeed from '../../src/data/videos.json';
import { isAdmin, unauthorized } from '../../src/server/admin-auth.js';

const BUNNY_LIBRARY_ID = '741179';
const BUNNY_CDN_HOST = 'vz-9f09aa26-0a1.b-cdn.net';
const BUNNY_VIDEO_API = 'https://video.bunnycdn.com';

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}


export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const model = url.searchParams.get('model');
  const action = url.searchParams.get('action');

  if (action === 'export') {
    // Export all admin content for the publish workflow. Read-only and public:
    // it only contains what the built site shows anyway.
    return await handleExport(env);
  }

  // Everything else (loading the editor, save, publish, video upload) needs
  // a valid admin login (signed cookie set by /__auth in _middleware.js).
  if (!(await isAdmin(request, env))) return unauthorized();

  if (request.method === 'GET') {
    // Load content for the admin UI
    return await handleGet(env, model);
  } else if (request.method === 'POST') {
    // Save or publish
    try {
      const body = await request.json();
      if (body.action === 'save') {
        return await handleSave(env, body.data);
      } else if (body.action === 'publish') {
        return await handlePublish(env, body.data);
      } else if (body.action === 'create_video_upload') {
        return await handleCreateVideoUpload(env, request, body);
      } else if (body.action === 'video_status') {
        return await handleVideoStatus(env, request, body);
      } else {
        return Response.json({ error: 'Invalid action' }, { status: 400 });
      }
    } catch (e) {
      return Response.json({ error: 'Invalid JSON: ' + e.message }, { status: 400 });
    }
  } else {
    return Response.json({ error: 'Method not allowed' }, { status: 405 });
  }
}

async function handleExport(env) {
  // Export all admin content for the deployer script
  // Reads admin:site, admin:rates, admin:tours, admin:posts from KV
  // Falls back to seed data if not yet published
  // Returns combined JSON
  try {
    const result = {};
    
    // site
    let value = await env.TEM_USERS.get('admin:site');
    result.site = value ? JSON.parse(value) : siteSeed;
    
    // rates
    value = await env.TEM_USERS.get('admin:rates');
    result.rates = value ? JSON.parse(value) : ratesSeed;
    
    // tours
    value = await env.TEM_USERS.get('admin:tours');
    result.tours = value ? JSON.parse(value) : toursSeed;
    
    // posts
    value = await env.TEM_USERS.get('admin:posts');
    result.posts = value ? JSON.parse(value) : postsSeed;

    // gallery
    value = await env.TEM_USERS.get('admin:gallery');
    result.gallery = value ? JSON.parse(value) : gallerySeed;

    // services
    value = await env.TEM_USERS.get('admin:services');
    result.services = value ? JSON.parse(value) : servicesSeed;

    // videos
    value = await env.TEM_USERS.get('admin:videos');
    result.videos = value ? JSON.parse(value) : videosSeed;

    // Include publish timestamp if set
    const pending = await env.TEM_USERS.get('admin:publish_pending');
    result.publishPending = pending ? parseInt(pending, 10) : 0;
    return Response.json(result);
  } catch (e) {
    return Response.json({ error: 'Export failed: ' + e.message }, { status: 500 });
  }
}

async function handleGet(env, model) {
  // Load from KV, or fall back to seed data if not yet published
  const available = ['site', 'rates', 'tours', 'posts', 'gallery', 'services', 'videos'];
  if (model && !available.includes(model)) {
    return Response.json({ error: 'Invalid model' }, { status: 400 });
  }

  // Try to load from KV
  try {
    if (model) {
      const value = await env.TEM_USERS.get('admin:' + model);
      if (value) {
        const parsed = JSON.parse(value);
        if (model === 'posts') {
          const postsArr = Array.isArray(parsed) ? parsed : (parsed.posts || []);
          const categories = (parsed && !Array.isArray(parsed) && parsed.categories) || postsSeed.categories;
          return Response.json({ posts: postsArr, categories });
        }
        return Response.json(parsed);
      } else {
        // KV not yet seeded: return seed data from JSON files
        if (model === 'site') {
          return Response.json(siteSeed);
        } else if (model === 'rates') {
          return Response.json(ratesSeed);
        } else if (model === 'tours') {
          return Response.json(toursSeed);
        } else if (model === 'posts') {
          return Response.json(postsSeed);
        } else if (model === 'gallery') {
          return Response.json(gallerySeed);
        } else if (model === 'services') {
          return Response.json(servicesSeed);
        } else if (model === 'videos') {
          return Response.json(videosSeed);
        }
      }
    } else {
      // Return list of models
      return Response.json({ models: available });
    }
  } catch (e) {
    return Response.json({ error: 'KV error: ' + e.message }, { status: 500 });
  }
}

async function handleSave(env, data) {
  // data is a flat key-value object from the admin form
  // We need to merge it into the correct model structures
  // For simplicity, we expect the admin to send the full model object for each changed model
  // The client will serialize the current form state and send it as { model: { ... } }
  // Here, we support direct model keys: { site: {...}, rates: {...}, tours: [...], posts: {...} }

  try {
    if (data.site) {
      await env.TEM_USERS.put('admin:site', JSON.stringify(data.site));
    }
    if (data.rates) {
      await env.TEM_USERS.put('admin:rates', JSON.stringify(data.rates));
    }
    if (data.tours) {
      await env.TEM_USERS.put('admin:tours', JSON.stringify(data.tours));
    }
    if (data.posts) {
      await env.TEM_USERS.put('admin:posts', JSON.stringify(data.posts));
    }
    if (data.gallery) {
      await env.TEM_USERS.put('admin:gallery', JSON.stringify(data.gallery));
    }
    if (data.services) {
      await env.TEM_USERS.put('admin:services', JSON.stringify(data.services));
    }
    if (data.videos) {
      await env.TEM_USERS.put('admin:videos', JSON.stringify(data.videos));
    }
    return Response.json({ success: true });
  } catch (e) {
    return Response.json({ error: 'Save failed: ' + e.message }, { status: 500 });
  }
}

async function handlePublish(env, data) {
  // Same as save, plus set publish_pending flag
  const saveResult = await handleSave(env, data);
  if (!saveResult.ok) return saveResult;

  try {
    const timestamp = Date.now();
    await env.TEM_USERS.put('admin:publish_pending', timestamp.toString());

    // Instantly trigger the GitHub Actions publish workflow so edits go live
    // in a couple of minutes. If the token is missing/revoked, the workflow's
    // 15-minute schedule still picks the change up, so we never hard-fail here.
    try {
      if (env.GITHUB_DISPATCH_TOKEN) {
        await fetch('https://api.github.com/repos/linsaymorgan89/Web/dispatches', {
          method: 'POST',
          headers: {
            'Authorization': 'Bearer ' + env.GITHUB_DISPATCH_TOKEN,
            'Accept': 'application/vnd.github+json',
            'Content-Type': 'application/json',
            'User-Agent': 'tem-admin-publish',
          },
          body: JSON.stringify({ event_type: 'publish' }),
        });
      }
    } catch (dispatchErr) {
      // non-fatal: scheduled run will still publish
    }

    return Response.json({ success: true, publishedAt: timestamp });
  } catch (e) {
    return Response.json({ error: 'Publish flag failed: ' + e.message }, { status: 500 });
  }
}

async function handleCreateVideoUpload(env, request, body) {
  if (!(await isAdmin(request, env))) return unauthorized();
  const apiKey = env.BUNNY_STREAM_API_KEY;
  if (!apiKey) return Response.json({ error: 'Bunny not configured' }, { status: 500 });
  const title = (body.title || 'Untitled').toString().slice(0, 200);
  try {
    const createRes = await fetch(`${BUNNY_VIDEO_API}/library/${BUNNY_LIBRARY_ID}/videos`, {
      method: 'POST',
      headers: { AccessKey: apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ title }),
    });
    if (!createRes.ok) {
      const t = await createRes.text();
      return Response.json({ error: 'Bunny create failed: ' + createRes.status + ' ' + t }, { status: 502 });
    }
    const created = await createRes.json();
    const guid = created.guid;
    const expire = Math.floor(Date.now() / 1000) + 3600;
    const signature = await sha256Hex(`${BUNNY_LIBRARY_ID}${apiKey}${expire}${guid}`);
    return Response.json({ guid, libraryId: BUNNY_LIBRARY_ID, signature, expire });
  } catch (e) {
    return Response.json({ error: 'Create upload failed: ' + e.message }, { status: 500 });
  }
}

async function handleVideoStatus(env, request, body) {
  if (!(await isAdmin(request, env))) return unauthorized();
  const apiKey = env.BUNNY_STREAM_API_KEY;
  if (!apiKey) return Response.json({ error: 'Bunny not configured' }, { status: 500 });
  const guid = (body.guid || '').toString();
  if (!guid) return Response.json({ error: 'Missing guid' }, { status: 400 });
  try {
    const res = await fetch(`${BUNNY_VIDEO_API}/library/${BUNNY_LIBRARY_ID}/videos/${guid}`, {
      headers: { AccessKey: apiKey, Accept: 'application/json' },
    });
    if (!res.ok) return Response.json({ error: 'Bunny status failed: ' + res.status }, { status: 502 });
    const v = await res.json();
    return Response.json({
      status: v.status,
      ready: v.status === 4,
      failed: v.status === 5,
      length: v.length || 0,
      title: v.title || '',
      guid: v.guid,
      thumbnail: `https://${BUNNY_CDN_HOST}/${v.guid}/thumbnail.jpg`,
    });
  } catch (e) {
    return Response.json({ error: 'Status failed: ' + e.message }, { status: 500 });
  }
}
