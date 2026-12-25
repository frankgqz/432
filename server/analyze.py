"""votes from python (Frank 2026-12-27: "swap main analyser to libraosa sure").

one analyzer, two callers: job.py stamps votes at download time and the
shelf's /analyze door re-runs it on demand. same JSON shape analyze.ts
printed: tuningCents, tuningConfidence, key, bpm, lufs. field names match
the tracks table columns exactly.

  python analyze.py <path/to/audio>  ->  json on stdout
"""
import json
import subprocess
import sys

import numpy as np

KS_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]
KS_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]
KEY_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
SR = 44100


def _decode(path):
    """ffmpeg decodes the master to raw floats (the same pipe job.py used)."""
    raw = subprocess.run(
        ["ffmpeg", "-v", "quiet", "-i", path, "-f", "f32le", "-ac", "2", "-ar", str(SR), "-"],
        capture_output=True, check=True).stdout
    f = np.frombuffer(raw, dtype=np.float32)
    stereo = f.reshape(-1, 2)
    mono = stereo.mean(axis=1)
    return mono, stereo


def analyze_file(path):
    import librosa
    out = {}
    mono, stereo = _decode(path)

    # tuning: the strongest pitch per frame, weighted deviation from the
    # 12-tone grid (cents). confidence = the share of frames that sang
    try:
        pitches, mags = librosa.piptrack(y=mono, sr=SR, fmin=60, fmax=2000)
        n = mags.shape[1]
        idx = mags.argmax(axis=0)
        freqs = pitches[idx, np.arange(n)]
        strengths = mags[idx, np.arange(n)]
        sung = strengths > strengths.max() * 0.1
        if sung.any():
            pos = 69.0 + 12.0 * np.log2(freqs[sung] / 440.0)
            cents = (pos - np.round(pos)) * 100.0
            w = strengths[sung]
            out["tuningCents"] = round(float(np.average(cents, weights=w)), 2)
            out["tuningConfidence"] = round(float(sung.mean()), 3)
    except Exception:
        pass

    # key: mean chroma against the Krumhansl-Schmuckler profiles
    try:
        import librosa
        chroma = librosa.feature.chroma_cqt(y=mono, sr=SR).mean(axis=1)
        best, best_score = "", -2.0
        for tonic in range(12):
            for prof, minor in ((KS_MAJOR, False), (KS_MINOR, True)):
                x = np.array([prof[(i - tonic) % 12] for i in range(12)])
                score = float(np.corrcoef(chroma, x)[0, 1])
                if score > best_score:
                    best_score = score
                    best = KEY_NAMES[tonic] + ("m" if minor else "")
        if best_score > 0.3:
            out["key"] = best
    except Exception:
        pass

    # tempo: spectral-flux beat tracking
    try:
        import librosa
        tempo, _ = librosa.beat.beat_track(y=mono, sr=SR)
        out["bpm"] = round(float(np.atleast_1d(tempo)[0]), 2)
    except Exception:
        pass

    # loudness: ITU-R BS.1770 integrated LUFS on the stereo master
    try:
        import pyloudnorm as pyln
        meter = pyln.Meter(SR)
        out["lufs"] = round(float(meter.integrated_loudness(stereo)), 2)
    except Exception:
        pass

    return out


if __name__ == "__main__":
    print(json.dumps(analyze_file(sys.argv[1])))