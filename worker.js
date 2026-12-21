// the 432 library API — D1-backed metadata store behind a bearer token.
// the audio bytes live on `main` (the shelf); this holds only the words
// about the music. token = LIBRARY_TOKEN (wrangler secret); the page asks
// for it once and sends it on every call.
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });

function authorized(req, env) {
  const want = `Bearer ${env.LIBRARY_TOKEN || ""}`;
  if (!env.LIBRARY_TOKEN) return false;
  return (req.headers.get("Authorization") || "") === want;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/library" || url.pathname === "/library/") {
      // the library IS the site now (Frank 2026-12-21): one page at /
      return Response.redirect(new URL("/", url.origin), 301);
    }
    if (url.pathname.startsWith("/audio/")) {
      // the player's door to the shelf: the browser only carries the library
      // token (the same one it already has for /api/library); the shelf's own
      // key never leaves this worker. whole files, decodeAudioData downstream.
      if (!authorized(req, env)) return json({ error: "unauthorized" }, 401);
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
    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(req); // static assets (also safe with run_worker_first)
    }
    if (!authorized(req, env)) return json({ error: "unauthorized" }, 401);

    const db = env.DB;
    try {
      // ---------- the library ----------
      if (url.pathname === "/api/library" && req.method === "GET") {
        const tracks = await db.prepare(
          "SELECT id, name, tags, imported_url, orig_url, orig_title, wanted, requested, status, ord, secs, file FROM tracks ORDER BY ord, added_at, name",
        ).all();
        const vocab = await db.prepare("SELECT tag FROM vocab ORDER BY tag").all();
        const purges = await db.prepare("SELECT name FROM purges").all();
        return json({
          tracks: tracks.results.map((r) => ({
            id: r.id,
            name: r.name,
            tags: JSON.parse(r.tags || "[]"),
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
          })),
          vocab: vocab.results.map((r) => r.tag),
          purges: purges.results.map((r) => r.name),
        });
      }

      // upsert one row or a batch: {tracks:[...]} or {track:{...}}
      if (url.pathname === "/api/library" && req.method === "POST") {
        const body = await req.json();
        const rows = body.tracks || (body.track ? [body.track] : []);
        if (!rows.length) return json({ error: "no rows" }, 400);
        const stmt = db.prepare(
          "INSERT INTO tracks (id, name, tags, orig_url, orig_title, wanted, requested, status, ord, secs, file) " +
            "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11) ON CONFLICT(id) DO UPDATE SET " +
            "name=?2, tags=?3, orig_url=?4, orig_title=?5, wanted=?6, requested=?7, status=?8, ord=?9, secs=?10, file=?11",
        );
        for (const t of rows) {
          await stmt.bind(
            String(t.id || crypto.randomUUID()),
            String(t.name || ""),
            JSON.stringify(t.tags || []),
            String(t.link || t.origUrl || t.url || ""),
            String(t.origTitle || ""),
            t.wanted !== false ? 1 : 0,
            t.requested ? 1 : 0,
            t.status === "shipped" ? "shipped" : "queued",
            Number(t.ord) || 0,
            Number(t.secs) || 0,
            String(t.file || ""),
          ).run();
        }
        return json({ saved: rows.length });
      }

      if (url.pathname === "/api/library/item" && req.method === "DELETE") {
        const id = url.searchParams.get("id");
        const row = await db.prepare("SELECT name FROM tracks WHERE id = ?1").bind(id).first();
        if (row) await db.prepare("INSERT INTO purges (name) VALUES (?1) ON CONFLICT(name) DO NOTHING").bind(row.name).run();
        await db.prepare("DELETE FROM tracks WHERE id = ?1").bind(id).run();
        return json({ deleted: 1, purge: row ? row.name : "" });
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
          await db.prepare("DELETE FROM vocab WHERE tag = ?1").bind(tag).run();
          return json({ removed: tag });
        }
        await db.prepare("INSERT INTO vocab (tag) VALUES (?1) ON CONFLICT(tag) DO NOTHING").bind(tag).run();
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