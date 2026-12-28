// Thin C ABI over SoundTouch C++ for WebAssembly (Frank 2026-12-28, tier-C engine)
// Emits st_* symbols consumed by src/lab.ts.
// NOTE: SoundTouch (C) Olli Parviainen, LGPL-2.1 — this wrapper is the only
// local source; upstream: https://codeberg.org/surina/soundtouch
#include "SoundTouch.h"
#include <emscripten/emscripten.h>
#include <cmath>
#include <cstdlib>

using namespace soundtouch;

extern "C" {

EMSCRIPTEN_KEEPALIVE
SoundTouch* st_create(int channels, int sampleRate) {
  SoundTouch* st = new SoundTouch();
  st->setChannels(channels);
  st->setSampleRate(sampleRate);
  st->setSetting(SETTING_USE_QUICKSEEK, 0);        // quality over speed
  st->setSetting(SETTING_USE_AA_FILTER, 1);        // the filter the JS port skips
  return st;
}

EMSCRIPTEN_KEEPALIVE
void st_set_tempo(SoundTouch* st, double tempo) { st->setTempo(tempo); }

EMSCRIPTEN_KEEPALIVE
void st_set_pitch_semitones(SoundTouch* st, double semis) {
  st->setPitch(pow(2.0, semis / 12.0));
}

EMSCRIPTEN_KEEPALIVE
void st_put(SoundTouch* st, float* data, int frames) {
  st->putSamples(data, frames);
}

EMSCRIPTEN_KEEPALIVE
int st_receive(SoundTouch* st, float* out, int maxFrames) {
  return st->receiveSamples(out, maxFrames);
}

EMSCRIPTEN_KEEPALIVE
int st_unprocessed(SoundTouch* st) { return st->numUnprocessedSamples(); }

EMSCRIPTEN_KEEPALIVE
void st_flush(SoundTouch* st) { st->flush(); }

EMSCRIPTEN_KEEPALIVE
void st_destroy(SoundTouch* st) { delete st; }

}