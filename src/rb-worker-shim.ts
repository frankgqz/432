// worker-context shim for @ainsej/rubberband-wasm (Frank 2026-12-28):
// the package declares `class RubberBandNode extends AudioWorkletNode` at
// module scope - the extends clause EVALUATES at import time, and a Worker
// has no AudioWorkletNode, so importing the package there died instantly
// (surfaced as "AudioWorkletNode is not defined" + an empty bake queue).
// a stub base class satisfies the declaration; RubberBandNode itself is
// never instantiated on the bake path (that's the live-worklet path).
// IMPORT THIS FILE FIRST in any worker that pulls the package - module
// evaluation order is import order, so the stub lands before the extends.
const g = self as unknown as Record<string, unknown>;
if (typeof g.AudioWorkletNode === "undefined") g.AudioWorkletNode = class {};
export {};
