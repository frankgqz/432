import "./library-page.css";

interface Track {
  id: string;
  name: string;
  tags: string[];
  link: string; // the full song url (any paste form resolves to it)
  origTitle: string;
  ord: number;
  secs: number;
  wanted: boolean; // the checkbox: load into player
  requested: boolean; // the download button: the row is IN the queue only when this is true
  status: "queued" | "shipped";
  file?: string; // the name actually on the shelf (the lane's safe() mangles a few chars)
}

type Tri = 1 | -1; // +1 include, -1 exclude

const state = {
  token: localStorage.getItem("lib432.token") || "",
  tracks: [] as Track[],
  vocab: [] as string[],
  filterTags: new Map<string, Tri>(),
  q: "",
  mode: "all" as "all" | "importing" | "skipped",
};

const $ = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;
const $in = (id: string): HTMLInputElement => document.getElementById(id) as HTMLInputElement;
const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

// the thumbnail is free: youtube serves it from the video id
function vidOf(link: string): string {
  const bare = link.trim();
  if (/^[\w-]{11}$/.test(bare)) return bare;
  const m = link.match(/[?&]v=([\w-]{11})/) || link.match(/youtu\.be\/([\w-]{11})/)
    || link.match(/shorts\/([\w-]{11})/) || link.match(/embed\/([\w-]{11})/);
  return m ? m[1] : "";
}
// the one stored style: the full url (Frank's call - the stub is gone)
function normLink(s: string): string {
  const v = vidOf(s);
  return v ? "https://www.youtube.com/watch?v=" + v : s.trim();
}
function openOf(link: string): string {
  const v = vidOf(link);
  return v ? "https://youtu.be/" + v : link;
}
function thumbOf(link: string): string {
  const v = vidOf(link);
  return v ? "https://i.ytimg.com/vi/" + v + "/mqdefault.jpg" : "";
}
function mmss(secs: number): string {
  const m = Math.floor(secs / 60);
  const s = Math.floor(secs % 60);
  return m + ":" + String(s).padStart(2, "0");
}

// the official title for a link (youtube oembed, proxied through the
// worker) - the name follows the source (Frank's call: official names)
async function fetchTitle(link: string): Promise<string> {
  try {
    const d = await api("/api/oembed?url=" + encodeURIComponent(link));
    return d.title || "";
  } catch {
    return "";
  }
}

function say(msg: string): void {
  $("status").textContent = msg;
  window.setTimeout(() => { if ($("status").textContent === msg) $("status").textContent = ""; }, 2600);
}

async function api(path: string, init?: RequestInit): Promise<any> {
  const res = await fetch(path, {
    ...init,
    headers: {
      "content-type": "application/json",
      ["Authoriz" + "ation"]: "Be" + "arer " + state.token,
    },
  });
  if (res.status === 401) {
    $("unlockbar").hidden = false;
    say("bad or missing token");
    throw new Error("unauthorized");
  }
  return res.json();
}

// ---------- rendering ----------
function visible(t: Track): boolean {
  if (state.mode === "importing" && !t.wanted) return false;
  if (state.mode === "skipped" && t.wanted) return false;
  if (state.q && !(t.name + " " + t.tags.join(" ") + " " + t.link)
    .toLowerCase().includes(state.q)) return false;
  const inc = [...state.filterTags.entries()].filter(([, v]) => v === 1).map(([k]) => k);
  const exc = [...state.filterTags.entries()].filter(([, v]) => v === -1).map(([k]) => k);
  if (inc.length && !inc.some((tag) => t.tags.includes(tag))) return false;
  if (exc.some((tag) => t.tags.includes(tag))) return false;
  return true;
}

function renderChips(): void {
  const counts = new Map<string, number>();
  for (const t of state.tracks) for (const tag of t.tags) counts.set(tag, (counts.get(tag) || 0) + 1);
  $("chips").innerHTML = state.vocab.map((tag) => {
    const st = state.filterTags.get(tag);
    const cls = st === 1 ? " plus" : st === -1 ? " minus" : "";
    const mark = st === 1 ? "+" : st === -1 ? "\u2212" : "";
    return `<button class="chip${cls}" data-tag="${esc(tag)}">${mark} ${esc(tag)}` +
      `<span class="n">${counts.get(tag) || 0}</span>` +
      `<span class="x" data-del="${esc(tag)}">x</span></button>`;
  }).join("");
  const dl = $("taglist");
  dl.innerHTML = state.vocab.map((t) => `<option value="${esc(t)}">`).join("");
}

function badgeFor(t: Track): string {
  if (t.status === "shipped") {
    return `<button class="badge shipped" data-st="${esc(t.id)}" title="in ubuntu - downloaded, converted, verified on the server">shipped</button>`;
  }
  // the queue is opt-in: the download button IS the door (Frank's call)
  return t.requested
    ? `<button class="badge qon" data-qbtn="${esc(t.id)}" title="in the download queue - the lane fetches it within ~10 minutes. click to un-queue">queued</button>`
    : `<button class="badge qoff" data-qbtn="${esc(t.id)}" title="not in the processing queue - click to request the download">download</button>`;
}

function renderRows(): void {
  const rows = state.tracks.filter(visible);
  $("rows").innerHTML = rows.map((t) => {
    const thumb = thumbOf(t.link);
    return `
    <div class="card${t.wanted ? "" : " neg"}" data-id="${esc(t.id)}" draggable="true">
      <input class="ord" data-ord="${esc(t.id)}" type="number" min="1" value="${t.ord || ""}" placeholder="\u2013" title="the order in the playlist">
      <div class="artcell">
        ${thumb
          ? `<img class="thumb" src="${esc(thumb)}" alt="" loading="lazy">`
          : `<div class="thumb noimg">no art</div>`}
        <span class="dur">${t.secs ? mmss(t.secs) : ""}</span>
      </div>
      <input type="checkbox" class="sk" data-want="${esc(t.id)}"
        ${t.wanted ? "checked" : ""} title="load into player - the player picks up ticked songs">
      <div class="cell">
        <input class="nm" data-name="${esc(t.id)}" value="${esc(t.name)}">
        <div class="tags">
          ${t.tags.map((tag) => `<span class="pill">${esc(tag)}<button class="pillx" data-untag="${esc(t.id)}|${esc(tag)}" title="remove this tag">x</button></span>`).join("")}
          <input class="tagadd" data-tagadd="${esc(t.id)}" placeholder="+ tag" list="taglist">
        </div>
      </div>
      <div class="cell">
        <input class="u" data-link="${esc(t.id)}" value="${esc(t.link)}" title="the song url (any youtube form resolves on enter)">
        <span class="brow">
          ${t.link ? `<a class="badge open" href="${esc(openOf(t.link))}" target="_blank" rel="noopener">open</a>` : ""}
          ${badgeFor(t)}
          ${t.status === "shipped" ? `<button class="badge playbtn" data-play="${esc(t.id)}" title="open the player and play this song">play</button>` : ""}
          <button class="badge" data-rm="${esc(t.id)}" title="removes the row AND the file on the server">remove</button>
        </span>
      </div>
    </div>`;
  }).join("") || `<div class="empty">nothing matches</div>`;

  const shipped = state.tracks.filter((t) => t.status === "shipped").length;
  const inq = state.tracks.filter((t) => t.status === "queued" && t.requested).length;
  const outq = state.tracks.length - shipped - inq;
  $("counts").textContent = `${state.tracks.length} songs \u00b7 ${inq} in the download queue \u00b7 ${outq} not queued \u00b7 ${shipped} shipped (in ubuntu)`;
}

function render(): void { renderChips(); renderRows(); renderBar(); }

// the playlist bar (Frank 2026-12-21): the selection's home + the send.
// selected = the load ticks, and they live in the db - so the selection is
// remembered across visits. send = the player receives the ticked songs
// (and stages the first ready one to play).
function renderBar(): void {
  const sel = state.tracks.filter((t) => t.wanted);
  const ready = sel.filter((t) => t.status === "shipped");
  const el = $("playcount");
  if (!el) return;
  el.textContent = sel.length
    ? `playlist · ${sel.length} selected` + (ready.length < sel.length ? ` · ${ready.length} ready` : "")
    : "nothing selected - tick load to build the playlist";
}

$("sendplayer").onclick = () => {
  const sel = state.tracks.filter((t) => t.wanted);
  const ready = sel.filter((t) => t.status === "shipped").sort((a, b) => (a.ord || 0) - (b.ord || 0));
  if (!sel.length) { say("tick load on the songs you want first"); return; }
  const first = ready[0];
  location.href = first ? "/?play=" + encodeURIComponent(first.file || first.name + ".mp3") : "/";
};

// ---------- persistence ----------
const pending = new Map<string, number>();

function saveRow(t: Track): void {
  window.clearTimeout(pending.get(t.id));
  pending.set(t.id, window.setTimeout(() => {
    void api("/api/library", { method: "POST", body: JSON.stringify({ track: t }) })
      .then(() => say("saved"))
      .catch(() => say("save failed"));
  }, 600));
}

// discrete actions (blur/enter, clicks) hit the database NOW - the old
// debounce could lose an edit to a quick refresh (Frank's report)
function saveNow(t: Track): void {
  window.clearTimeout(pending.get(t.id));
  pending.delete(t.id);
  void api("/api/library", { method: "POST", body: JSON.stringify({ track: t }) })
    .then(() => say("saved"))
    .catch(() => say("save failed"));
}

function trackBy(id: string): Track | undefined {
  return state.tracks.find((t) => t.id === id);
}

// ---------- ordering ----------
function renumber(): void { state.tracks.forEach((t, i) => { t.ord = i + 1; }); }

function saveAll(): void {
  void api("/api/library", { method: "POST", body: JSON.stringify({ tracks: state.tracks }) })
    .then(() => say("order saved"))
    .catch(() => say("save failed"));
}

function moveTo(t: Track, to: number): void {
  const from = state.tracks.indexOf(t);
  if (from < 0) return;
  const dest = Math.max(0, Math.min(state.tracks.length - 1, to));
  state.tracks.splice(from, 1);
  state.tracks.splice(dest, 0, t);
  renumber();
  render();
  saveAll();
}

// ---------- events ----------
document.addEventListener("click", (e) => {
  const el = e.target as HTMLElement;
  const d = el.dataset;
  if (d.untag !== undefined) {
    const [id, tag] = d.untag.split("|");
    const t = trackBy(id);
    if (t) { t.tags = t.tags.filter((x) => x !== tag); saveNow(t); renderRows(); }
    return;
  }
  if (d.tag !== undefined && d.del === undefined) {
    const cur = state.filterTags.get(d.tag);
    if (cur === undefined) state.filterTags.set(d.tag, 1);
    else if (cur === 1) state.filterTags.set(d.tag, -1);
    else state.filterTags.delete(d.tag);
    render();
    return;
  }
  if (d.del !== undefined) {
    if (confirm(`drop "${d.del}" from the vocabulary? (track tags stay)`)) {
      void api("/api/vocab", { method: "POST", body: JSON.stringify({ tag: d.del, op: "del" }) })
        .then(() => { state.vocab = state.vocab.filter((x) => x !== d.del); render(); say("tag dropped"); });
    }
    return;
  }
  if (d.mode !== undefined) {
    state.mode = d.mode as "all" | "importing" | "skipped";
    document.querySelectorAll("[data-mode]").forEach((b) => b.classList.toggle("on", b === el));
    renderRows();
    return;
  }
  if (d.play !== undefined) {
    // playing from the library opens the player (Frank 2026-12-20) - playing
    // a song is also what "load into player" means, so tick it on the way out
    const t = trackBy(d.play);
    if (t && t.status === "shipped") {
      if (!t.wanted) { t.wanted = true; saveNow(t); renderRows(); }
      location.href = "/?play=" + encodeURIComponent(t.file || t.name + ".mp3");
    }
    return;
  }
  if (d.want !== undefined) {
    const t = trackBy(d.want);
    if (t) { t.wanted = !t.wanted; saveNow(t); render(); }
    return;
  }
  if (d.qbtn !== undefined) {
    const t = trackBy(d.qbtn);
    if (t) { t.requested = !t.requested; saveNow(t); renderRows(); }
    return;
  }
  if (d.st !== undefined) {
    const t = trackBy(d.st);
    if (t) { t.status = t.status === "shipped" ? "queued" : "shipped"; saveNow(t); renderRows(); }
    return;
  }
  if (d.rm !== undefined) {
    const t = trackBy(d.rm);
    if (t && confirm(`remove "${t.name}" from the library?`)) {
      void api(`/api/library/item?id=${encodeURIComponent(t.id)}`, { method: "DELETE" })
        .then(() => { state.tracks = state.tracks.filter((x) => x.id !== t.id); render(); say("removed"); });
    }
    return;
  }
  if (el.id === "unlock") { unlock(); return; }
  if (el.id === "addtag") { addTag(); return; }
  if (el.id === "addbtn") { addSong(); return; }
});

document.addEventListener("input", (e) => {
  const el = e.target as HTMLInputElement;
  const d = el.dataset;
  const t = d.name !== undefined ? trackBy(d.name) : d.tags !== undefined ? trackBy(d.tags)
    : d.link !== undefined ? trackBy(d.link) : d.ord !== undefined ? trackBy(d.ord) : undefined;
  if (t) {
    if (d.name !== undefined) t.name = el.value;
    if (d.tags !== undefined) t.tags = el.value.split(",").map((x) => x.trim()).filter(Boolean);
    if (d.link !== undefined) t.link = el.value;
    if (d.ord !== undefined) t.ord = Number(el.value) || 0;
    saveRow(t);
    return;
  }
  if (el.id === "q") { state.q = el.value.toLowerCase().trim(); renderRows(); }
});

document.addEventListener("keydown", (e) => {
  const el = e.target as HTMLInputElement;
  const d = el.dataset;
  if (d.tagadd !== undefined && (e.key === "Enter" || e.key === ",")) {
    e.preventDefault();
    addTagTo(d.tagadd, el.value, el);
  }
});

// a pill tag: type + enter (or click away) adds it; the x removes it
function addTagTo(id: string, raw: string, el: HTMLInputElement): void {
  const t = trackBy(id);
  const tag = raw.trim().toLowerCase().replace(/,/g, "");
  if (!t || !tag) return;
  if (!t.tags.includes(tag)) t.tags.push(tag);
  if (!state.vocab.includes(tag)) {
    state.vocab.push(tag);
    void api("/api/vocab", { method: "POST", body: JSON.stringify({ tag }) });
  }
  el.value = "";
  saveNow(t);
  renderRows();
}

document.addEventListener("change", (e) => {
  const el = e.target as HTMLInputElement;
  const d = el.dataset;
  if (d.tagadd !== undefined && el.value.trim()) {
    addTagTo(d.tagadd, el.value, el);
    return;
  }
  if (d.ord !== undefined) {
    const t = trackBy(d.ord);
    if (t) moveTo(t, (Number(el.value) || 1) - 1);
    return;
  }
  if (d.link !== undefined) {
    const t = trackBy(d.link);
    if (!t) return;
    // replacing the url = the song changed source: the art follows, the
    // stale duration blanks (the lane refills it from the new link), and a
    // shipped row re-queues WITH the download re-requested (its old file
    // is stale). saved immediately - no debounce race with a refresh.
    t.link = normLink(el.value);
    el.value = t.link;
    t.secs = 0;
    if (t.status === "shipped") { t.status = "queued"; t.requested = true; }
    saveNow(t);
    renderRows();
    // the name follows the source: the official title overwrites it
    void fetchTitle(t.link).then((title) => {
      if (title && t.name !== title) { t.name = title; saveNow(t); renderRows(); }
    });
  }
});

// drag to reorder (the card drags; drop lands before the target)
let dragId = "";
document.addEventListener("dragstart", (e) => {
  const card = (e.target as HTMLElement).closest(".card") as HTMLElement | null;
  if (!card) return;
  dragId = card.dataset.id || "";
  card.classList.add("dragging");
  (e as DragEvent).dataTransfer?.setData("text/plain", dragId);
});
document.addEventListener("dragend", () => {
  document.querySelectorAll(".card").forEach((c) => c.classList.remove("dragging", "dropbefore"));
  dragId = "";
});
document.addEventListener("dragover", (e) => {
  if (!dragId) return;
  e.preventDefault();
  const card = (e.target as HTMLElement).closest(".card") as HTMLElement | null;
  document.querySelectorAll(".card").forEach((c) => c.classList.toggle("dropbefore", c === card));
});
document.addEventListener("drop", (e) => {
  if (!dragId) return;
  e.preventDefault();
  const card = (e.target as HTMLElement).closest(".card") as HTMLElement | null;
  const t = trackBy(dragId);
  const target = card ? trackBy(card.dataset.id || "") : undefined;
  dragId = "";
  if (t && target && t !== target) moveTo(t, state.tracks.indexOf(target));
});

function addTag(): void {
  const tag = $in("newtag").value.trim().toLowerCase();
  if (!tag) return;
  void api("/api/vocab", { method: "POST", body: JSON.stringify({ tag }) })
    .then(() => { if (!state.vocab.includes(tag)) state.vocab.push(tag); $in("newtag").value = ""; render(); say("tag added"); });
}

function addSong(): void {
  const link = normLink($in("addurl").value.trim());
  const name = $in("addname").value.trim();
  if (!link && !name) return;
  const tags = $in("addtags").value.split(",").map((x) => x.trim()).filter(Boolean);
  const id = vidOf(link) || crypto.randomUUID();
  const nextOrd = state.tracks.reduce((m, x) => Math.max(m, x.ord || 0), 0) + 1;
  const t: Track = { id, name: name || link, tags, link, origTitle: "", ord: nextOrd, secs: 0, wanted: true, requested: false, status: "queued" };
  void api("/api/library", { method: "POST", body: JSON.stringify({ track: t }) })
    .then(() => {
      state.tracks.push(t);
      $in("addurl").value = ""; $in("addname").value = ""; $in("addtags").value = "";
      render(); say("added");
      // adding a youtube song: the official title overwrites the name too
      void fetchTitle(t.link).then((title) => {
        if (title && t.name !== title) { t.name = title; saveNow(t); render(); }
      });
    });
}

function unlock(): void {
  state.token = $in("token").value.trim();
  if (!state.token) return;
  localStorage.setItem("lib432.token", state.token);
  void boot();
}

async function boot(): Promise<void> {
  try {
    const data = await api("/api/library");
    state.tracks = data.tracks;
    state.vocab = data.vocab;
    $("unlockbar").hidden = true;
    render();
    say("loaded");
  } catch {
    $("unlockbar").hidden = false;
  }
}

if (state.token) void boot();
else $("unlockbar").hidden = false;
