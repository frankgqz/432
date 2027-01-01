// the 432 library API — D1-backed metadata store behind a bearer token.
// the audio bytes live on `main` (the shelf); this holds only the words
// about the music. token = LIBRARY_TOKEN (wrangler secret); the page asks
// for it once and sends it on every call.
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });

// identity: humans arrive through Cloudflare Access (Google login) carrying
// a signed JWT + their email; the lane arrives with the library bearer token
// (= admin). users each keep their own playlist (the ticks) and get 1GB of
// song storage; the admin is unlimited and sees everything.
function b64urlJson(s) {
  const b = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(b);
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
}

import { betterAuth } from "better-auth";

// Better Auth (Frank 2027-01-01: "instead of cloudflare access, can we use
// better auth ... fgg I think uses betterauth too maybe u can copy") - the
// FGG pattern: google-only sign-in over the D1 user table = the closed
// family list
let authInst = null;
function getAuth(env) {
  if (!authInst) {
    authInst = betterAuth({
      database: env.DB,
      secret: env.BETTER_AUTH_SECRET,
      baseURL: "https://432.gqz.app",
      trustedOrigins: ["https://432.gqz.app"],
      socialProviders: {
        google: { clientId: env.GOOGLE_CLIENT_ID || "", clientSecret: env.GOOGLE_CLIENT_SECRET || "", prompt: "select_account" },
      },
      user: {
        additionalFields: { role: { type: "string", defaultValue: "member", input: false } },
      },
      // the closed-list rejection lands back at the app with the code in the
      // url - the client turns it into plain words (Frank 2027-01-01)
      onAPIError: { errorURL: "https://432.gqz.app/" },
      databaseHooks: {
        user: {
          create: {
            // the closed family list - an email not already in the table may
            // not sign in (the seed = the old Access policy's people)
            before: async (user) => {
              const row = await env.DB.prepare("SELECT id FROM user WHERE lower(email) = lower(?)")
                .bind(String(user.email || "")).first();
              if (!row) throw new Error("not on the family list");
              return user;
            },
          },
        },
      },
    });
  }
  return authInst;
}

let jwksCache = { at: 0, keys: [] };

async function accessUser(req, env) {
  const jwt = req.headers.get("Cf-Access-Jwt-Assertion") || "";
  const email = (req.headers.get("Cf-Access-Authenticated-User-Email") || "").toLowerCase();
  if (!jwt || !email || !env.ACCESS_TEAM || !env.ACCESS_AUD) return null;
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  let head, payload;
  try { head = b64urlJson(parts[0]); payload = b64urlJson(parts[1]); } catch { return null; }
  if (payload.aud !== env.ACCESS_AUD) return null;
  if (payload.exp && payload.exp * 1000 < Date.now()) return null;
  if (payload.iss && !String(payload.iss).includes(env.ACCESS_TEAM)) return null;
  if (payload.email && payload.email.toLowerCase() !== email) return null;
  if (Date.now() - jwksCache.at > 600000) {
    try {
      const r = await fetch("https://" + env.ACCESS_TEAM + ".cloudflareaccess.com/cdn-cgi/access/certs");
      jwksCache = { at: Date.now(), keys: ((await r.json()).keys || []) };
    } catch { return null; }
  }
  const jwk = jwksCache.keys.find((k) => k.kid === head.kid) || jwksCache.keys[0];
  if (!jwk) return null;
  try {
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const sig = Uint8Array.from(atob(parts[2].replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, new TextEncoder().encode(parts[0] + "." + parts[1]));
    return ok ? email : null;
  } catch { return null; }
}

// Better Auth's tables (the FGG schema) - also run before any auth request
// (the auth route returns before the general migration)
async function ensureAuthTables(db) {
  await db.exec(`create table if not exists "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null, "role" text not null default 'member')`);
  await db.exec(`create table if not exists "session" ("id" text not null primary key, "expiresAt" date not null, "token" text not null unique, "createdAt" date not null, "updatedAt" date not null, "ipAddress" text, "userAgent" text, "userId" text not null references "user" ("id") on delete cascade)`);
  await db.exec(`create table if not exists "account" ("id" text not null primary key, "accountId" text not null, "providerId" text not null, "userId" text not null references "user" ("id") on delete cascade, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" date, "refreshTokenExpiresAt" date, "scope" text, "password" text, "createdAt" date not null, "updatedAt" date not null)`);
  await db.exec(`create table if not exists "verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" date not null, "createdAt" date not null, "updatedAt" date not null)`);
}

async function who(req, env) {
  const admin = (env.ADMIN_EMAIL || "frankgqz@gmail.com").toLowerCase();
  // the session first (Better Auth), then the library token (the jobs ride
  // it), then the old Access belt while the gate still stands
  try {
    const s = await getAuth(env).api.getSession({ headers: req.headers });
    if (s && s.user) return { email: String(s.user.email || "").toLowerCase(), admin: String(s.user.role || "") === "admin" };
  } catch { /* fall through */ }
  const auth = req.headers.get("authorization") || "";
  if (env.LIBRARY_TOKEN && auth.slice(7) === env.LIBRARY_TOKEN) return { email: admin, admin: true };
  const email = await accessUser(req, env);
  if (email) return { email, admin: email === admin };
  return null;
}

// hidden rows: the hidden(user, id) table is made lazily, once per isolate
let hiddenReady = false;
export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === "/library" || url.pathname === "/library/") {
      // the library IS the site now (Frank 2026-12-21): one page at /
      return Response.redirect(new URL("/", url.origin), 301);
    }
    if (url.pathname.startsWith("/audio/")) {
      // the player's door to the shelf: the browser only carries the library
      // token (the same one it already has for /api/library); the shelf's own
      // key never leaves this worker. whole files, decodeAudioData downstream.
      if (!(await who(req, env))) return json({ error: "unauthorized" }, 401);
      const name = decodeURIComponent(url.pathname.slice("/audio/".length));
      if (!/^[^/\\]+\.(mp3|flac|wav|m4a|ogg|opus|aac)$/i.test(name)) {
        return json({ error: "bad name" }, 400);
      }
      const upstream = await fetch("https://audio.gqz.app/files/" + encodeURIComponent(name), {
        headers: { Authorization: "Bearer " + (env.SHELF_TOKEN || "") },
      });
      if (!upstream.ok) return json({ error: "shelf " + upstream.status }, upstream.status);
      return new Response(upstream.body, {
        status: 200,
        headers: {
          "Content-Type": upstream.headers.get("Content-Type") || "audio/mpeg",
          "Content-Length": upstream.headers.get("Content-Length") || "",
          "Cache-Control": "private, max-age=86400",
        },
      });
    }
    if (url.pathname.startsWith("/render/")) {
      // the temporal-render door (Frank 2026-12-29: renders live on main):
      // same auth and same shelf proxy as /audio/, but the lane's renders
      // directory. the browser only ever carries the library token.
      if (!(await who(req, env))) return json({ error: "unauthorized" }, 401);
      const name = decodeURIComponent(url.pathname.slice("/render/".length));
      if (!/^[^/\\]+\.opus$/.test(name)) {
        return json({ error: "bad name" }, 400);
      }
      const upstream = await fetch("https://audio.gqz.app/renders/" + encodeURIComponent(name), {
        headers: {
          Authorization: "Bearer " + (env.SHELF_TOKEN || ""),
          // the pill's cell-digit probes ask for byte 0 only
          ...(req.headers.get("range") ? { Range: req.headers.get("range") } : {}),
        },
      });
      if (!upstream.ok) return json({ error: "shelf " + upstream.status }, upstream.status);
      return new Response(upstream.body, {
        status: 200,
        headers: {
          "Content-Type": upstream.headers.get("Content-Type") || "audio/ogg",
          "Content-Length": upstream.headers.get("Content-Length") || "",
          "Cache-Control": "private, max-age=86400",
        },
      });
    }
    if (url.pathname.startsWith("/analyze/")) {
      // the accurate votes lane (Frank 2026-12-27: "re-analyze server
      // as another option") - the shelf runs librosa on the file it
      // already holds and answers with the votes
      if (!(await who(req, env))) return json({ error: "unauthorized" }, 401);
      const name = decodeURIComponent(url.pathname.slice("/analyze/".length));
      if (!/^[^/\\]+\.(mp3|flac|wav|m4a|ogg|opus|aac)$/i.test(name)) {
        return json({ error: "bad name" }, 400);
      }
      const upstream = await fetch("https://audio.gqz.app/analyze", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + (env.SHELF_TOKEN || ""),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ file: name }),
      });
      const body = await upstream.text();
      return new Response(body, {
        status: upstream.status,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(req); // static assets (also safe with run_worker_first)
    }
    // the auth door (Better Auth owns /api/auth/* - sign-in, sign-out,
    // the google callback) - reachable without a session by design
    if (url.pathname.startsWith("/api/auth/")) {
      await ensureAuthTables(env.DB);
      return getAuth(env).handler(req);
    }
    const me = await who(req, env);
    if (!me) return json({ error: "unauthorized" }, 401);

    // the source-quality tags are DERIVED on read (Frank 2026-12-31) -
    // never stored, never counted twice
    const DERIVED_TAGS = new Set(["256kbps", "rendered 256", "256 available", "256 downloaded", "256", "no 256", "256 unknown"]);
    const db = env.DB;
    // hidden rows: deleted from YOUR view while others' playlists still
    // depend on them (Frank 2026-12-30: "stays in catalog main library, just
    // doesn't exist in their view") - made once per isolate
    if (!hiddenReady) {
      try { await db.exec("CREATE TABLE IF NOT EXISTS hidden (user TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (user, id))"); } catch { /* exists */ }
      // who asked for a song's bpm cells carries their weight (Frank
      // 2026-12-30, option C: "the renderer carries the GB weight ... so
      // some way to track who requested a specific render in the database")
      try { await db.exec("ALTER TABLE tracks ADD COLUMN rendered_by TEXT NOT NULL DEFAULT ''"); } catch { /* exists */ }
      // the source stream's bitrate (Frank 2026-12-31: "indicate which songs
      // are 256") - Premium 774 (~256k) vs the standard ~130k one
      try { await db.exec("ALTER TABLE tracks ADD COLUMN srcKbps INTEGER NOT NULL DEFAULT 0"); } catch { /* exists */ }
      // does youtube OFFER the Premium 256k stream for the url (Frank
      // 2026-12-31: "a way to show 256 available") - the check's state:
      // 0 never checked, 1 available, 2 "no 256" (confirmed), 3 unknown
      try { await db.exec("ALTER TABLE tracks ADD COLUMN avail256 INTEGER NOT NULL DEFAULT 0"); } catch { /* exists */ }
      // the audio quality fact (Frank 2027-01-01): the top audio rate youtube offers
      try { await db.exec("ALTER TABLE tracks ADD COLUMN bestKbps INTEGER NOT NULL DEFAULT 0"); } catch { /* exists */ }
      // the manual bpm override (Frank 2026-12-31: "a way to click the song
      // specs pill like the bpm 440 etc and set a manual bpm / reset (so
      // that the song speeds up or slows down custom when mixing to
      // 115/128/138 etc)") - NULL = the measured value stands
      try { await db.exec("ALTER TABLE tracks ADD COLUMN bpmManual REAL"); } catch { /* exists */ }
      // the custom tag vocabulary is per gmail login (Frank 2027-01-01:
      // "other custom tags should be per gmail login ... when adding a
      // (track with tags) do the tags pop up on the user's own library") -
      // the 8 computed chips stay global. the rebuild folds the legacy
      // shared list into the admin's vocabulary.
      const vocabUser = await db.prepare("SELECT name FROM pragma_table_info('vocab') WHERE name = 'user'").first();
      if (!vocabUser) {
        await db.exec("CREATE TABLE vocab2 (user TEXT NOT NULL DEFAULT '', tag TEXT NOT NULL, PRIMARY KEY (user, tag))");
        await db.exec("INSERT OR IGNORE INTO vocab2 (user, tag) SELECT 'frankgqz@gmail.com', tag FROM vocab");
        await db.exec("DROP TABLE vocab");
        await db.exec("ALTER TABLE vocab2 RENAME TO vocab");
      }
      // the premium-lane pip's memory (Frank 2027-01-01: "how do I visually
      // see if a premium cookie is active")
      await db.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)");
      await ensureAuthTables(db);
      hiddenReady = true;
    }
    try {
      // ---------- the library ----------
      if (url.pathname === "/api/library" && req.method === "GET") {
        // your library = shared rows + your imports + anything in your
        // playlist (the shared catalog - never a copy), minus your hidden rows
        const tracks = await db.prepare(
          "SELECT id, name, tags, imported_url, orig_url, orig_title, requested, status, ord, secs, file, owner, bytes, progress, " +
            "tuningCents, tuningConfidence, songKey, bpm, lufs, temporal, renders, srcKbps, avail256, bestKbps, bpmManual FROM tracks " +
            "WHERE id NOT IN (SELECT id FROM hidden WHERE user = ?1) AND (" +
            "1=1" +
            ") ORDER BY ord, added_at, name",
        ).bind(me.email).all();
        const vocab = await db.prepare("SELECT tag FROM vocab WHERE user = ?1 ORDER BY tag").bind(me.email).all();
        const purges = await db.prepare("SELECT name FROM purges").all();
        const pl = await db.prepare("SELECT id, wanted FROM playlist WHERE user = ?1").bind(me.email).all();
        const want = new Map(pl.results.map((r) => [r.id, !!r.wanted]));
        const laneRow = await db.prepare("SELECT v FROM meta WHERE k = 'lane'").first();
        return json({
          me: me.email,
          admin: me.admin,
          lane: laneRow ? JSON.parse(laneRow.v) : null,
          tracks: tracks.results.map((r) => ({
            id: String(r.id),
            name: r.name,
            // the quality markers are FACTS like the key - shown, never
            // user-editable (Frank 2026-12-31: "for these they shouldn't be
            // tags that I can edit it should be or not be, similar to the
            // songs key or whatever")
            marks: [
              // "256 available" = a 256 song, rendered or not (Frank
              // 2026-12-31: "256 available as a tag / 256 rendered not a tag.
              // because that is just 256 available + rendered") - the 200
              // floor because the Premium 774 stream MEASURES 220-260k
              // (VBR) while the standard one measures 100-140k
              // the two source facts moved to the client's virtTags (Frank
              // 2027-01-01: "256 downloaded / 256 available ... to separate
              // the OR") - one home, never counted twice
              ],
            tags: JSON.parse(r.tags || "[]").filter((x) => !DERIVED_TAGS.has(String(x))),
            url: r.imported_url || "",
            link: r.orig_url || r.imported_url || "",
            origUrl: r.orig_url || "",
            origTitle: r.orig_title || "",
            wanted: want.get(r.id) || false,
            requested: !!r.requested,
            status: r.status,
            ord: r.ord || 0,
            secs: r.secs || 0,
            file: r.file || "",
            owner: r.owner || "",
            bytes: r.bytes || 0,
            progress: r.progress || "",
            tuningCents: r.tuningCents ?? null,
            tuningConfidence: r.tuningConfidence ?? null,
            key: r.songKey ?? null,
            bpm: r.bpm ?? null,
            bpmManual: r.bpmManual ?? null,
            lufs: r.lufs ?? null,
            srcKbps: r.srcKbps || 0,
            avail256: r.avail256 || 0,
            bestKbps: r.bestKbps || 0,
            // temporal (Frank 2026-12-29): the add-time "temporal render" ask,
            // and how many of the 10% cells the shelf actually holds (the
            // pill's "origin" vs "rendered" words read this)
            temporal: r.temporal || 0,
            renders: r.renders || 0,
          })),
          vocab: vocab.results.map((r) => r.tag),
          purges: purges.results.map((r) => r.name),
        });
      }

      // the official youtube title for a link - the source's name
      const officialTitle = async (link) => {
        const m = String(link).match(/[?&]v=([\w-]{11})/) || String(link).match(/youtu\.be\/([\w-]{11})/)
          || String(link).match(/shorts\/([\w-]{11})/);
        const vid = m ? m[1] : (/^[\w-]{11}$/.test(String(link)) ? String(link) : "");
        if (!vid) return "";
        try {
          const r = await fetch(
            "https://www.youtube.com/oembed?url=" + "https://www.youtube.com/watch?v=" + vid + "&format=json",
          );
          if (!r.ok) return "";
          const j = await r.json();
          return String(j.title || "");
        } catch {
          return "";
        }
      };

      // someone else's library view (Frank 2026-12-30): their rows (imports +
      // shared + their playlist), their tick state, their hidden rows gone
      if (url.pathname === "/api/view" && req.method === "GET") {
        const who = String(url.searchParams.get("user") || "").toLowerCase();
        if (!who) return json({ error: "user required" }, 400);
        const rows = await db.prepare(
          "SELECT t.*, COALESCE(p.wanted, 0) AS wanted FROM tracks t LEFT JOIN playlist p ON p.id = t.id AND p.user = ?1 " +
            "WHERE t.id NOT IN (SELECT id FROM hidden WHERE user = ?1) AND (t.owner = '' OR t.owner = ?1 OR p.wanted = 1) " +
            "ORDER BY t.ord, t.added_at, t.name",
        ).bind(who).all();
        // the same row shape /api/library hands the page (tags parsed,
        // the client's field names)
        return json({
          visiting: who,
          tracks: rows.results.map((r) => ({
            id: String(r.id),
            name: r.name,
            // the quality markers are FACTS like the key - shown, never
            // user-editable (Frank 2026-12-31: "for these they shouldn't be
            // tags that I can edit it should be or not be, similar to the
            // songs key or whatever")
            marks: [
              // "256 available" = a 256 song, rendered or not (Frank
              // 2026-12-31: "256 available as a tag / 256 rendered not a tag.
              // because that is just 256 available + rendered") - the 200
              // floor because the Premium 774 stream MEASURES 220-260k
              // (VBR) while the standard one measures 100-140k
              // the two source facts moved to the client's virtTags (Frank
              // 2027-01-01: "256 downloaded / 256 available ... to separate
              // the OR") - one home, never counted twice
              ],
            tags: JSON.parse(r.tags || "[]").filter((x) => !DERIVED_TAGS.has(String(x))),
            url: r.imported_url || "",
            link: r.orig_url || r.imported_url || "",
            origUrl: r.orig_url || "",
            origTitle: r.orig_title || "",
            wanted: !!r.wanted,
            requested: !!r.requested,
            status: r.status,
            ord: r.ord || 0,
            secs: r.secs || 0,
            file: r.file || "",
            owner: r.owner || "",
            bytes: r.bytes || 0,
            progress: r.progress || "",
            tuningCents: r.tuningCents ?? null,
            tuningConfidence: r.tuningConfidence ?? null,
            key: r.songKey ?? null,
            bpm: r.bpm ?? null,
            bpmManual: r.bpmManual ?? null,
            lufs: r.lufs ?? null,
            temporal: r.temporal || 0,
            renders: r.renders || 0,
            srcKbps: r.srcKbps || 0,
            avail256: r.avail256 || 0,
            bestKbps: r.bestKbps || 0,
          })),
        });
      }

      // upsert one row or a batch: {tracks:[...]} or {track:{...}}. the ticks
      // are per-user (the playlist table); row fields belong to the row's
      // owner (or the admin). non-admin song storage is capped at 1GB.
      if (url.pathname === "/api/library" && req.method === "POST") {
        const body = await req.json();
        // the lane identity ping (job.py at every jar fetch) - the source
        // of the premium pip (Frank 2027-01-01: "how do I visually see if a
        // premium cookie is active")
        if (body.lane) {
          const v = JSON.stringify({ ident: String(body.lane.ident || ""), at: Number(body.lane.at) || Date.now() });
          await db.prepare("INSERT INTO meta (k, v) VALUES ('lane', ?1) ON CONFLICT(k) DO UPDATE SET v = ?1").bind(v).run();
          // the lane rides the job's report() too (Frank 2027-01-01) - a
          // lane-only ping ends here, a report continues to its row update
          if (!body.job && !body.track && !body.tracks) return json({ ok: true });
        }
        // pipeline stamps (job.py / lane.py) write THEIR OWN columns only -
        // a full-row echo clobbered whatever Frank changed mid-download
        // (name, tags, the playlist tick -> "the title is crossed out",
        // Frank 2026-12-26) and could un-ship a finished row ("songs
        // redownload after download"). the guards keep queued writes from
        // ever un-shipping a row or wiping a live progress stamp.
        if (body.job) {
          const jrows = body.tracks || (body.track ? [body.track] : []);
          for (const t of jrows) {
            const id = String(t.id || "");
            const ex = await db.prepare(
              "SELECT status, progress, file, secs FROM tracks WHERE id = ?1",
            ).bind(id).first();
            if (!ex) continue;
            // a shipped row only ever accepts a shipped stamp - a stale
            // queued/failed stamp from the other engine may not un-ship it
            if (ex.status === "shipped" && t.status !== "shipped") continue;
            await db.prepare(
              "UPDATE tracks SET " +
                // a probe's own "checking" stamp may clear itself (Frank
                // 2027-01-01) - the guard still shields live download progress
                "progress = CASE WHEN ?2 = '' AND ?3 <> 'shipped' AND tracks.progress NOT LIKE 'checking%' THEN tracks.progress ELSE ?2 END, " +
                "status = ?3, " +
                "file = CASE WHEN ?4 = '' THEN tracks.file ELSE ?4 END, " +
                "bytes = CASE WHEN ?5 > 0 THEN ?5 ELSE bytes END, " +
                "secs = CASE WHEN ?6 > 0 THEN ?6 ELSE secs END, " +
                "tuningCents = COALESCE(?7, tuningCents), tuningConfidence = COALESCE(?8, tuningConfidence), " +
                "songKey = COALESCE(?9, songKey), bpm = COALESCE(?10, bpm), lufs = COALESCE(?11, lufs), " +
                // the temporal-render stamp (job.py): how many 10% cells now
                // live on the shelf - only ever written by the lane
                "renders = COALESCE(?12, renders), " +
                "srcKbps = COALESCE(?13, srcKbps), " +
                "avail256 = COALESCE(?14, avail256), " +
                "bestKbps = COALESCE(?15, bestKbps) " +
                "WHERE id = ?1",
            ).bind(
              id,
              String(t.progress ?? ""),
              t.status === "shipped" ? "shipped" : "queued",
              String(t.file || ""),
              Number(t.bytes) || 0,
              Number(t.secs) || 0,
              t.tuningCents == null ? null : Number(t.tuningCents),
              t.tuningConfidence == null ? null : Number(t.tuningConfidence),
              t.key == null ? null : String(t.key),
              t.bpm == null ? null : Number(t.bpm),
              t.lufs == null ? null : Number(t.lufs),
              t.renders == null ? null : Number(t.renders),
              t.srcKbps == null ? null : Number(t.srcKbps),
              t.avail256 == null ? null : Number(t.avail256),
              t.bestKbps == null ? null : Number(t.bestKbps),
            ).run();
          }
          return json({ saved: jrows.length });
        }
        // reorder-only saves (the drag): ord and nothing else - a stale
        // full-row echo used to re-kick queued rows and revert his ticks
        if (body.orders) {
          for (const o of body.orders) {
            const id = String(o.id || "");
            if (!id) continue;
            if (!me.admin) {
              const row = await db.prepare("SELECT owner FROM tracks WHERE id = ?1").bind(id).first();
              if (row && row.owner !== me.email) continue;
            }
            await db.prepare("UPDATE tracks SET ord = ?2 WHERE id = ?1")
              .bind(id, Number(o.ord) || 0).run();
          }
          return json({ saved: body.orders.length });
        }
        const rows = body.tracks || (body.track ? [body.track] : []);
        if (!rows.length) return json({ error: "no rows" }, 400);
        if (!me.admin && body.track) {
          // 1GB for non-admins, charged to the PLAYLIST not the imports
          // (Frank 2026-12-30: "adding to personal playlist, doesn't make
          // new copies in the hard disk, but it does add to that person's
          // GB") - one shelf file, every member carries its bytes
          const tid = String(body.track.id || "");
          const used = await db.prepare(
            "SELECT COALESCE((SELECT SUM(t.bytes + CASE WHEN t.bytes = 0 THEN t.secs * 20500 ELSE 0 END) FROM tracks t JOIN playlist p ON p.id = t.id WHERE p.user = ?1 AND p.wanted = 1 AND t.id != ?2), 0) + COALESCE((SELECT SUM(t.secs * 32000 * t.renders) FROM tracks t WHERE t.rendered_by = ?1 AND t.renders > 0 AND t.id != ?2), 0) AS b",
          ).bind(me.email, tid).first();
          const est = body.track.wanted ? (Number(body.track.secs) || 0) * 20500 : 0;
          if ((used.b || 0) + est > 1073741824) return json({ error: "1GB storage limit reached" }, 403);
        }
        const stmt = db.prepare(
          "INSERT INTO tracks (id, name, tags, orig_url, orig_title, requested, status, ord, secs, file, owner, bytes, progress, tuningCents, tuningConfidence, songKey, bpm, lufs, imported_url, temporal, renders, bpmManual, bestKbps) " +
            "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, COALESCE(?21, 0), ?22, CASE WHEN ?24 = 1 THEN ?23 END, COALESCE(?25, 0)) ON CONFLICT(id) DO UPDATE SET " +
            "name=?2, tags=?3, orig_url=?4, orig_title=?5, requested=?6, " +
            // a plain save may never un-ship a row or clear a live stamp -
            // only an explicit download request (?20) may (Frank 2026-12-26:
            // "why do some songs after download redownload" - a stale echo
            // from the other device/lane used to flip shipped rows back to
            // queued and kick the whole download again)
            "status=CASE WHEN ?20 = 1 THEN ?7 ELSE tracks.status END, " +
            "ord=?8, secs=CASE WHEN ?20 = 1 THEN ?9 WHEN ?9 > 0 THEN ?9 ELSE tracks.secs END, " +
            "file=CASE WHEN ?20 = 1 THEN ?10 ELSE tracks.file END, " +
            // owner is FIXED at insert (Frank 2027-01-01: "the current
            // library belongs to frankgqz@gmail.com" / "no such thing as
            // shared") - an update must never reassign it (a re-add used to
            // clobber it to "" and drop the row out of the library tab)
            "bytes=CASE WHEN ?12 > 0 THEN ?12 ELSE bytes END, " +
            "bestKbps=CASE WHEN ?25 > 0 THEN ?25 ELSE tracks.bestKbps END, " +
            "progress=CASE WHEN ?20 = 1 THEN ?13 ELSE tracks.progress END, " +
            // a pasted replacement URL IS a new video for this slot (Frank
            // 2026-12-24: "new url pastes replace the original url and the
            // original video - the new url video takes that slot -
            // intentional") - so a URL change resets the votes (the lane
            // re-measures from the new download), while any other edit keeps
            // them (a name tweak must not drop the analysis)
            "tuningCents=CASE WHEN COALESCE(?4,'') <> COALESCE(tracks.orig_url,'') THEN ?14 ELSE COALESCE(?14, tuningCents) END, " +
            "tuningConfidence=CASE WHEN COALESCE(?4,'') <> COALESCE(tracks.orig_url,'') THEN ?15 ELSE COALESCE(?15, tuningConfidence) END, " +
            "songKey=CASE WHEN COALESCE(?4,'') <> COALESCE(tracks.orig_url,'') THEN ?16 ELSE COALESCE(?16, songKey) END, " +
            "bpm=CASE WHEN COALESCE(?4,'') <> COALESCE(tracks.orig_url,'') THEN ?17 ELSE COALESCE(?17, bpm) END, " +
            "lufs=CASE WHEN COALESCE(?4,'') <> COALESCE(tracks.orig_url,'') THEN ?18 ELSE COALESCE(?18, lufs) END, " +
            "imported_url=CASE WHEN ?19 <> '' THEN ?19 ELSE tracks.imported_url END, " +
            // temporal is Frank's add-time ask (present on saves = editable;
            // ABSENT keeps whatever is stored - an old client's echo must
            // not wipe the flag). renders is JOB-owned: never written here.
            // the manual bpm: reset writes NULL, a URL swap re-measures so
            // the override goes with the old video, an ABSENT property (an
            // old bundle's echo) keeps the stored value
            "bpmManual=CASE WHEN COALESCE(?4,'') <> COALESCE(tracks.orig_url,'') THEN NULL WHEN ?24 = 1 THEN ?23 ELSE tracks.bpmManual END, " +
            "temporal=COALESCE(?21, temporal)",
        );
        const tick = db.prepare(
          "INSERT INTO playlist (user, id, wanted) VALUES (?1, ?2, ?3) ON CONFLICT(user, id) DO UPDATE SET wanted=?3",
        );
        const kicked = [];
        for (const t of rows) {
          const id = String(t.id || crypto.randomUUID());
          if (t.wanted !== undefined) await tick.bind(me.email, id, t.wanted ? 1 : 0).run();
          if (!me.admin) {
            const row = await db.prepare("SELECT owner FROM tracks WHERE id = ?1").bind(id).first();
            if (row && row.owner !== me.email) continue; // others' rows: tick-only
          }
          // the name follows the SOURCE whenever the pipeline touches the
          // track (Frank 2026-12-22: "custom names get wiped by the official
          // name if a track is redownloaded/shipped") - the wipe happens at
          // the request, so the shelf file also gets named after the source.
          // body.kick = the download intent flag: only the download button,
          // redownload, retry or a url swap may move download state or kick
          // a job - a rename/tag/tick/reorder save never starts a download
          // (Frank 2026-12-26: "why do some songs after download redownload")
          // render-only kick (Frank 2026-12-29: "an option in dropdown to
          // render the temporal ones") - the shelf master already exists:
          // produce its bpm cells, never re-download
          const willRender = body.render === true && t.status === "shipped" && !t.progress && !!t.file;
          // unrender (Frank 2026-12-30: "unrender \u2192 deletes the bpm renders")
          const willUnrender = body.unrender === true && t.status === "shipped" && !t.progress && !!t.file;
          // 256-availability probe (Frank 2026-12-31: "a way to show 256
          // available") - metadata only: asks youtube what streams exist
          // the probe is metadata-only - it works BEFORE the download too (Frank
          // 2027-01-01: "before download - dropdown - also allow check 256")
          const willProbe256 = body.probe256 === true && (!t.progress || String(t.progress || "").startsWith("checking")) && !!(t.link || t.origUrl || t.url);
          const willKick = body.kick === true && t.requested && !t.progress && t.status !== "shipped" && (t.link || t.origUrl || t.url);
          if (willKick) {
            const official = await officialTitle(String(t.link || t.origUrl || t.url || ""));
            if (official) {
              t.name = official;
              t.origTitle = official;
            }
          }
          await stmt.bind(
            id,
            String(t.name || ""),
            JSON.stringify((t.tags || []).filter((x) => !DERIVED_TAGS.has(String(x)))),
            String(t.link || t.origUrl || t.url || ""),
            String(t.origTitle || ""),
            t.requested ? 1 : 0,
            t.status === "shipped" ? "shipped" : "queued",
            Number(t.ord) || 0,
            Number(t.secs) || 0,
            String(t.file || ""),
            // every add belongs to the adder (Frank 2027-01-01) - the old
            // admin-"" shelf convention made new adds ownerless and the
            // library tab (owner === me) never showed them
            String(t.owner || me.email),
            Number(t.bytes) || 0,
            String(t.progress ?? ""),
            t.tuningCents == null ? null : Number(t.tuningCents),
            t.tuningConfidence == null ? null : Number(t.tuningConfidence),
            t.key == null ? null : String(t.key),
            t.bpm == null ? null : Number(t.bpm),
            t.lufs == null ? null : Number(t.lufs),
            String(t.url || ""),
            body.kick ? 1 : 0,
            // ?21 temporal (Frank's add-time ask; null = absent, keeps the
            // stored flag), ?22 renders (job-owned, always starts at 0)
            t.temporal == null ? null : (Number(t.temporal) ? 1 : 0),
            0,
            // ?23 the manual bpm value (null = reset), ?24 = was the
            // property present at all (Frank 2026-12-31)
            t.bpmManual == null ? null : Number(t.bpmManual),
            "bpmManual" in t ? 1 : 0,
            // ?25 the audio quality fact (Frank 2027-01-01): the top audio
            // rate youtube offers (0 = unknown, keeps the stored value)
            Number(t.bestKbps) || 0,
          ).run();
          // option C: stamp who asked for the cells (charged to them), and
          // clear it when the cells go (un-render drops the files AND the
          // weight - others fall back to live stretch until someone else
          // requests the render)
          if (willRender) {
            await db.prepare("UPDATE tracks SET rendered_by = ?2 WHERE id = ?1").bind(id, me.email).run();
          }
          if (willUnrender) {
            await db.prepare("UPDATE tracks SET rendered_by = '' WHERE id = ?1").bind(id).run();
          }
          // the download door: a fresh request (progress empty) goes straight
          // to the shelf's import job - no waiting for any tick (Frank
          // 2026-12-22: "when I click download, it directly downloads")
          if (willKick || willRender || willUnrender || willProbe256) {
            // ratios = a single-cell render ask (a play at that tempo);
            // absent = the whole grid (Frank 2026-12-31: "if I play a song
            // at 0.9x main should bake it")
            const ratios = Array.isArray(body.ratios)
              ? body.ratios.filter((r) => typeof r === "number" && isFinite(r)).slice(0, 4)
              : null;
            kicked.push({ ...t, id, renderOnly: willRender, unrenderOnly: willUnrender, probe256: willProbe256, ratios, renderAfter: body.renderAfter === true, analyzeAsk: body.analyze === true });
          }
        }
        if (kicked.length) {
          ctx.waitUntil(Promise.all(kicked.map((t) =>
            fetch("https://audio.gqz.app/fetch", {
              method: "POST",
              headers: {
                Authorization: "Bearer " + (env.SHELF_TOKEN || ""),
                "content-type": "application/json",
              },
              body: JSON.stringify({
                track: t,
                token: env.LIBRARY_TOKEN || "",
                render_only: t.renderOnly === true,
                unrender_only: t.unrenderOnly === true,
                probe_256: t.probe256 === true,
                render_after: t.renderAfter === true,
                analyze: t.analyzeAsk === true,
                ratios: Array.isArray(t.ratios) && t.ratios.length ? t.ratios : null,
              }),
            }).catch(() => {}),
          )));
        }
        return json({ saved: rows.length, kicked: kicked.length });
      }

      if (url.pathname === "/api/library/item" && req.method === "DELETE") {
        const id = url.searchParams.get("id");
        const row = await db.prepare("SELECT name, owner, file FROM tracks WHERE id = ?1").bind(id).first();
        if (!row) return json({ deleted: 0 });
        if (!me.admin && row.owner !== me.email) return json({ error: "not your row" }, 403);
        // the file survives for the others (Frank 2026-12-30: "if original
        // owner deletes imported songs, it leaves their playlist, but stays
        // in main as other people's playlists depends on them")
        const dep = await db.prepare(
          "SELECT COUNT(*) AS n FROM playlist WHERE id = ?1 AND user != ?2 AND wanted = 1",
        ).bind(id, me.email).first();
        if (Number((dep && dep.n) || 0) > 0) {
          // gone from YOUR view, alive in main for the others (Frank
          // 2026-12-30: "stays in catalog main library, just doesn't exist
          // in their view")
          await db.prepare("DELETE FROM playlist WHERE id = ?1 AND user = ?2").bind(id, me.email).run();
          await db.prepare("INSERT INTO hidden (user, id) VALUES (?1, ?2) ON CONFLICT(user, id) DO NOTHING")
            .bind(me.email, id).run();
          return json({ deleted: 0, kept: 1, others: Number(dep.n) });
        }
        // the shelf file is named after the source AT DOWNLOAD time - purge by
        // that name (t.file), not the row's current title, or a rename (names
        // now track the source) orphans the audio on the shelf
        const shelf = String(row.file || "").replace(/\.mp3$/i, "");
        await db.prepare("INSERT INTO purges (name) VALUES (?1) ON CONFLICT(name) DO NOTHING")
          .bind(shelf || row.name).run();
        await db.prepare("DELETE FROM tracks WHERE id = ?1").bind(id).run();
        await db.prepare("DELETE FROM playlist WHERE id = ?1").bind(id).run();
        return json({ deleted: 1, purge: row.name });
      }

      // undownload (Frank 2026-12-27): keep the row, drop the bytes - the
      // shelf file rides the usual purge queue and the row falls back to the
      // download button (requested 0 so nothing re-fetches it by itself)
      if (url.pathname === "/api/library/undownload" && req.method === "POST") {
        const body = await req.json();
        const id = String(body.id || "");
        const row = await db.prepare("SELECT name, owner, file FROM tracks WHERE id = ?1").bind(id).first();
        if (!row) return json({ error: "no row" }, 404);
        if (!me.admin && row.owner !== me.email) return json({ error: "not your row" }, 403);
        const shelf = String(row.file || "").replace(/\.mp3$/i, "");
        await db.prepare("INSERT INTO purges (name) VALUES (?1) ON CONFLICT(name) DO NOTHING")
          .bind(shelf || row.name).run();
        await db.prepare(
          "UPDATE tracks SET status = 'queued', requested = 0, file = '', bytes = 0, progress = '' WHERE id = ?1",
        ).bind(id).run();
        return json({ undownloaded: 1, purge: shelf || row.name });
      }

      // who am I (+ storage usage) - the page's login state
      if (url.pathname === "/api/playlists" && req.method === "GET") {
        const rows = await db.prepare(
          "SELECT name, ids, saved_at FROM saved WHERE user = ?1 ORDER BY saved_at DESC",
        ).bind(me.email).all();
        return json({ playlists: rows.results.map((r) => ({
          name: r.name, ids: JSON.parse(r.ids || "[]"), savedAt: r.saved_at,
        })) });
      }
      // every user's saved playlists - the playlist browser (Frank 2026-12-30:
      // "everyone's playlist, with their name underneath")
      if (url.pathname === "/api/playlists/all" && req.method === "GET") {
        const rows = await db.prepare(
          "SELECT name, ids, saved_at, user FROM saved ORDER BY saved_at DESC",
        ).all();
        return json({ playlists: rows.results.map((r) => ({
          name: r.name, ids: JSON.parse(r.ids || "[]"), savedAt: r.saved_at,
          owner: r.user || "",
        })) });
      }
      if (url.pathname === "/api/playlists" && req.method === "POST") {
        const body = await req.json();
        const name = String(body.name || "").trim();
        // new snapshots carry {id, name, file} so apply can recover a song by
        // name when its id drifts (delete + re-add); legacy strings still work
        const ids = Array.isArray(body.ids) ? body.ids.map((x) =>
          x && typeof x === "object"
            ? { id: String(x.id || ""), name: String(x.name || ""), file: String(x.file || "") }
            : String(x),
        ) : [];
        if (!name) return json({ error: "name required" }, 400);
        await db.prepare(
          "INSERT INTO saved (user, name, ids, saved_at) VALUES (?1, ?2, ?3, ?4) " +
            "ON CONFLICT(user, name) DO UPDATE SET ids=?3, saved_at=?4",
        ).bind(me.email, name, JSON.stringify(ids), new Date().toISOString()).run();
        return json({ ok: true });
      }
      if (url.pathname === "/api/playlists" && req.method === "DELETE") {
        await db.prepare("DELETE FROM saved WHERE user = ?1 AND name = ?2")
          .bind(me.email, url.searchParams.get("name") || "").run();
        return json({ ok: true });
      }
      if (url.pathname === "/api/playlists/apply" && req.method === "POST") {
        const body = await req.json();
        const items = Array.isArray(body.ids) ? body.ids : [];
        await db.prepare("DELETE FROM playlist WHERE user = ?1").bind(me.email).run();
        for (const it of items) {
          // Frank 2026-12-30: "not applying the checkboxes properly on some
          // songs" - a saved id goes stale when its song is deleted and
          // re-added (new id), so fall back to matching by name/file. legacy
          // snapshots are plain id strings; new ones are {id, name, file}.
          const id = it && typeof it === "object" ? String(it.id || "") : String(it);
          const nm = it && typeof it === "object" ? String(it.name || "") : "";
          const fl = it && typeof it === "object" ? String(it.file || "") : "";
          let target = "";
          if (id) {
            const byId = await db.prepare("SELECT id FROM tracks WHERE id = ?1").bind(id).first();
            if (byId) target = String(byId.id);
          }
          if (!target && (nm || fl)) {
            const byName = await db.prepare(
              "SELECT id FROM tracks WHERE name = ?1 OR file = ?1 OR name = ?2 OR file = ?2 LIMIT 1",
            ).bind(nm, fl).first();
            if (byName) target = String(byName.id);
          }
          if (!target) continue;
          await db.prepare(
            "INSERT INTO playlist (user, id, wanted) VALUES (?1, ?2, 1) " +
              "ON CONFLICT(user, id) DO UPDATE SET wanted=1",
          ).bind(me.email, target).run();
        }
        return json({ ok: true });
      }
      if (url.pathname === "/api/me" && req.method === "GET") {
        const used = await db.prepare(
          "SELECT COALESCE((SELECT SUM(t.bytes + CASE WHEN t.bytes = 0 THEN t.secs * 20500 ELSE 0 END) FROM tracks t JOIN playlist p ON p.id = t.id WHERE p.user = ?1 AND p.wanted = 1), 0) + COALESCE((SELECT SUM(t.secs * 32000 * t.renders) FROM tracks t WHERE t.rendered_by = ?1 AND t.renders > 0), 0) AS b",
        ).bind(me.email).first();
        return json({
          email: me.email,
          admin: me.admin,
          used: used.b || 0,
          limit: me.admin ? 0 : 1073741824,
          logout: env.ACCESS_TEAM ? "https://" + env.ACCESS_TEAM + ".cloudflareaccess.com/cdn-cgi/access/logout" : "",
        });
      }

      // the lane clears a purge once the server file is gone
      if (url.pathname === "/api/purge" && req.method === "DELETE") {
        await db.prepare("DELETE FROM purges WHERE name = ?1").bind(url.searchParams.get("name")).run();
        return json({ purged: 1 });
      }

      // ---------- the vocabulary (the master tag list) ----------
      if (url.pathname === "/api/vocab" && req.method === "POST") {
        const body = await req.json();
        const tag = String(body.tag || "").trim().toLowerCase();
        if (!tag) return json({ error: "no tag" }, 400);
        if (body.op === "del") {
          await db.prepare("DELETE FROM vocab WHERE tag = ?1 AND user = ?2").bind(tag, me.email).run();
          return json({ removed: tag });
        }
        await db.prepare("INSERT INTO vocab (user, tag) VALUES (?1, ?2) ON CONFLICT(user, tag) DO NOTHING").bind(me.email, tag).run();
        return json({ added: tag });
      }

      // ---------- youtube oembed: the official title for a link ----------
      if (url.pathname === "/api/oembed" && req.method === "GET") {
        const target = (url.searchParams.get("url") || "").trim();
        const m = target.match(/[?&]v=([\w-]{11})/) || target.match(/youtu\.be\/([\w-]{11})/)
          || target.match(/shorts\/([\w-]{11})/);
        const vid = m ? m[1] : (/^[\w-]{11}$/.test(target) ? target : "");
        if (!vid) return json({ error: "no video id" }, 400);
        const r = await fetch(
          "https://www.youtube.com/oembed?url=" + "https://www.youtube.com/watch?v=" + vid + "&format=json",
        );
        if (!r.ok) return json({ error: "oembed " + r.status }, 502);
        const d = await r.json();
        return json({ title: d.title || "", author: d.author_name || "" });
      }

      return json({ error: "not found" }, 404);
    } catch (e) {
      return json({ error: String(e) }, 500);
    }
  },
};