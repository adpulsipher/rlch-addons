// RLCH Pack Installer: lets https://rlch-manager.online install addons into this Addon Manager.
//
// While RLC Hub Addon Manager is open, this listens on 127.0.0.1 (this PC only, never the network).
// It answers only pages from rlch-manager.online, always asks you in a popup before installing,
// downloads only through rlch-manager.online/api/zip (each author's own GitHub release), and only
// writes addon folders (ones with an addon.json you asked for) into your addons folder.
"use strict";
const http = require("http"), https = require("https"), fs = require("fs"), path = require("path"), zlib = require("zlib");

const PORT = 47811;
const SITE = process.env.RLCH_INSTALLER_SITE || "https://rlch-manager.online";
const ORIGINS = new Set(["https://rlch-manager.online", "https://www.rlch-manager.online", ...String(process.env.RLCH_INSTALLER_ORIGINS || "").split(",").filter(Boolean)]);
const KEY = /^[a-z0-9-]{1,64}$/, ID = /^[a-z0-9][a-z0-9-]{1,47}$/;
const MAX_ZIP = 60 * 1048576;

module.exports = function (hub) {
  const addonsDir = path.dirname(hub.dir);
  const dialog = hub.electron && hub.electron.dialog;
  const app = hub.electron && hub.electron.app;

  // ---- zip reading (stored or deflate), with path checks ----
  function zipEntries(buf) {
    let e = buf.length - 22;
    while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
    if (e < 0) throw new Error("not a zip file");
    const count = buf.readUInt16LE(e + 10);
    let p = buf.readUInt32LE(e + 16);
    const out = [];
    for (let i = 0; i < count && buf.readUInt32LE(p) === 0x02014b50; i++) {
      const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20);
      const nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), lho = buf.readUInt32LE(p + 42);
      const name = buf.toString("utf8", p + 46, p + 46 + nl).replace(/\\/g, "/");
      p += 46 + nl + xl + cl;
      if (name.endsWith("/")) continue;
      out.push({ name, method, size, lho });
    }
    const read = (ent) => {
      const start = ent.lho + 30 + buf.readUInt16LE(ent.lho + 26) + buf.readUInt16LE(ent.lho + 28);
      const data = buf.subarray(start, start + ent.size);
      if (ent.method === 0) return Buffer.from(data);
      if (ent.method === 8) return zlib.inflateRawSync(data);
      throw new Error("unsupported compression in " + ent.name);
    };
    return { entries: out, read };
  }
  const safePart = (s) => /^[^<>:"|?*\x00-\x1f]+$/.test(s) && s !== "." && s !== ".." && !/[. ]$/.test(s);

  // addon folders in a zip whose addon.json id is wanted -> [{ id, name, version, folder, files: [{ rel, ent }] }]
  function pick(zip, want, repoZip) {
    const found = [];
    for (const m of zip.entries.filter((x) => /(^|\/)addon\.json$/i.test(x.name))) {
      let j;
      try { j = JSON.parse(zip.read(m).toString("utf8").replace(/^﻿/, "")); } catch (e) { continue; }
      if (!j || typeof j.id !== "string" || !ID.test(j.id) || !want.has(j.id) || found.some((f) => f.id === j.id)) continue;
      const pre = m.name.slice(0, -"addon.json".length), segs = pre.split("/").filter(Boolean);
      const folder = !segs.length || (repoZip && segs.length === 1) ? j.id : segs[segs.length - 1];
      if (!safePart(folder) || folder.startsWith("_")) continue;
      const files = zip.entries.filter((x) => x.name.startsWith(pre)).map((x) => ({ rel: x.name.slice(pre.length), ent: x }));
      if (files.some((f) => f.rel.split("/").some((s) => !safePart(s)))) throw new Error(j.id + ": unsafe file name in the zip");
      found.push({ id: j.id, name: String(j.name || j.id), version: String(j.version || ""), folder, files });
    }
    return found;
  }

  function installed() {
    const out = [];
    let names = [];
    try { names = fs.readdirSync(addonsDir); } catch (e) { return out; }
    for (const n of names) {
      if (n.startsWith("_")) continue;
      try { const j = JSON.parse(fs.readFileSync(path.join(addonsDir, n, "addon.json"), "utf8").replace(/^﻿/, "")); if (j && j.id) out.push({ id: String(j.id), version: String(j.version || ""), folder: n }); } catch (e) { /* not an addon folder */ }
    }
    return out;
  }

  function get(url, redirects) {
    return new Promise((resolve, reject) => {
      (url.startsWith("http:") ? http : https).get(url, { headers: { "User-Agent": "rlch-installer/" + hub.manifest.version } }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && (redirects || 0) < 5) { res.resume(); return resolve(get(new URL(res.headers.location, url).href, (redirects || 0) + 1)); }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error(url.split("/").pop() + ": download answered " + res.statusCode)); }
        const parts = []; let n = 0;
        res.on("data", (c) => { n += c.length; if (n > MAX_ZIP) { res.destroy(); reject(new Error("download is too large")); } else parts.push(c); });
        res.on("end", () => resolve({ buf: Buffer.concat(parts), type: res.headers["x-source-type"] || "" }));
        res.on("error", reject);
      }).on("error", reject);
    });
  }

  async function ask(title, message, detail, buttons) {
    if (!dialog) return 0; // no popup available: never happens inside the Addon Manager
    const win = hub.electron.BrowserWindow && hub.electron.BrowserWindow.getAllWindows()[0];
    const r = await dialog.showMessageBox(win || undefined, { type: "question", title, message, detail, buttons, defaultId: 0, cancelId: buttons.length - 1, noLink: true });
    return r.response;
  }

  let busy = false;
  async function install(req) {
    const items = (Array.isArray(req.items) ? req.items : []).filter((x) => x && KEY.test(String(x.key)) && Array.isArray(x.ids)).slice(0, 40)
      .map((x) => ({ key: String(x.key), ids: x.ids.map(String).filter((i) => ID.test(i)).slice(0, 100), repoZip: !!x.repoZip }));
    const want = new Set(items.flatMap((x) => x.ids));
    if (!want.size) return { status: 400, body: { error: "Nothing to install." } };
    const names = Array.isArray(req.names) ? req.names.map(String).slice(0, 100) : [...want];
    const have = new Map(installed().map((a) => [a.id, a]));
    const update = [...want].filter((id) => have.has(id)).length;
    const choice = await ask("RLCH Pack Installer", `Install ${names.length} addon${names.length === 1 ? "" : "s"} from rlch-manager.online?`,
      names.join("\n").slice(0, 1500) + `\n\nFiles come from each author's GitHub release and go into:\n${addonsDir}` + (update ? `\n\n${update} already installed will be updated.` : ""), ["Install", "Cancel"]);
    if (choice !== 0) return { status: 200, body: { cancelled: true } };
    const done = [], missing = new Set(want);
    for (const it of items) {
      const { buf } = await get(`${SITE}/api/zip/${it.key}`);
      const zip = zipEntries(buf);
      for (const a of pick(zip, new Set(it.ids), it.repoZip)) {
        if (!missing.has(a.id)) continue;
        // same id already installed under another folder name: update that folder
        let folder = have.has(a.id) ? have.get(a.id).folder : a.folder;
        const target = path.join(addonsDir, folder);
        try { const j = JSON.parse(fs.readFileSync(path.join(target, "addon.json"), "utf8").replace(/^﻿/, "")); if (j.id !== a.id) folder = a.id; } catch (e) { /* new folder */ }
        const dir = path.join(addonsDir, folder);
        if (path.dirname(dir) !== addonsDir) continue;
        for (const f of a.files) {
          const out = path.join(dir, ...f.rel.split("/"));
          if (!out.startsWith(dir + path.sep)) throw new Error("unsafe path " + f.rel);
          fs.mkdirSync(path.dirname(out), { recursive: true });
          fs.writeFileSync(out, zip.read(f.ent));
        }
        missing.delete(a.id);
        done.push({ id: a.id, name: a.name, version: a.version, folder });
      }
    }
    hub.log(`installed ${done.map((d) => d.id + " " + d.version).join(", ")}${missing.size ? "; not found: " + [...missing].join(", ") : ""}`);
    if (done.length && app) {
      const r = await ask("RLCH Pack Installer", `Installed ${done.length} addon${done.length === 1 ? "" : "s"}.`, "Restart RLC Hub Addon Manager now so they show up in the picker?", ["Restart now", "Later"]);
      if (r === 0) setTimeout(() => { app.relaunch(); app.exit(0); }, 400);
    }
    return { status: 200, body: { installed: done, missing: [...missing] } };
  }

  const server = http.createServer((req, res) => {
    const origin = req.headers.origin || "";
    const allowed = ORIGINS.has(origin);
    const send = (status, body) => {
      const h = { "content-type": "application/json", "cache-control": "no-store", vary: "Origin" };
      if (allowed) Object.assign(h, { "access-control-allow-origin": origin, "access-control-allow-private-network": "true" });
      res.writeHead(status, h); res.end(JSON.stringify(body));
    };
    if (!allowed) return send(403, { error: "Only rlch-manager.online can use the installer." });
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "access-control-allow-origin": origin, "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type", "access-control-allow-private-network": "true", "access-control-max-age": "600", vary: "Origin" });
      return res.end();
    }
    if (req.method === "GET" && req.url === "/ping") return send(200, { ok: true, installer: hub.manifest.version, game: hub.gameVersion, installed: installed() });
    if (req.method === "POST" && req.url === "/install") {
      if (busy) return send(409, { error: "Already installing. Finish the popup in the Addon Manager first." });
      let body = "";
      req.on("data", (c) => { body += c; if (body.length > 65536) req.destroy(); });
      req.on("end", async () => {
        let j; try { j = JSON.parse(body); } catch (e) { return send(400, { error: "Bad request." }); }
        busy = true;
        try { const r = await install(j); send(r.status, r.body); }
        catch (e) { hub.log("install failed: " + e.message); send(500, { error: e.message }); }
        finally { busy = false; }
      });
      return;
    }
    send(404, { error: "Not found." });
  });
  server.on("error", (e) => hub.log("installer not listening: " + e.message));
  server.listen(PORT, "127.0.0.1", () => hub.log("listening on 127.0.0.1:" + PORT));
  if (app) app.on("will-quit", () => server.close());
};
