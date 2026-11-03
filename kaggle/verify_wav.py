"""Verify a generated .wav is REAL audio: duration, sample rate, size, RMS, peak, silence check."""
import os
import sys
import wave

path = sys.argv[1]
size = os.path.getsize(path)
with wave.open(path, "rb") as w:
    n_ch = w.getnchannels()
    sw = w.getsampwidth()
    sr = w.getframerate()
    n_frames = w.getnframes()
    raw = w.readframes(n_frames)

dur = n_frames / float(sr)
# 16-bit PCM energy
import array
a = array.array("h")
a.frombytes(raw[: len(raw) // 2 * 2])
peak = max(abs(x) for x in a) if a else 0
mean_abs = sum(abs(x) for x in a) / float(len(a)) if a else 0.0
rms = (sum(float(x) * x for x in a) / float(len(a))) ** 0.5 if a else 0.0
rms_dbfs = 20 * (rms / 32768.0) ** 0.585 if rms > 0 else float("-inf")
clipped = sum(1 for x in a if abs(x) >= 32700)

print(f"file        : {path}")
print(f"size        : {size} bytes ({size/1024:.1f} KB)")
print(f"sample rate : {sr} Hz")
print(f"channels    : {n_ch}   sample width: {sw*8}-bit")
print(f"frames      : {n_frames}")
print(f"duration    : {dur:.2f} s")
print(f"peak        : {peak} ({20*__import__('math').log10(peak/32768) if peak else float('-inf'):.1f} dBFS)")
print(f"rms         : {rms:.0f} (~{rms_dbfs:.1f} dBFS)  mean|x| {mean_abs:.0f}")
print(f"clipped     : {clipped} samples")
silent = rms < 30 or dur < 1.0
print("VERDICT     :", "SILENT/TOO SHORT - FAILURE" if silent else "REAL AUDIO - OK")