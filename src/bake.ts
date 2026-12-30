// the bake store (Frank 2026-12-28): pre-rendered tempo variants of a song,
// so playback at a shifted tempo runs through the element at rate 1.0 - the
// browser never resamples. a bake is disposable CACHE: derived, device-local,
// never uploaded. the source of truth is the mp3 on the shelf.
//
// key = (song name, ratio cell, source bytes) - the bytes guard means a
// redownloaded file can never be played through a stale bake.
//
// cleanup: (1) LRU valve at 3GB - oldest last-used evicted on insert,
// (2) undownload/redownload cascades the song's bakes (removeBakesFor),
// (3) checkbox off = nothing new, leftovers age out, (4) engine version in
// the key - a new bake engine simply never matches old entries.
import { openDb } from "./library";

// v2 (Frank 2026-12-29: "old bakes deleted yes"): the 5% grid and its cells
// are gone - the old renders can never match the new 10% keys, so the whole
// store is cleared once and starts over.
export const BAKE_VERSION = 2;
export const BAKE_LIMIT = 3 * 1024 * 1024 * 1024; // Frank 2026-12-29: "3gb"

export interface Bake {
  id: string;          // name|ratio|srcBytes
  name: string;
  ratio: number;
  srcBytes: number;
  version: number;
  blob: Blob;
  bytes: number;
  lastUsed: number;
}

function key(name: string, ratio: number, srcBytes: number): string {
  return `${name}|${ratio.toFixed(2)}|${srcBytes}|v${BAKE_VERSION}`;
}

function store(db: IDBDatabase, mode: IDBTransactionMode): IDBObjectStore {
  return db.transaction("bakes", mode).objectStore("bakes");
}

// one-shot purge of the pre-temporal-render bakes (Frank 2026-12-29:
// "old bakes deleted yes") - keyed on the version marker so every future
// grid change re-clears exactly once per device.
export async function purgeOldBakes(): Promise<void> {
  try {
    if (localStorage.getItem("432.bakesPurged") === String(BAKE_VERSION)) return;
    const db = await openDb();
    await new Promise<void>((res) => {
      const tx = db.transaction("bakes", "readwrite");
      tx.objectStore("bakes").clear();
      tx.oncomplete = () => res();
      tx.onerror = () => res();
    });
    localStorage.setItem("432.bakesPurged", String(BAKE_VERSION));
  } catch { /* private mode - old entries just age out via the LRU */ }
}

// which bpm cells this device holds (Frank 2026-12-30: "which renders below
// original and above original are downloaded") - the bake keys carry the ratio
export async function bakeCells(): Promise<Map<string, Set<number>>> {
  const out = new Map<string, Set<number>>();
  try {
    const db = await openDb();
    await new Promise<void>((res) => {
      const req = store(db, "readonly").openCursor();
      req.onsuccess = () => {
        const c = req.result;
        if (c) {
          const parts = String(c.key).split("|");
          const name = parts[0];
          const ratio = parseFloat(parts[1]);
          if (name && Number.isFinite(ratio)) {
            if (!out.has(name)) out.set(name, new Set<number>());
            (out.get(name) as Set<number>).add(ratio);
          }
          c.continue();
        } else res();
      };
      req.onerror = () => res();
    });
  } catch { /* private mode */ }
  return out;
}

export async function getBake(name: string, ratio: number, srcBytes: number): Promise<Blob | null> {
  const db = await openDb();
  return new Promise((res) => {
    const req = store(db, "readonly").get(key(name, ratio, srcBytes));
    req.onsuccess = () => {
      const row = req.result as Bake | undefined;
      if (!row) { res(null); return; }
      // touch for the LRU (fire and forget - a read must not wait on a write)
      void openDb().then((d) => {
        const tx = d.transaction("bakes", "readwrite");
        tx.objectStore("bakes").put({ ...row, lastUsed: Date.now() });
      }).catch(() => {});
      res(row.blob);
    };
    req.onerror = () => res(null);
  });
}

export async function putBake(name: string, ratio: number, srcBytes: number, blob: Blob): Promise<void> {
  const db = await openDb();
  const row: Bake = {
    id: key(name, ratio, srcBytes), name, ratio, srcBytes,
    version: BAKE_VERSION, blob, bytes: blob.size, lastUsed: Date.now(),
  };
  await new Promise<void>((res, rej) => {
    const req = store(db, "readwrite").put(row);
    req.onsuccess = () => res();
    req.onerror = () => rej(req.error);
  });
  await evict();
}

// the 3GB valve: least-recently-used first, until we fit again. runs after
// each insert (background work - a bake landing must not stall playback).
async function evict(): Promise<void> {
  try {
    const db = await openDb();
    const rows = await new Promise<Bake[]>((res) => {
      const req = store(db, "readonly").getAll();
      req.onsuccess = () => res(req.result as Bake[]);
      req.onerror = () => res([]);
    });
    let total = rows.reduce((s, r) => s + (r.bytes || 0), 0);
    if (total <= BAKE_LIMIT) return;
    rows.sort((a, b) => a.lastUsed - b.lastUsed); // oldest touch first
    for (const r of rows) {
      if (total <= BAKE_LIMIT) break;
      await new Promise<void>((res) => {
        const req = store(db, "readwrite").delete(r.id);
        req.onsuccess = req.onerror = () => res();
      });
      total -= r.bytes || 0;
    }
  } catch { /* storage pressure mid-evict - the next insert tries again */ }
}

// ---------- the bake queue: one render at a time, on its own thread ----------
// the current song bakes while it plays (it finishes mid-song); the armed
// next one bakes when the crossfade stages it. a bake is only ever QUEUED
// for audio the player already holds - baking never downloads anything
// (Frank 2026-12-25: downloads are per-row opt-in).
interface Job { name: string; source: Blob; ratio: number; key: string; urgent: boolean; }
let baker: Worker | null = null;
let rendering = false;
const pending: Job[] = [];

// what the playbar's "pre-rendering: ..." line shows (Frank 2026-12-28:
// "some kind of indicator that it's baking the next song")
// how many bakes this device holds per song - the pill counts shelf + baked
// renders (Frank 2026-12-30: songs he played through "would have gotten
// rendered", so they should read shipped N/4, not bare shipped)
export async function bakeCounts(): Promise<Map<string, number>> {
  try {
    const db = await openDb();
    const rows = await new Promise<Bake[]>((res) => {
      const req = store(db, "readonly").getAll();
      req.onsuccess = () => res(req.result as Bake[]);
      req.onerror = () => res([]);
    });
    const m = new Map<string, number>();
    for (const r of rows) {
      if (r.version !== BAKE_VERSION) continue;
      m.set(r.name, (m.get(r.name) ?? 0) + 1);
    }
    return m;
  } catch { return new Map(); }
}

export interface BakeStatus { rendering: string | null; queued: number; }
const listeners: Array<(s: BakeStatus) => void> = [];
let renderingName: string | null = null;
export function onBake(cb: (s: BakeStatus) => void): void {
  listeners.push(cb);
  // a listener that throws at registration must not break its importer's
  // module boot (mirror emitBake's guard) - the boot call is a status seed
  try { cb({ rendering: renderingName, queued: pending.length }); } catch { /* ignore */ }
}
function emitBake(): void {
  const s: BakeStatus = { rendering: renderingName, queued: pending.length };
  for (const cb of listeners) { try { cb(s); } catch { /* one bad listener must not stall the queue */ } }
}

// a skip makes queued work for the songs he LEFT worthless - drop it
// (Frank 2026-12-28: the skip storm queued 3 stale bakes AHEAD of the one
// he needed, and they ate the whole song)
export function pruneQueue(keep: Set<string>): void {
  for (let i = pending.length - 1; i >= 0; i--) {
    if (!keep.has(pending[i].name)) pending.splice(i, 1);
  }
  emitBake();
}

export function persistStore(): void {
  try { void navigator.storage?.persist?.().catch(() => {}); } catch { /* no api */ }
}

// urgent = the song about to PLAY next: it jumps the queue, because it has
// a deadline (the current song's end). everything else waits its turn.
export function requestBake(name: string, source: Blob, ratio: number, urgent = false): void {
  if (Math.abs(ratio - 1) < 1e-9) return; // neutral: nothing to fix
  const key = `${name}|${ratio.toFixed(2)}|${source.size}|v${BAKE_VERSION}`;
  if (pending.some((j) => j.key === key)) return;
  const job: Job = { name, source, ratio, key, urgent };
  if (urgent) pending.unshift(job); // front of the line
  else pending.push(job);
  // skip-storm bound: shed the oldest NON-urgent first, newest wins
  while (pending.length > 4) {
    const i = pending.findIndex((j) => !j.urgent);
    if (i < 0) break;
    pending.splice(i, 1);
  }
  emitBake();
  void pump();
}

async function pump(): Promise<void> {
  if (rendering) return;
  const job = pending.shift();
  if (!job) return;
  rendering = true;
  renderingName = job.name;
  emitBake();
  try {
    if (await getBake(job.name, job.ratio, job.source.size)) return; // raced
    const ac = new AudioContext({ sampleRate: 48000 });
    let buf: AudioBuffer;
    try { buf = await ac.decodeAudioData(await job.source.arrayBuffer()); }
    finally { void ac.close(); }
    const chans = Array.from({ length: buf.numberOfChannels }, (_, i) => buf.getChannelData(i).slice());
    const blob = await render(chans, buf.sampleRate, job.ratio);
    if (blob) await putBake(job.name, job.ratio, job.source.size, blob);
  } catch (e) {
    // surface it: a silent worker failure looks exactly like "no bake landed"
    try { (window as unknown as Record<string, unknown>).__bakeErr = String((e as Error)?.message || e); } catch { /* worker ctx */ }
  } finally {
    rendering = false;
    renderingName = null;
    emitBake();
    void pump();
  }
}

function render(chans: Float32Array[], sampleRate: number, ratio: number): Promise<Blob | null> {
  if (!baker) {
    baker = new Worker(new URL("./bake.worker.ts", import.meta.url), { type: "module" });
  }
  const w = baker;
  const id = ++bakeSeq;
  return new Promise((resolve) => {
    const done = (blob: Blob | null) => {
      w.removeEventListener("message", onMsg);
      w.removeEventListener("error", onErr);
      clearTimeout(dead);
      resolve(blob);
    };
    const onMsg = (e: MessageEvent) => {
      if (e.data.id !== id) return;
      if (e.data.blob === undefined && e.data.progress !== undefined) {
        // a heartbeat: slow phones render a full song for minutes. the old
        // 120s cap killed them SILENTLY (Frank 2026-12-28: "the next song
        // wasn't baked yet") - now only silence kills.
        window.clearTimeout(dead);
        dead = window.setTimeout(() => done(null), 120000);
        return;
      }
      done((e.data.blob as Blob | null) ?? null);
    };
    const onErr = (e: ErrorEvent) => {
      // a dead worker must not stall the queue forever
      try { (window as unknown as Record<string, unknown>).__bakeErr = String(e.message || "worker error"); } catch { /* worker ctx */ }
      done(null);
    };
    // and neither must a wasm boot that never answers
    let dead = window.setTimeout(() => { done(null); }, 120000);
    w.addEventListener("message", onMsg);
    w.addEventListener("error", onErr);
    w.postMessage({ id, chans, sampleRate, ratio }, chans.map((c) => c.buffer as ArrayBuffer));
  });
}
let bakeSeq = 0;

// undownload/redownload of a song drops its bakes (the bytes they were
// rendered from are gone or changed)
export async function removeBakesFor(name: string): Promise<void> {
  const db = await openDb();
  const rows = await new Promise<Bake[]>((res) => {
    const req = store(db, "readonly").getAll();
    req.onsuccess = () => res(req.result as Bake[]);
    req.onerror = () => res([]);
  });
  await Promise.all(rows.filter((r) => r.name === name).map((r) =>
    new Promise<void>((res) => {
      const req = store(db, "readwrite").delete(r.id);
      req.onsuccess = req.onerror = () => res();
    })));
}
