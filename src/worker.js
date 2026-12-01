// TENSEI.EXE: serves the static site and a small likes/comments API (Cloudflare D1)
const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const KEY = /^[a-z0-9-]{1,40}$/, DEV = /^[a-z0-9-]{8,64}$/;

async function hash(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s + "tensei"));
  return [...new Uint8Array(b)].slice(0, 8).map(x => x.toString(16).padStart(2, "0")).join("");
}
const clean = (s, n) => String(s || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);

async function api(req, env, url) {
  const p = url.pathname;
  if (!env.DB) return J({ error: "no database" }, 503);

  if (req.method === "GET" && p === "/api/ep") {
    const k = url.searchParams.get("k") || "", d = url.searchParams.get("d") || "";
    if (!KEY.test(k)) return J({ error: "bad key" }, 400);
    const [n, mine, cm] = await env.DB.batch([
      env.DB.prepare("SELECT COUNT(*) AS c FROM likes WHERE k=?").bind(k),
      env.DB.prepare("SELECT 1 AS x FROM likes WHERE k=? AND d=?").bind(k, DEV.test(d) ? d : "-"),
      env.DB.prepare("SELECT id,name,body,t FROM comments WHERE k=? ORDER BY id DESC LIMIT 60").bind(k),
    ]);
    return J({ likes: n.results[0].c, liked: mine.results.length > 0, comments: cm.results });
  }

  if (req.method === "POST" && p === "/api/like") {
    let b; try { b = await req.json() } catch { return J({ error: "bad json" }, 400) }
    if (!KEY.test(b.k || "") || !DEV.test(b.d || "")) return J({ error: "bad input" }, 400);
    if (b.on) await env.DB.prepare("INSERT OR IGNORE INTO likes (k,d,t) VALUES (?,?,?)").bind(b.k, b.d, Date.now()).run();
    else await env.DB.prepare("DELETE FROM likes WHERE k=? AND d=?").bind(b.k, b.d).run();
    const n = await env.DB.prepare("SELECT COUNT(*) AS c FROM likes WHERE k=?").bind(b.k).first();
    return J({ likes: n.c, liked: !!b.on });
  }

  if (req.method === "POST" && p === "/api/comment") {
    let b; try { b = await req.json() } catch { return J({ error: "bad json" }, 400) }
    if (b.website) return J({ ok: true }); // honeypot
    const name = clean(b.name, 24), body = clean(b.body, 400);
    if (!KEY.test(b.k || "")) return J({ error: "bad key" }, 400);
    if (!name || body.length < 2) return J({ error: "Add a name and a comment." }, 400);
    if (/https?:\/\/|www\./i.test(name + " " + body)) return J({ error: "Links are not allowed." }, 400);
    const ip = await hash(req.headers.get("cf-connecting-ip") || "x"), now = Date.now();
    const r = await env.DB.prepare("SELECT COUNT(*) AS c FROM comments WHERE ip=? AND t>?").bind(ip, now - 60000).first();
    if (r.c >= 3) return J({ error: "Slow down, try again in a minute." }, 429);
    const res = await env.DB.prepare("INSERT INTO comments (k,name,body,t,ip) VALUES (?,?,?,?,?)").bind(b.k, name, body, now, ip).run();
    return J({ id: res.meta.last_row_id, name, body, t: now });
  }

  // moderation: DELETE /api/comment?id=123 with "Authorization: Bearer <ADMIN_TOKEN>" (only if ADMIN_TOKEN is set)
  if (req.method === "DELETE" && p === "/api/comment") {
    if (!env.ADMIN_TOKEN || req.headers.get("authorization") !== "Bearer " + env.ADMIN_TOKEN) return J({ error: "not found" }, 404);
    await env.DB.prepare("DELETE FROM comments WHERE id=?").bind(Number(url.searchParams.get("id")) || 0).run();
    return J({ ok: true });
  }
  return J({ error: "not found" }, 404);
}

/* ---------- video editor: ArtCraft pass-through + temporary clip hosting (KV, auto-deleted) ---------- */
const AC = "https://api.storyteller.ai";
const okKeys = new Map(); // hash(key) -> time it was confirmed valid (per isolate, never stored)
async function keyOk(auth) {
  if (!/^(Bearer |Key )?artcraft_api_[a-z0-9]{20,80}$/i.test(auth || "")) return false;
  const h = await hash(auth), t = okKeys.get(h);
  if (t && Date.now() - t < 600000) return true;
  const r = await fetch(AC + "/v1/omni_api/job_status/job/jinf_check", { headers: { authorization: auth } });
  if (r.status === 401 || r.status === 403) return false;
  okKeys.set(h, Date.now()); return true;
}
const CT = { mp4: "video/mp4", mov: "video/quicktime", png: "image/png", jpg: "image/jpeg", webp: "image/webp", mp3: "audio/mpeg", wav: "audio/wav" };
async function editorApi(req, env, url) {
  const p = url.pathname;
  // GET /api/clip/<id>.<ext>  public, so ArtCraft can fetch the clip
  let m = p.match(/^\/api\/clip\/([a-f0-9]{32})\.(mp4|mov|png|jpg|webp|mp3|wav)$/);
  if (m && (req.method === "GET" || req.method === "HEAD")) {
    if (!env.CLIPS) return J({ error: "no storage" }, 503);
    const v = await env.CLIPS.get(m[1], { type: "arrayBuffer" });
    if (!v) return new Response("not found", { status: 404 });
    return new Response(req.method === "HEAD" ? null : v, { headers: { "content-type": CT[m[2]], "content-length": String(v.byteLength), "cache-control": "public, max-age=3600", "access-control-allow-origin": "*", "x-robots-tag": "noindex" } });
  }
  const auth = req.headers.get("authorization") || "";
  // POST /api/clip?ext=mp4  body = file bytes, needs a valid ArtCraft key; kept 3 days
  if (p === "/api/clip" && req.method === "POST") {
    if (!env.CLIPS) return J({ error: "no storage" }, 503);
    const ext = url.searchParams.get("ext") || "mp4";
    if (!CT[ext]) return J({ error: "unsupported file type" }, 400);
    if (!(await keyOk(auth))) return J({ error: "ArtCraft key not accepted" }, 401);
    const len = Number(req.headers.get("content-length") || 0);
    if (len > 25 * 1024 * 1024) return J({ error: "File too big (max 25 MB). Trim it shorter." }, 413);
    const buf = await req.arrayBuffer();
    if (!buf.byteLength || buf.byteLength > 25 * 1024 * 1024) return J({ error: "File empty or too big (max 25 MB)." }, 413);
    const id = [...crypto.getRandomValues(new Uint8Array(16))].map(x => x.toString(16).padStart(2, "0")).join("");
    await env.CLIPS.put(id, buf, { expirationTtl: 3 * 86400 });
    return J({ url: url.origin + "/api/clip/" + id + "." + ext });
  }
  // /api/ac/v1/omni_api/...  forwards to ArtCraft with your key (key is not stored)
  if (p.startsWith("/api/ac/v1/omni_api/") || (req.method === "GET" && /^\/api\/ac\/v1\/media_files\/file\/m_[a-z0-9]{6,60}$/.test(p))) {
    const target = AC + p.slice(7) + url.search;
    const isUpload = /^\/api\/ac\/v1\/omni_api\/upload\/(video|image|audio)$/.test(p) && req.method === "POST";
    const h = { "content-type": isUpload ? (req.headers.get("content-type") || "") : "application/json", accept: "application/json" };
    if (auth) h.authorization = auth;
    const body = req.method === "GET" ? undefined : isUpload ? await req.arrayBuffer() : await req.text();
    const r = await fetch(target, { method: req.method, headers: h, body });
    return new Response(await r.text(), { status: r.status, headers: { "content-type": r.headers.get("content-type") || "application/json", "cache-control": "no-store" } });
  }
  // GET /api/media?u=<https url>  fetches a finished video so the page can trim/store it (needs a valid ArtCraft key)
  if (p === "/api/media" && req.method === "GET") {
    const u = url.searchParams.get("u") || "";
    let t; try { t = new URL(u) } catch { return J({ error: "bad url" }, 400) }
    if (t.protocol !== "https:") return J({ error: "https only" }, 400);
    if (!(await keyOk(auth))) return J({ error: "ArtCraft key not accepted" }, 401);
    const r = await fetch(t.toString(), { redirect: "follow" });
    const ct = r.headers.get("content-type") || "";
    if (!r.ok) return J({ error: "source returned " + r.status }, 502);
    if (!/^(video|image|audio)\/|octet-stream/.test(ct)) return J({ error: "not a media file" }, 415);
    const n = Number(r.headers.get("content-length") || 0);
    if (n > 200 * 1024 * 1024) return J({ error: "file too big" }, 413);
    return new Response(r.body, { headers: { "content-type": ct, "cache-control": "no-store" } });
  }
  return null;
}

/* ---------- stolen marker: STOLEN art + metadata for drained NFTs, stored in KV with no expiry ----------
   Writes need a session from a message signed by the collection's update authority (Ed25519, checked here).
   Reads (/api/stolen/<mint>.png|.json) are public so wallets and marketplaces can show them. */
const STOLEN_AUTH = "6BQTJ2TethEEb22Vd8EFZyzYsBTo2amNzDjdJgn9pgr1";
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58dec(s) {
  let n = 0n;
  for (const c of s) { const i = B58.indexOf(c); if (i < 0) throw new Error("bad base58"); n = n * 58n + BigInt(i) }
  const out = []; while (n > 0n) { out.unshift(Number(n & 255n)); n >>= 8n }
  for (const c of s) { if (c === "1") out.unshift(0); else break }
  return new Uint8Array(out);
}
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SRC_HOSTS = /(^|\.)(irys\.xyz|arweave\.net|pinit\.io|ipfs\.io|nftstorage\.link|dweb\.link|cloudflare-ipfs\.com|shdw-drive\.genesysgo\.net)$/i;
async function edVerify(pub, msg, sig) {
  let k;
  try { k = await crypto.subtle.importKey("raw", pub, { name: "Ed25519" }, false, ["verify"]); return await crypto.subtle.verify({ name: "Ed25519" }, k, sig, msg) }
  catch (e) { k = await crypto.subtle.importKey("raw", pub, { name: "NODE-ED25519", namedCurve: "NODE-ED25519" }, false, ["verify"]); return await crypto.subtle.verify({ name: "NODE-ED25519" }, k, sig, msg) }
}
async function stolenApi(req, env, url) {
  const p = url.pathname, KV = env.CLIPS, authority = env.STOLEN_AUTHORITY || STOLEN_AUTH;
  if (!KV) return J({ error: "no storage" }, 503);
  const nohead = { "x-robots-tag": "noindex" };

  // public files
  let m = p.match(/^\/api\/stolen\/([1-9A-HJ-NP-Za-km-z]{32,44})\.(png|json)$/);
  if (m && (req.method === "GET" || req.method === "HEAD")) {
    const v = await KV.get("stolen:" + (m[2] === "png" ? "img:" : "meta:") + m[1], { type: "arrayBuffer" });
    if (!v) return new Response("not found", { status: 404, headers: { "cache-control": "no-store", ...nohead } });
    return new Response(req.method === "HEAD" ? null : v, { headers: { "content-type": m[2] === "png" ? "image/png" : "application/json", "content-length": String(v.byteLength), "cache-control": "public, max-age=300", "access-control-allow-origin": "*", ...nohead } });
  }

  // image/metadata proxy for the page (canvas needs same-origin pixels); only known NFT storage hosts
  if (p === "/api/stolen/src" && req.method === "GET") {
    let t; try { t = new URL(url.searchParams.get("u") || "") } catch { return J({ error: "bad url" }, 400) }
    if (t.protocol !== "https:" || !SRC_HOSTS.test(t.hostname)) return J({ error: "host not allowed: " + t.hostname }, 400);
    const r = await fetch(t.toString(), { redirect: "follow", headers: { accept: "*/*" } });
    if (!r.ok) return J({ error: "source returned " + r.status }, 502);
    const n = Number(r.headers.get("content-length") || 0);
    if (n > 60 * 1024 * 1024) return J({ error: "file too big" }, 413);
    return new Response(r.body, { headers: { "content-type": r.headers.get("content-type") || "application/octet-stream", "cache-control": "private, max-age=600" } });
  }

  // POST /api/stolen/login {pubkey, message, signature(base64)}  -> {token}
  if (p === "/api/stolen/login" && req.method === "POST") {
    let b; try { b = await req.json() } catch { return J({ error: "bad json" }, 400) }
    if (b.pubkey !== authority) return J({ error: "This wallet is not the collection's update authority." }, 403);
    const msg = String(b.message || "");
    const mm = msg.match(/^TenseiEXE stolen marker sign-in\nWallet: ([1-9A-HJ-NP-Za-km-z]{32,44})\nTime: (\d{13})\nNonce: ([a-f0-9]{32})$/);
    if (!mm || mm[1] !== authority) return J({ error: "bad sign-in message" }, 400);
    if (Math.abs(Date.now() - Number(mm[2])) > 5 * 60000) return J({ error: "Sign-in message expired, try again." }, 400);
    if (await KV.get("stolen:nonce:" + mm[3])) return J({ error: "Sign-in message already used." }, 400);
    let sig; try { sig = Uint8Array.from(atob(String(b.signature || "")), c => c.charCodeAt(0)) } catch { return J({ error: "bad signature" }, 400) }
    if (sig.length !== 64) return J({ error: "bad signature" }, 400);
    const ok = await edVerify(b58dec(authority), new TextEncoder().encode(msg), sig);
    if (!ok) return J({ error: "Signature did not verify." }, 403);
    await KV.put("stolen:nonce:" + mm[3], "1", { expirationTtl: 900 });
    const token = [...crypto.getRandomValues(new Uint8Array(24))].map(x => x.toString(16).padStart(2, "0")).join("");
    await KV.put("stolen:sess:" + token, authority, { expirationTtl: 3 * 3600 });
    return J({ token, hours: 3 });
  }

  // everything below needs a session
  const tok = (req.headers.get("authorization") || "").replace(/^Bearer /, "");
  if (!/^[a-f0-9]{48}$/.test(tok) || (await KV.get("stolen:sess:" + tok)) !== authority) return J({ error: "Not signed in (or the 3-hour session ended). Sign in again." }, 401);

  // GET /api/stolen/list -> saved originals {mint: {name, uri, at, undone?}}
  if (p === "/api/stolen/list" && req.method === "GET") {
    const items = {}; let cursor;
    do {
      const r = await KV.list({ prefix: "stolen:orig:", cursor });
      for (const k of r.keys) items[k.name.slice(12)] = k.metadata || null;
      cursor = r.list_complete ? null : r.cursor;
    } while (cursor);
    for (const mint of Object.keys(items)) if (!items[mint]) items[mint] = await KV.get("stolen:orig:" + mint, { type: "json" });
    return J({ items });
  }

  // PUT /api/stolen/img/<mint>  body = PNG
  m = p.match(/^\/api\/stolen\/img\/([1-9A-HJ-NP-Za-km-z]{32,44})$/);
  if (m && req.method === "PUT") {
    const buf = await req.arrayBuffer();
    const sig = new Uint8Array(buf.slice(0, 8));
    if (buf.byteLength < 100 || buf.byteLength > 20 * 1024 * 1024 || sig[0] !== 0x89 || sig[1] !== 0x50) return J({ error: "not a PNG (or over 20 MB)" }, 400);
    await KV.put("stolen:img:" + m[1], buf);
    return J({ ok: true, url: url.origin + "/api/stolen/" + m[1] + ".png", bytes: buf.byteLength });
  }

  // PUT /api/stolen/meta/<mint>  body = {metadata, orig:{name, uri}}  (original is kept from the first save, never overwritten)
  m = p.match(/^\/api\/stolen\/meta\/([1-9A-HJ-NP-Za-km-z]{32,44})$/);
  if (m && req.method === "PUT") {
    let b; try { b = await req.json() } catch { return J({ error: "bad json" }, 400) }
    if (!b || typeof b.metadata !== "object" || !b.orig || !b.orig.uri) return J({ error: "missing metadata or original" }, 400);
    const ours = url.origin + "/api/stolen/" + m[1] + ".json";
    let orig = await KV.get("stolen:orig:" + m[1], { type: "json" });
    if (!orig) {
      if (String(b.orig.uri).includes("/api/stolen/")) return J({ error: "The original link already points at a STOLEN file; refusing to save it as the original." }, 400);
      orig = { name: String(b.orig.name || "").slice(0, 64), uri: String(b.orig.uri).slice(0, 400), at: Date.now() };
      await KV.put("stolen:orig:" + m[1], JSON.stringify(orig), { metadata: orig });
    }
    const body = JSON.stringify(b.metadata);
    if (body.length > 200000) return J({ error: "metadata too big" }, 400);
    await KV.put("stolen:meta:" + m[1], body);
    return J({ ok: true, uri: ours, orig });
  }

  // re-issue records: stolen mint -> new mint. Every planned address is kept (tried) so a retry can check the chain first and never mint twice.
  if (p === "/api/stolen/reissue" && req.method === "POST") {
    let b; try { b = await req.json() } catch { return J({ error: "bad json" }, 400) }
    const out = {};
    for (const x of [].concat(b.items || []).slice(0, 200)) {
      if (!MINT.test(x.old || "") || !MINT.test(x.new || "") || !/^(planned|ok|fail)$/.test(x.state || "")) continue;
      const r = (await KV.get("stolen:reissue:" + x.old, { type: "json" })) || { tried: [] };
      if (r.state === "ok" && r.new !== x.new && x.state !== "ok") { out[x.old] = r; continue } // never downgrade a confirmed re-issue
      if (!r.tried.includes(x.new)) r.tried.push(x.new);
      r.new = x.new; r.state = x.state; r.at = Date.now();
      await KV.put("stolen:reissue:" + x.old, JSON.stringify(r), { metadata: { new: r.new, state: r.state } });
      out[x.old] = r;
    }
    return J({ ok: true, items: out });
  }
  if (p === "/api/stolen/reissues" && req.method === "GET") {
    const items = {}; let cursor;
    do {
      const r = await KV.list({ prefix: "stolen:reissue:", cursor });
      for (const k of r.keys) items[k.name.slice(15)] = await KV.get(k.name, { type: "json" });
      cursor = r.list_complete ? null : r.cursor;
    } while (cursor);
    return J({ items });
  }

  // POST /api/stolen/state {mint, marked}  records an undo (or re-mark) after the chain update lands
  if (p === "/api/stolen/state" && req.method === "POST") {
    let b; try { b = await req.json() } catch { return J({ error: "bad json" }, 400) }
    for (const mint of [].concat(b.mints || []).slice(0, 200)) {
      if (!MINT.test(mint)) continue;
      const o = await KV.get("stolen:orig:" + mint, { type: "json" }); if (!o) continue;
      if (b.marked) delete o.undone; else o.undone = Date.now();
      await KV.put("stolen:orig:" + mint, JSON.stringify(o), { metadata: o });
    }
    return J({ ok: true });
  }
  return null;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/stolen/")) {
      try { const r = await stolenApi(req, env, url); if (r) return r } catch (e) { return J({ error: "server error: " + String(e && e.message || e).slice(0, 200) }, 500) }
      return J({ error: "not found" }, 404);
    }
    if (url.pathname.startsWith("/api/clip") || url.pathname.startsWith("/api/ac/") || url.pathname === "/api/media") {
      try { const r = await editorApi(req, env, url); if (r) return r } catch (e) { return J({ error: "server error: " + String(e && e.message || e).slice(0, 200) }, 500) }
      return J({ error: "not found" }, 404);
    }
    if (url.pathname.startsWith("/api/")) {
      try { return await api(req, env, url) } catch (e) { return J({ error: "server error" }, 500) }
    }
    return env.ASSETS.fetch(req);
  },
};
