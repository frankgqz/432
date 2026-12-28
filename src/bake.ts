// the bake store (Frank 2026-12-28): pre-rendered tempo variants of a song,
// so playback at a shifted tempo runs through the element at rate 1.0 - the
// browser never resamples. a bake is disposable CACHE: derived, device-local,
// never uploaded. the source of truth is the mp3 on the shelf.
//
// key = (song name, ratio cell, source bytes) - the bytes guard means a
// redownloaded file can never be played through a stale bake.
//
// cleanup: (1) LRU valve at 5GB - oldest last-used evicted on insert,
// (2) undownload/redownload cascades the song's bakes (removeBakesFor),
// (3) checkbox off = nothing new, leftovers age out, (4) engine version in
// the key - a new bake engine simply never matches old entries.
import { openDb } from "./library";

export const BAKE_VERSION = 1;
export const BAKE_LIMIT = 5 * 1024 * 1024 * 1024; // Frank: "5gb I think"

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

// the 5GB valve: least-recently-used first, until we fit again. runs after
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
interface Job { name: string; source: Blob; ratio: number; key: string; }
let baker: Worker | null = null;
let rendering = false;
const pending: Job[] = [];

export function persistStore(): void {
  try { void navigator.storage?.persist?.().catch(() => {}); } catch { /* no api */ }
}

export function requestBake(name: string, source: Blob, ratio: number): void {
  if (Math.abs(ratio - 1) < 1e-9) return; // neutral: nothing to fix
  const key = `${name}|${ratio.toFixed(2)}|${source.size}|v${BAKE_VERSION}`;
  if (pending.some((j) => j.key === key)) return;
  pending.push({ name, source, ratio, key });
  // skip-storm bound: keep the NEWEST (the song he actually landed on)
  while (pending.length > 3) pending.shift();
  void pump();
}

async function pump(): Promise<void> {
  if (rendering) return;
  const job = pending.shift();
  if (!job) return;
  rendering = true;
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
  } finally { rendering = false; void pump(); }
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
      done((e.data.blob as Blob | null) ?? null);
    };
    const onErr = (e: ErrorEvent) => {
      // a dead worker must not stall the queue forever
      try { (window as unknown as Record<string, unknown>).__bakeErr = String(e.message || "worker error"); } catch { /* worker ctx */ }
      done(null);
    };
    // and neither must a wasm boot that never answers
    const dead = window.setTimeout(() => { done(null); }, 120000);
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
