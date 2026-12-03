// rlch-manager.online Worker.
// Also: Discord login (/auth/*), download counts and endorsements (/api/stats, /api/endorse), and
// addon submissions (/api/submissions), stored in a D1 database bound as DB.
// Serves the static site from ./public, and /api/zip/<source> which fetches an addon author's
// latest zip from GitHub so the page can build a pack in the browser (GitHub's downloads don't
// allow cross-site fetches). Files always come from the author's own repo; nothing is stored here.
// Optional: add a GITHUB_TOKEN secret (a fine-grained token with no extra permissions) to raise
// GitHub's API limit from 60 to 5,000 lookups an hour.

const SOURCES = {
  milan:         { repo: 'Dizuyte/RLCH-Addons-Milan', type: 'release-source' },
  modifier:      { repo: 'FilstaNet/modifier-addons', type: 'release-asset', match: /^Modifier-Addons.*\.zip$/i },
  'r1-car':      { repo: 'r1nnit/My-Car-Presets-RLCH-ADDON', type: 'release-source' },
  'r1-pro':      { repo: 'r1nnit/Play-as-a-Pro-RLCH-ADDON', type: 'release-source' },
  'r1-colors':   { repo: 'r1nnit/Menu-Colors-RLCH-ADDON', type: 'release-source' },
  'r1-sim':      { repo: 'r1nnit/Sim-the-Rest-RLCH-ADDON', type: 'release-source' },
  awards:        { repo: 'JustAxou/First-Touch-Awards-Add-on', type: 'release-source' },
  records:       { repo: 'Peacestan/records-book', type: 'release-source' },
  kikubay:       { repo: 'Kikubay/RLC-MyAddon', type: 'release-asset', match: /\.zip$/i },
  'billy-staff': { repo: 'billyjackson7/youth-academy-staff-rework', type: 'repo-file', match: /^staff-rework.*\.zip$/i },
  'billy-youth': { repo: 'billyjackson7/youth-academy-staff-rework', type: 'repo-file', match: /^youth-academy.*\.zip$/i },
};

const UA = 'rlch-manager.online';

async function gh(path, env) {
  const headers = { 'User-Agent': UA, Accept: 'application/vnd.github+json' };
  if (env.GITHUB_TOKEN) headers.Authorization = 'Bearer ' + env.GITHUB_TOKEN;
  const r = await fetch('https://api.github.com' + path, { headers, cf: { cacheTtl: 600, cacheEverything: true } });
  if (!r.ok) {
    const e = new Error(`GitHub answered ${r.status} for ${path}`);
    e.status = r.status;
    throw e;
  }
  return r.json();
}

// -> { url, version }
async function locate(src, env) {
  if (src.type === 'release-source') {
    try {
      const rel = await gh(`/repos/${src.repo}/releases/latest`, env);
      return { url: `https://codeload.github.com/${src.repo}/zip/refs/tags/${encodeURIComponent(rel.tag_name)}`, version: rel.tag_name };
    } catch (e) {
      if (e.status !== 404) throw e;
      const repo = await gh(`/repos/${src.repo}`, env); // no release yet: default branch
      return { url: `https://codeload.github.com/${src.repo}/zip/refs/heads/${encodeURIComponent(repo.default_branch)}`, version: repo.default_branch };
    }
  }
  if (src.type === 'release-asset') {
    const rel = await gh(`/repos/${src.repo}/releases/latest`, env);
    const a = (rel.assets || []).find((x) => src.match.test(x.name));
    if (!a) throw new Error(`No matching zip in ${src.repo} ${rel.tag_name}`);
    return { url: a.browser_download_url, version: rel.tag_name };
  }
  if (src.type === 'repo-file') {
    const list = await gh(`/repos/${src.repo}/contents/`, env);
    const f = (Array.isArray(list) ? list : []).find((x) => x.type === 'file' && src.match.test(x.name));
    if (!f) throw new Error(`No matching zip in ${src.repo}`);
    return { url: f.download_url, version: f.name.replace(/\.zip$/i, '') };
  }
  throw new Error('Unknown source type');
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

// ---- Database (D1, bound as DB). Tables are created on first use, so there is nothing to migrate.
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS stats (addon TEXT PRIMARY KEY, downloads INTEGER NOT NULL DEFAULT 0, endorsements INTEGER NOT NULL DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS endorsements (addon TEXT NOT NULL, user TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (addon, user))',
  'CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT, avatar TEXT, first_seen TEXT, last_seen TEXT)',
  'CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user TEXT NOT NULL, expires INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS submissions (id TEXT PRIMARY KEY, status TEXT NOT NULL, at TEXT NOT NULL, data TEXT NOT NULL)',
];
let ready = null;
const db = (env) => ready || (ready = env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s))).then(() => env.DB, (e) => { ready = null; throw e; }));

const ADDON_ID = /^[a-z0-9][a-z0-9-]{1,47}$/;
const GH_URL = /^\s*(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?(?:[/?#].*)?\s*$/;

// ---- Sessions (Discord login). Cookie "rlch_session", 30 days, HttpOnly.
const SESSION_DAYS = 30;
const cookies = (request) => Object.fromEntries((request.headers.get('cookie') || '').split(/;\s*/).filter(Boolean).map((c) => { const i = c.indexOf('='); return [c.slice(0, i), decodeURIComponent(c.slice(i + 1))]; }));
const randomToken = () => { const b = new Uint8Array(32); crypto.getRandomValues(b); return [...b].map((x) => x.toString(16).padStart(2, '0')).join(''); };
const setCookie = (name, value, maxAge) => `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

async function currentUser(request, env) {
  const token = cookies(request).rlch_session;
  if (!token || !env.DB) return null;
  const d = await db(env);
  const row = await d.prepare('SELECT u.id, u.name, u.avatar FROM sessions s JOIN users u ON u.id = s.user WHERE s.token = ? AND s.expires > ?').bind(token, Date.now()).first();
  return row || null;
}
const adminIds = (env) => String(env.ADMIN_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
async function isAdmin(request, env, user) {
  if (env.ADMIN_KEY && request.headers.get('authorization') === 'Bearer ' + env.ADMIN_KEY) return true;
  const u = user === undefined ? await currentUser(request, env) : user;
  return !!(u && adminIds(env).includes(u.id));
}
// POSTs must come from this site (the session cookie is SameSite=Lax; this is a second check).
const sameOrigin = (request) => { const o = request.headers.get('origin'); return !o || o === new URL(request.url).origin; };

async function auth(request, env, url) {
  const origin = url.origin, redirect = origin + '/auth/callback';
  if (url.pathname === '/auth/login') {
    if (!env.DISCORD_CLIENT_ID || !env.DISCORD_CLIENT_SECRET) return json({ error: 'Discord login is not set up yet (DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET).' }, 503);
    const state = randomToken();
    const back = (url.searchParams.get('back') || '').replace(/[^#A-Za-z0-9-]/g, '').slice(0, 80);
    const q = new URLSearchParams({ client_id: env.DISCORD_CLIENT_ID, redirect_uri: redirect, response_type: 'code', scope: 'identify', state, prompt: 'none' });
    const h = new Headers({ location: 'https://discord.com/oauth2/authorize?' + q });
    h.append('set-cookie', setCookie('rlch_oauth', state + '|' + back, 600));
    return new Response(null, { status: 302, headers: h });
  }
  if (url.pathname === '/auth/callback') {
    const [state, back] = (cookies(request).rlch_oauth || '').split('|');
    const fail = (why) => new Response(null, { status: 302, headers: { location: '/#login-failed', 'set-cookie': setCookie('rlch_oauth', '', 0), 'x-reason': why } });
    if (!state || url.searchParams.get('state') !== state || !url.searchParams.get('code')) return fail('state');
    const tr = await fetch('https://discord.com/api/oauth2/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: env.DISCORD_CLIENT_ID, client_secret: env.DISCORD_CLIENT_SECRET, grant_type: 'authorization_code', code: url.searchParams.get('code'), redirect_uri: redirect }) });
    if (!tr.ok) return fail('token');
    const tok = await tr.json();
    const ur = await fetch('https://discord.com/api/users/@me', { headers: { authorization: 'Bearer ' + tok.access_token } });
    if (!ur.ok) return fail('user');
    const du = await ur.json();
    const name = du.global_name || du.username || 'Discord user';
    const avatar = du.avatar ? `https://cdn.discordapp.com/avatars/${du.id}/${du.avatar}.png?size=64` : '';
    const now = new Date().toISOString(), token = randomToken(), d = await db(env);
    await d.batch([
      d.prepare('INSERT INTO users (id, name, avatar, first_seen, last_seen) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, avatar = excluded.avatar, last_seen = excluded.last_seen').bind(String(du.id), name, avatar, now, now),
      d.prepare('INSERT INTO sessions (token, user, expires) VALUES (?, ?, ?)').bind(token, String(du.id), Date.now() + SESSION_DAYS * 864e5),
      d.prepare('DELETE FROM sessions WHERE expires < ?').bind(Date.now()),
    ]);
    const h = new Headers({ location: '/' + (back && back.startsWith('#') ? back : '') });
    h.append('set-cookie', setCookie('rlch_session', token, SESSION_DAYS * 86400));
    h.append('set-cookie', setCookie('rlch_oauth', '', 0));
    return new Response(null, { status: 302, headers: h });
  }
  if (url.pathname === '/auth/logout' && request.method === 'POST') {
    if (!sameOrigin(request)) return json({ error: 'Wrong origin.' }, 403);
    const token = cookies(request).rlch_session;
    if (token && env.DB) await (await db(env)).prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
    return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json', 'set-cookie': setCookie('rlch_session', '', 0) } });
  }
  return json({ error: 'Not found' }, 404);
}

// Reads the repo on GitHub: description, latest release, and any addon.json files (RLC Hub Addon Manager format).
async function inspect(owner, repo, env) {
  const info = { owner, repo, desc: '', release: '', addons: [], zips: [], scanned: false };
  const r = await gh(`/repos/${owner}/${repo}`, env);
  info.owner = r.owner && r.owner.login || owner;
  info.repo = r.name || repo;
  info.desc = r.description || '';
  try {
    const rel = await gh(`/repos/${owner}/${repo}/releases/latest`, env);
    info.release = rel.tag_name || '';
    info.zips = (rel.assets || []).filter((a) => /\.zip$/i.test(a.name)).map((a) => a.name).slice(0, 10);
  } catch (e) { /* no release yet */ }
  try {
    const tree = await gh(`/repos/${owner}/${repo}/git/trees/${encodeURIComponent(r.default_branch)}?recursive=1`, env);
    const paths = (tree.tree || []).filter((t) => t.type === 'blob' && /(^|\/)addon\.json$/i.test(t.path)).map((t) => t.path).slice(0, 20);
    for (const p of paths) {
      try {
        const raw = await fetch(`https://raw.githubusercontent.com/${owner}/${repo}/${encodeURIComponent(r.default_branch)}/${p.split('/').map(encodeURIComponent).join('/')}`, { headers: { 'User-Agent': UA } });
        if (!raw.ok) continue;
        const j = JSON.parse((await raw.text()).replace(/^﻿/, ''));
        if (j && typeof j.id === 'string') info.addons.push({ id: String(j.id), name: String(j.name || j.id), version: String(j.version || ''), game: String(j.game || ''), careers: Array.isArray(j.careers) ? j.careers.map(String) : [], hidden: !!j.hidden });
      } catch (e) { /* unreadable addon.json */ }
    }
    info.scanned = true;
  } catch (e) { /* tree unavailable */ }
  return info;
}

async function api(request, env, url) {
  if (!env.DB) return json({ error: "The database isn't connected yet (D1 binding DB)." }, 503);
  const d = await db(env), method = request.method, path = url.pathname;
  if (method === 'POST' && !sameOrigin(request)) return json({ error: 'Wrong origin.' }, 403);

  if (path === '/api/me') {
    const user = await currentUser(request, env);
    let endorsed = [];
    if (user) endorsed = (await d.prepare('SELECT addon FROM endorsements WHERE user = ?').bind(user.id).all()).results.map((r) => r.addon);
    return json({ user, endorsed, admin: await isAdmin(request, env, user), login: !!(env.DISCORD_CLIENT_ID && env.DISCORD_CLIENT_SECRET) });
  }

  if (path === '/api/stats' && method === 'GET') {
    const rows = (await d.prepare('SELECT addon, downloads, endorsements FROM stats').all()).results;
    return json({ stats: Object.fromEntries(rows.map((r) => [r.addon, { d: r.downloads, e: r.endorsements }])) });
  }
  if (path === '/api/stats/download' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(String).filter((s) => ADDON_ID.test(s)))].slice(0, 100);
    if (!ids.length) return json({ error: 'No addon ids.' }, 400);
    await d.batch(ids.map((id) => d.prepare('INSERT INTO stats (addon, downloads) VALUES (?, 1) ON CONFLICT(addon) DO UPDATE SET downloads = downloads + 1').bind(id)));
    return json({ counted: ids.length });
  }
  if (path === '/api/endorse' && method === 'POST') {
    const user = await currentUser(request, env);
    if (!user) return json({ error: 'Log in with Discord to endorse.' }, 401);
    const body = await request.json().catch(() => ({}));
    const id = String(body.id || '');
    if (!ADDON_ID.test(id)) return json({ error: 'Unknown addon.' }, 400);
    if (body.on === false) await d.prepare('DELETE FROM endorsements WHERE addon = ? AND user = ?').bind(id, user.id).run();
    else await d.prepare('INSERT OR IGNORE INTO endorsements (addon, user, at) VALUES (?, ?, ?)').bind(id, user.id, new Date().toISOString()).run();
    const n = (await d.prepare('SELECT COUNT(*) AS n FROM endorsements WHERE addon = ?').bind(id).first()).n;
    await d.prepare('INSERT INTO stats (addon, endorsements) VALUES (?, ?) ON CONFLICT(addon) DO UPDATE SET endorsements = excluded.endorsements').bind(id, n).run();
    return json({ id, endorsements: n, endorsed: body.on !== false });
  }

  // Submissions: anyone posts a GitHub link; it stays "unverified" until an admin verifies it.
  const all = async () => (await d.prepare('SELECT data FROM submissions ORDER BY at DESC').all()).results.map((r) => JSON.parse(r.data));
  const put = (item) => d.prepare('INSERT INTO submissions (id, status, at, data) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, data = excluded.data').bind(item.id, item.status, item.at, JSON.stringify(item)).run();
  if (path === '/api/submissions/admin-check') return json({ ok: await isAdmin(request, env), keySet: !!env.ADMIN_KEY || adminIds(env).length > 0 });
  if (path === '/api/submissions' && method === 'GET') return json({ items: await all() });
  if (path === '/api/submissions' && method === 'POST') {
    const body = await request.json().catch(() => null);
    if (!body) return json({ error: 'Send JSON.' }, 400);
    const m = GH_URL.exec(String(body.url || ''));
    if (!m) return json({ error: 'That isn\'t a GitHub repository link. It looks like https://github.com/owner/repo' }, 400);
    const id = (m[1] + '/' + m[2]).toLowerCase();
    const old = await d.prepare('SELECT data FROM submissions WHERE id = ?').bind(id).first();
    if (old) return json({ item: JSON.parse(old.data), existing: true });
    let info;
    try { info = await inspect(m[1], m[2], env); } catch (e) {
      if (e.status === 404) return json({ error: `GitHub can't find ${m[1]}/${m[2]}. Is the repository public?` }, 400);
      info = { owner: m[1], repo: m[2], desc: '', release: '', addons: [], zips: [], scanned: false };
    }
    const user = await currentUser(request, env);
    const item = { id, ...info, url: `https://github.com/${info.owner}/${info.repo}`, note: String(body.note || ''), by: String(body.by || (user && user.name) || ''), byDiscord: user ? user.id : null, status: 'unverified', at: new Date().toISOString(), verifiedAt: null };
    await put(item);
    return json({ item, existing: false }, 201);
  }
  if (path === '/api/submissions/status' && method === 'POST') {
    if (!(await isAdmin(request, env))) return json({ error: 'Only an admin can do that.' }, 401);
    const body = await request.json().catch(() => ({}));
    const row = await d.prepare('SELECT data FROM submissions WHERE id = ?').bind(String(body.id || '').toLowerCase()).first();
    if (!row) return json({ error: 'No such submission.' }, 404);
    const item = JSON.parse(row.data);
    if (body.remove) { await d.prepare('DELETE FROM submissions WHERE id = ?').bind(item.id).run(); return json({ removed: item.id }); }
    if (body.recheck) { try { Object.assign(item, await inspect(item.owner, item.repo, env)); } catch (e) { return json({ error: e.message }, 502); } }
    if (body.status === 'verified' || body.status === 'unverified') { item.status = body.status; item.verifiedAt = body.status === 'verified' ? new Date().toISOString() : null; }
    await put(item);
    return json({ item });
  }
  return json({ error: 'Not found' }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith('/auth/')) return await auth(request, env, url);
      if (url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/zip/')) return await api(request, env, url);
    } catch (e) {
      return json({ error: 'Server error: ' + e.message }, 500);
    }
    const m = /^\/api\/zip\/([a-z0-9-]+)$/.exec(url.pathname);
    if (!m) return env.ASSETS.fetch(request);
    if (request.method !== 'GET') return json({ error: 'Use GET' }, 405);
    const src = SOURCES[m[1]];
    if (!src) return json({ error: 'Unknown source' }, 404);
    try {
      const { url: zipUrl, version } = await locate(src, env);
      const r = await fetch(zipUrl, { headers: { 'User-Agent': UA }, redirect: 'follow', cf: { cacheTtl: 3600, cacheEverything: true } });
      if (!r.ok) return json({ error: `Download answered ${r.status}`, source: zipUrl }, 502);
      const h = new Headers({ 'content-type': 'application/zip', 'cache-control': 'public, max-age=600', 'x-source-url': zipUrl, 'x-source-version': version });
      const len = r.headers.get('content-length');
      if (len) h.set('content-length', len);
      return new Response(r.body, { headers: h });
    } catch (e) {
      return json({ error: e.message }, e.status === 403 || e.status === 429 ? 503 : 502);
    }
  },
};
