// rlch-manager.online Worker.
// Also: Discord login (/auth/*), download counts and endorsements (/api/stats, /api/endorse), and
// addon submissions (/api/submissions), stored in a D1 database bound as DB. A scheduled job keeps
// a catalog of every addon.json in sync with GitHub (/api/catalog).
// Serves the static site from ./public, and /api/zip/<source> which fetches an addon author's
// latest zip from GitHub so the page can build a pack in the browser (GitHub's downloads don't
// allow cross-site fetches). Files always come from the author's own repo; nothing is stored here.
// Optional: add a GITHUB_TOKEN secret (a fine-grained token with no extra permissions) to raise
// GitHub's API limit from 60 to 5,000 lookups an hour.

const SOURCES = {
  milan:         { repo: 'Dizuyte/RLCH-Addons-Milan', type: 'release-source', dev: 'Milan', status: 'approved', label: 'RLCH-Addons-Milan' },
  modifier:      { repo: 'FilstaNet/modifier-addons', type: 'release-asset', match: /^Modifier-Addons.*\.zip$/i, dev: 'Filiphi', status: 'approved', label: 'Modifier addons' },
  'r1-car':      { repo: 'r1nnit/My-Car-Presets-RLCH-ADDON', type: 'release-source', dev: 'r1nnit', status: 'community', label: 'My Car Presets' },
  'r1-pro':      { repo: 'r1nnit/Play-as-a-Pro-RLCH-ADDON', type: 'release-source', dev: 'r1nnit', status: 'community', label: 'Play as a Pro' },
  'r1-colors':   { repo: 'r1nnit/Menu-Colors-RLCH-ADDON', type: 'release-source', dev: 'r1nnit', status: 'community', label: 'Menu Colors' },
  'r1-sim':      { repo: 'r1nnit/Sim-the-Rest-RLCH-ADDON', type: 'release-source', dev: 'r1nnit', status: 'community', label: 'Sim the Rest' },
  awards:        { repo: 'JustAxou/First-Touch-Awards-Add-on', type: 'release-source', dev: 'Axou', status: 'community', label: 'First Touch Awards' },
  records:       { repo: 'Peacestan/records-book', type: 'release-source', dev: 'Yami', status: 'community', label: 'Records Book' },
  kikubay:       { repo: 'Kikubay/RLC-MyAddon', type: 'release-asset', match: /\.zip$/i, dev: 'Kikubay', status: 'pending', label: 'Kikubay MyAddons' },
  'billy-staff': { repo: 'billyjackson7/youth-academy-staff-rework', type: 'repo-file', match: /^staff-rework.*\.zip$/i, dev: 'Billy', status: 'community', label: 'Staff Rework' },
  'billy-youth': { repo: 'billyjackson7/youth-academy-staff-rework', type: 'repo-file', match: /^youth-academy.*\.zip$/i, dev: 'Billy', status: 'community', label: 'Youth Academy' },
  // Outside tools (own launcher or app): only their latest release tag is synced, for the version shown.
  'ext-modifier':   { repo: 'FilstaNet/carrer-mod-modifier', type: 'release-tag', dev: 'Filiphi', label: 'Modifier (.exe)' },
  'ext-propresets': { repo: 'Managone/RLCareerProPresets', type: 'release-tag', dev: 'Matiyo (Managone)', label: 'RL Career Pro Presets' },
  'ext-careerplus': { repo: 'jinxy6/RL-Career-Plus', type: 'release-tag', dev: 'Jinxy', label: 'RL Career+' },
  'ext-overhaul':   { repo: 'ettygdev/RLCareer-Overhaul', type: 'release-tag', dev: 'Ettyg99', label: 'RLCareer Overhaul' },
  'ext-casters':    { repo: 'adpulsipher/rl-casters-engine', type: 'release-tag', dev: 'adpulsipher', label: 'RL Career Casters' },
  'ext-bots':       { repo: 'zekromrl123-art/rl-bots-online', type: 'release-tag', dev: 'zekromrl123-art', label: 'RL Bots Online' },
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
  'CREATE TABLE IF NOT EXISTS sources (key TEXT PRIMARY KEY, repo TEXT NOT NULL, type TEXT NOT NULL, match TEXT, label TEXT, dev TEXT, status TEXT, ref TEXT, synced_at TEXT, ok INTEGER, msg TEXT)',
  'CREATE TABLE IF NOT EXISTS catalog (id TEXT PRIMARY KEY, source TEXT NOT NULL, seq INTEGER NOT NULL, removed INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL, first_seen TEXT, updated TEXT)',
  // Admin edits from addon pages (review status, careers, description, note). They sit on top of everything else.
  'CREATE TABLE IF NOT EXISTS overrides (id TEXT PRIMARY KEY, data TEXT NOT NULL, by TEXT, at TEXT NOT NULL)',
  // Published packs: a named addon list from the pack builder, with one "works / has problems" vote per Discord user.
  'CREATE TABLE IF NOT EXISTS packs (id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, career TEXT NOT NULL, ids TEXT NOT NULL, works INTEGER NOT NULL DEFAULT 0, problems INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL, updated TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS pack_votes (pack TEXT NOT NULL, user TEXT NOT NULL, vote INTEGER NOT NULL, note TEXT, at TEXT NOT NULL, PRIMARY KEY (pack, user))',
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

// ---- Daily addon.json sync -------------------------------------------------------------------
// Every 30 minutes the scheduled job syncs the source that was synced longest ago, so each source is
// refreshed several times a day while every run stays small. A sync downloads the same zip the pack
// builder uses, reads every addon.json in it, and stores them in the catalog table. Each addon keeps
// the seq number it got when first seen; the page uses it to give new addons stable pack-code slots.
const DAY_MS = 864e5, RETRY_MS = 2 * 3600e3, STALE_MS = 20 * 3600e3, MAX_ZIP = 40 * 1048576;
const MANIFEST_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

// Minimal zip reader: lists entries and inflates the few we need (stored or deflate).
function zipEntries(buf) {
  const u8 = new Uint8Array(buf), dv = new DataView(buf);
  let e = u8.length - 22;
  while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('not a zip file');
  const count = dv.getUint16(e + 10, true);
  let p = dv.getUint32(e + 16, true);
  const out = [], td = new TextDecoder();
  for (let i = 0; i < count && dv.getUint32(p, true) === 0x02014b50; i++) {
    const method = dv.getUint16(p + 10, true), size = dv.getUint32(p + 20, true);
    const nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true), lho = dv.getUint32(p + 42, true);
    const name = td.decode(u8.subarray(p + 46, p + 46 + nl)).replace(/\\/g, '/');
    p += 46 + nl + xl + cl;
    out.push({ name, method, size, lho });
  }
  return { entries: out, read: async (ent) => {
    const start = ent.lho + 30 + dv.getUint16(ent.lho + 26, true) + dv.getUint16(ent.lho + 28, true);
    const data = u8.subarray(start, start + ent.size);
    if (ent.method === 0) return td.decode(data);
    if (ent.method !== 8) throw new Error('unsupported compression');
    return new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();
  } };
}

const asList = (v) => (Array.isArray(v) ? v : v ? [v] : []).map(String).slice(0, 50);
function cleanManifest(j, extra) {
  return {
    id: String(j.id), name: String(j.name || j.id).slice(0, 120), version: String(j.version || '').slice(0, 40),
    game: String(j.game || '').slice(0, 60), careers: asList(j.careers), requires: asList(j.requires), conflicts: asList(j.conflicts),
    hidden: !!j.hidden, author: String(j.author || '').slice(0, 80), description: String(j.description || '').slice(0, 600), ...extra,
  };
}

async function seedSources(d) {
  await d.batch(Object.entries(SOURCES).map(([key, s]) => d.prepare(
    'INSERT INTO sources (key, repo, type, match, label, dev, status) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET repo = excluded.repo, type = excluded.type, match = excluded.match, label = excluded.label, dev = excluded.dev, status = excluded.status'
  ).bind(key, s.repo, s.type, s.match ? s.match.source : null, s.label || null, s.dev || null, s.status || null)));
}
async function getSource(env, key) {
  if (SOURCES[key]) return SOURCES[key];
  if (!env.DB || !/^sub-[a-z0-9-]{1,60}$/.test(key)) return null;
  const row = await (await db(env)).prepare('SELECT * FROM sources WHERE key = ?').bind(key).first();
  return row ? { repo: row.repo, type: row.type, match: row.match ? new RegExp(row.match, 'i') : null, dev: row.dev, status: row.status, label: row.label } : null;
}

async function syncSource(env, key) {
  const d = await db(env), now = new Date().toISOString();
  const src = await getSource(env, key);
  if (!src) throw new Error('Unknown source ' + key);
  try {
    if (src.type === 'release-tag') {
      const rel = await gh(`/repos/${src.repo}/releases/latest`, env);
      await d.prepare('UPDATE sources SET ref = ?, synced_at = ?, ok = 1, msg = ? WHERE key = ?').bind(rel.tag_name, now, 'latest release', key).run();
      return { key, ok: true, version: rel.tag_name };
    }
    const { url, version } = await locate(src, env);
    const r = await fetch(url, { headers: { 'User-Agent': UA }, redirect: 'follow' });
    if (!r.ok) throw new Error(`download answered ${r.status}`);
    const buf = await r.arrayBuffer();
    if (buf.byteLength > MAX_ZIP) throw new Error('zip is over 40 MB');
    const zip = zipEntries(buf), names = new Set(zip.entries.map((x) => x.name.toLowerCase()));
    const found = [];
    for (const ent of zip.entries.filter((x) => /(^|\/)addon\.json$/i.test(x.name)).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 80)) {
      let j;
      try { j = JSON.parse((await zip.read(ent)).replace(/^﻿/, '')); } catch (e) { continue; }
      if (!j || typeof j.id !== 'string' || !MANIFEST_ID.test(j.id)) continue;
      const dir = ent.name.slice(0, -'addon.json'.length);
      const readme = ['README.md', 'README.txt', 'readme.md', 'readme.txt'].map((f) => dir + f).find((f) => names.has(f.toLowerCase()));
      // GitHub source zips start with "owner-repo-sha/", so the rest of the path is the path in the repo.
      const repoPath = (x) => (src.type === 'release-source' ? x.split('/').slice(1).join('/') : null);
      found.push(cleanManifest(j, { readme: readme ? repoPath(readme) : null, folder: dir.split('/').filter(Boolean).pop() || null }));
    }
    // A release with no addon.json at all is treated as a failed sync, so a broken upload never wipes the list.
    if (!found.length) throw new Error('no addon.json found in ' + version);
    const stmts = found.map((m) => d.prepare(
      'INSERT INTO catalog (id, source, seq, removed, data, first_seen, updated) VALUES (?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM catalog), 0, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET source = excluded.source, removed = 0, data = excluded.data, updated = excluded.updated'
    ).bind(m.id, key, JSON.stringify(m), now, now));
    stmts.push(d.prepare('UPDATE catalog SET removed = 1, updated = ? WHERE source = ? AND removed = 0 AND id NOT IN (SELECT value FROM json_each(?))').bind(now, key, JSON.stringify(found.map((m) => m.id))));
    stmts.push(d.prepare('UPDATE sources SET ref = ?, synced_at = ?, ok = 1, msg = ? WHERE key = ?').bind(version, now, `${found.length} addon${found.length === 1 ? '' : 's'}`, key));
    await d.batch(stmts);
    return { key, ok: true, version, addons: found.length };
  } catch (e) {
    await d.prepare('UPDATE sources SET synced_at = ?, ok = 0, msg = ? WHERE key = ?').bind(now, String(e.message).slice(0, 200), key).run();
    return { key, ok: false, error: e.message };
  }
}

async function syncDue(env) {
  const d = await db(env);
  await seedSources(d);
  const now = Date.now();
  const row = await d.prepare(
    'SELECT key FROM sources WHERE synced_at IS NULL OR (ok = 1 AND synced_at < ?) OR (ok = 0 AND synced_at < ?) ORDER BY synced_at IS NOT NULL, synced_at LIMIT 1'
  ).bind(new Date(now - STALE_MS).toISOString(), new Date(now - RETRY_MS).toISOString()).first();
  return row ? syncSource(env, row.key) : { idle: true };
}

// A verified submission whose repo has addon.json files (or a release zip) becomes a source.
const subKey = (id) => 'sub-' + id.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
async function attachSubmission(env, item) {
  const d = await db(env), key = subKey(item.id);
  if (SOURCES[key]) return null;
  const type = (item.addons || []).length ? 'release-source' : (item.zips || []).length ? 'release-asset' : null;
  if (!type) return null; // a standalone tool: stays a submission card only
  await d.prepare('INSERT INTO sources (key, repo, type, match, label, dev, status) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET repo = excluded.repo, type = excluded.type, match = excluded.match, label = excluded.label, dev = excluded.dev, status = excluded.status')
    .bind(key, item.owner + '/' + item.repo, type, type === 'release-asset' ? '\\.zip$' : null, item.repo, item.owner, 'verified').run();
  return syncSource(env, key);
}
async function detachSubmission(env, item) {
  const d = await db(env), key = subKey(item.id), now = new Date().toISOString();
  await d.batch([d.prepare('DELETE FROM sources WHERE key = ?').bind(key), d.prepare('UPDATE catalog SET removed = 1, updated = ? WHERE source = ?').bind(now, key)]);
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

  if (path === '/api/catalog' && method === 'GET') {
    await seedSources(d);
    const sources = (await d.prepare('SELECT key, repo, type, label, dev, status, ref, synced_at, ok, msg FROM sources').all()).results;
    const addons = (await d.prepare('SELECT id, source, seq, removed, data, first_seen, updated FROM catalog ORDER BY seq').all()).results.map((r) => ({ ...r, data: JSON.parse(r.data) }));
    const overrides = Object.fromEntries((await d.prepare('SELECT id, data FROM overrides').all()).results.map((r) => [r.id, JSON.parse(r.data)]));
    return json({ sources, addons, overrides });
  }
  if (path === '/api/override' && method === 'POST') {
    const user = await currentUser(request, env);
    if (!(await isAdmin(request, env, user))) return json({ error: 'Only an admin can do that.' }, 401);
    const body = await request.json().catch(() => ({}));
    const id = String(body.id || '');
    if (!ADDON_ID.test(id)) return json({ error: 'Unknown addon.' }, 400);
    if (body.reset) { await d.prepare('DELETE FROM overrides WHERE id = ?').bind(id).run(); return json({ id, override: null }); }
    const o = {};
    if (['approved', 'pending', 'community', 'verified'].includes(body.status)) o.status = body.status;
    if (['m', 'p', 'mp'].includes(body.careers)) o.careers = body.careers;
    if (typeof body.description === 'string' && body.description.trim()) o.description = body.description.trim().slice(0, 600);
    if (typeof body.note === 'string') o.note = body.note.trim().slice(0, 400);
    if (Array.isArray(body.tags)) o.tags = [...new Set(body.tags.map(String).filter((t) => /^[a-z-]{2,20}$/.test(t)))].slice(0, 8);
    if (!Object.keys(o).length) return json({ error: 'Nothing to change.' }, 400);
    await d.prepare('INSERT INTO overrides (id, data, by, at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, by = excluded.by, at = excluded.at')
      .bind(id, JSON.stringify(o), user ? user.name : 'admin key', new Date().toISOString()).run();
    return json({ id, override: o });
  }
  if (path === '/api/sync' && method === 'POST') {
    if (!(await isAdmin(request, env))) return json({ error: 'Only an admin can do that.' }, 401);
    await seedSources(d);
    const body = await request.json().catch(() => ({}));
    if (body.key) return json(await syncSource(env, String(body.key)));
    return json({ keys: (await d.prepare('SELECT key FROM sources ORDER BY key').all()).results.map((r) => r.key) });
  }


  // ---- Published packs ----
  const packRow = 'SELECT p.id, p.owner, u.name AS owner_name, u.avatar AS owner_avatar, p.title, p.description, p.career, p.ids, p.works, p.problems, p.created, p.updated FROM packs p LEFT JOIN users u ON u.id = p.owner';
  const packOut = (r) => r && { ...r, ids: JSON.parse(r.ids) };
  const packBody = (b) => {
    const title = String(b.title || '').trim().slice(0, 80), description = String(b.description || '').trim().slice(0, 2000);
    const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).map(String).filter((s) => ADDON_ID.test(s)))].slice(0, 150);
    const career = b.career === 'p' ? 'p' : 'm';
    if (title.length < 3) return { error: 'Give the pack a title (at least 3 characters).' };
    if (!ids.length) return { error: 'The pack has no addons.' };
    return { title, description, ids, career };
  };
  if (path === '/api/packs' && method === 'GET') return json({ packs: (await d.prepare(packRow + ' ORDER BY p.updated DESC').all()).results.map(packOut) });
  if (path === '/api/packs' && method === 'POST') {
    const user = await currentUser(request, env);
    if (!user) return json({ error: 'Log in with Discord to publish a pack.' }, 401);
    const v = packBody(await request.json().catch(() => ({})));
    if (v.error) return json(v, 400);
    const id = randomToken().slice(0, 8), now = new Date().toISOString();
    await d.prepare('INSERT INTO packs (id, owner, title, description, career, ids, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(id, user.id, v.title, v.description, v.career, JSON.stringify(v.ids), now, now).run();
    return json({ pack: packOut(await d.prepare(packRow + ' WHERE p.id = ?').bind(id).first()) }, 201);
  }
  const pm = /^\/api\/packs\/([a-f0-9]{8})(?:\/(edit|delete|vote))?$/.exec(path);
  if (pm) {
    const pack = packOut(await d.prepare(packRow + ' WHERE p.id = ?').bind(pm[1]).first());
    if (!pack) return json({ error: 'No such pack.' }, 404);
    const user = await currentUser(request, env);
    if (!pm[2] && method === 'GET') {
      const votes = (await d.prepare('SELECT v.vote, v.note, v.at, v.user, u.name, u.avatar FROM pack_votes v LEFT JOIN users u ON u.id = v.user WHERE v.pack = ? ORDER BY v.at DESC').bind(pack.id).all()).results;
      const mine = user ? votes.find((v) => v.user === user.id) || null : null;
      return json({ pack, votes: votes.map(({ user: _u, ...v }) => v), mine: mine && { vote: mine.vote, note: mine.note }, canEdit: !!user && (user.id === pack.owner || await isAdmin(request, env, user)) });
    }
    if (method !== 'POST') return json({ error: 'Not found' }, 404);
    if (!user) return json({ error: 'Log in with Discord first.' }, 401);
    if (pm[2] === 'vote') {
      const b = await request.json().catch(() => ({}));
      const vote = b.vote === 1 || b.vote === -1 ? b.vote : 0, now = new Date().toISOString();
      if (vote) await d.prepare('INSERT INTO pack_votes (pack, user, vote, note, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(pack, user) DO UPDATE SET vote = excluded.vote, note = excluded.note, at = excluded.at').bind(pack.id, user.id, vote, String(b.note || '').trim().slice(0, 500), now).run();
      else await d.prepare('DELETE FROM pack_votes WHERE pack = ? AND user = ?').bind(pack.id, user.id).run();
      await d.prepare('UPDATE packs SET works = (SELECT COUNT(*) FROM pack_votes WHERE pack = ?1 AND vote = 1), problems = (SELECT COUNT(*) FROM pack_votes WHERE pack = ?1 AND vote = -1) WHERE id = ?1').bind(pack.id).run();
      return json({ ok: true });
    }
    if (user.id !== pack.owner && !(await isAdmin(request, env, user))) return json({ error: 'Only the pack\'s author or an admin can do that.' }, 403);
    if (pm[2] === 'delete') {
      await d.batch([d.prepare('DELETE FROM pack_votes WHERE pack = ?').bind(pack.id), d.prepare('DELETE FROM packs WHERE id = ?').bind(pack.id)]);
      return json({ deleted: pack.id });
    }
    if (pm[2] === 'edit') {
      const v = packBody({ ...pack, ...(await request.json().catch(() => ({}))) });
      if (v.error) return json(v, 400);
      await d.prepare('UPDATE packs SET title = ?, description = ?, career = ?, ids = ?, updated = ? WHERE id = ?').bind(v.title, v.description, v.career, JSON.stringify(v.ids), new Date().toISOString(), pack.id).run();
      return json({ pack: packOut(await d.prepare(packRow + ' WHERE p.id = ?').bind(pack.id).first()) });
    }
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
    if (body.remove) { await detachSubmission(env, item); await d.prepare('DELETE FROM submissions WHERE id = ?').bind(item.id).run(); return json({ removed: item.id }); }
    if (body.recheck) { try { Object.assign(item, await inspect(item.owner, item.repo, env)); } catch (e) { return json({ error: e.message }, 502); } }
    if (body.status === 'verified' || body.status === 'unverified') { item.status = body.status; item.verifiedAt = body.status === 'verified' ? new Date().toISOString() : null; }
    await put(item);
    let sync = null;
    if (item.status === 'verified') sync = await attachSubmission(env, item);
    else await detachSubmission(env, item);
    return json({ item, sync });
  }
  return json({ error: 'Not found' }, 404);
}

export default {
  async scheduled(event, env, ctx) {
    if (env.DB) ctx.waitUntil(syncDue(env));
  },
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
    const src = await getSource(env, m[1]).catch(() => null);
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
