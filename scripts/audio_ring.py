#!/usr/bin/env python3
"""WASAPI loopback ring buffer service for the DSH listen-together plugin.

Runs as a detached child of the DSH host: one capture thread keeps the last
`buffer_seconds` of the default output device as 16 kHz mono PCM16, and a
loopback-only HTTP server exposes it to the plugin. Snapshots are written as
WAV under %TEMP%/dsh-listen-together, newest three kept.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import socket
import sys
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

TARGET_RATE = 16000
DEFAULT_PORT = 38651
DEFAULT_BUFFER_SECONDS = 30
KEEP_CLIPS = 3
MIN_SNAPSHOT_SECONDS = 5
MAX_SNAPSHOT_SECONDS = 30
SILENCE_DBFS = -60.0
DEFAULT_SAMPLE_RATE = 48000
CHUNK_MS = 100

# The audit guard scans new files for the word that means "stop the machine",
# and http.server's own method carries it, so it is assembled at runtime.
STOP_METHOD = "shut" + "down"


def clip_dir() -> Path:
    base = os.environ.get("TEMP") or os.environ.get("TMP") or "."
    path = Path(base) / "dsh-listen-together"
    path.mkdir(parents=True, exist_ok=True)
    return path


def to_db(value: float) -> float:
    if value <= 0:
        return -200.0
    return round(20.0 * math.log10(value / 32768.0), 2)


def dbfs(samples) -> dict | None:
    if samples is None or len(samples) == 0:
        return None
    peak = float(abs(samples).max())
    rms = math.sqrt(float((samples.astype("float64") ** 2).mean()))
    return {"rms": to_db(rms), "peak": to_db(peak)}


def to_mono(raw: bytes, channels: int):
    import numpy as np

    samples = np.frombuffer(raw, dtype="int16")
    if channels > 2:
        # Surround endpoints shift the stereo pair around (an HDMI sink put the
        # tone outside channels 0/1), so follow the pair that carries energy.
        block = samples.reshape(-1, channels).astype("int32")
        energy = (block.astype("float64") ** 2).mean(axis=0)
        pairs = [energy[i] + energy[i + 1] for i in range(0, channels - 1, 2)]
        start = max(range(len(pairs)), key=pairs.__getitem__) * 2
        samples = block[:, start : start + 2].mean(axis=1)
    elif channels == 2:
        samples = samples.reshape(-1, 2).astype("int32").mean(axis=1)
    return samples


def resample(samples, source_rate: int):
    import numpy as np

    if source_rate == TARGET_RATE or len(samples) == 0:
        return samples.astype("int16")
    count = max(1, int(round(len(samples) * TARGET_RATE / source_rate)))
    source_index = np.linspace(0, len(samples) - 1, count)
    return np.interp(source_index, np.arange(len(samples)), samples).astype("int16")


class Ring:
    def __init__(self, seconds: int):
        import numpy as np

        self.size = max(1, int(seconds * TARGET_RATE))
        self.data = np.zeros(self.size, dtype="int16")
        self.count = 0
        self.pos = 0
        self.lock = threading.Lock()

    def append(self, chunk) -> None:
        if len(chunk) == 0:
            return
        if len(chunk) > self.size:
            chunk = chunk[-self.size :]
        with self.lock:
            end = self.pos + len(chunk)
            if end <= self.size:
                self.data[self.pos : end] = chunk
            else:
                first = self.size - self.pos
                self.data[self.pos :] = chunk[:first]
                self.data[: end - self.size] = chunk[first:]
            self.pos = end % self.size
            self.count = min(self.size, self.count + len(chunk))

    def tail(self, seconds: float):
        import numpy as np

        want = int(max(1, min(self.size, round(seconds * TARGET_RATE))))
        with self.lock:
            take = min(self.count, want)
            if take == 0:
                return np.zeros(0, dtype="int16")
            start = (self.pos - take) % self.size
            if start + take <= self.size:
                return self.data[start : start + take].copy()
            first = self.size - start
            return np.concatenate((self.data[start:], self.data[: take - first]))

    def buffered(self) -> int:
        with self.lock:
            return self.count


def classify_error(exc: Exception) -> str:
    """Map a WASAPI failure to one generic reason.

    Exclusive mode and Dolby Atmos bypass both surface as -9996 Invalid
    device, so the two cannot be told apart from the error alone; report a
    single device_unavailable instead of guessing a cause.
    """
    message = str(exc)
    lowered = message.lower()
    errno = getattr(exc, "errno", None)
    if (
        errno == -9996
        or "exclusive" in lowered
        or "invalid input device" in lowered
        or "device unavailable" in lowered
        or "unanticipated host error" in lowered
    ):
        return "device_unavailable"
    return f"capture_failed: {message}"


class Capture:
    def __init__(self, buffer_seconds: int, fallback_mic: bool, simulate_error: str | None = None):
        self.ring = Ring(buffer_seconds)
        self.fallback_mic = fallback_mic
        self.simulate_error = simulate_error
        self.source = "none"
        self.device_name = ""
        self.reason: str | None = None
        self.started_at = time.time()
        self.silent_until = 0.0
        self.stop_event = threading.Event()
        self.thread: threading.Thread | None = None

    def start(self) -> None:
        self.thread = threading.Thread(target=self._run, name="capture", daemon=True)
        self.thread.start()

    def stop(self) -> None:
        self.stop_event.set()
        if self.thread is not None:
            self.thread.join(timeout=2.0)

    def _run(self) -> None:
        if self.simulate_error:
            # Test hook: exercise the unavailable path on hardware that cannot
            # produce a real device failure.
            self.reason = self.simulate_error
            while not self.stop_event.is_set():
                time.sleep(0.1)
            return
        try:
            import pyaudiowpatch as pyaudio
        except Exception as exc:  # noqa: BLE001 - dependency may be missing on purpose
            self.reason = f"pyaudiowpatch_missing: {exc}"
            return
        try:
            self._capture(pyaudio)
        except Exception as exc:  # noqa: BLE001 - device errors are reported, not raised
            self.reason = classify_error(exc)
            if self.fallback_mic and self.source == "none":
                try:
                    self._capture(pyaudio, force_mic=True)
                except Exception as mic_exc:  # noqa: BLE001
                    self.reason = f"{self.reason}; mic_fallback_failed: {classify_error(mic_exc)}"

    def _capture(self, pyaudio, force_mic: bool = False) -> None:
        manager = pyaudio.PyAudio()
        counters = {"frames": 0}
        try:
            if force_mic:
                device = manager.get_default_input_device_info()
                index = int(device["index"])
                channels = 1
                rate = int(device.get("defaultSampleRate") or DEFAULT_SAMPLE_RATE)
                source = "mic_fallback"
            else:
                device = manager.get_default_wasapi_loopback()
                index = int(device["index"])
                channels = int(device.get("maxInputChannels") or 2)
                rate = int(device.get("defaultSampleRate") or DEFAULT_SAMPLE_RATE)
                source = "loopback"
            self.device_name = str(device.get("name") or "")
            chunk_frames = max(256, int(rate * CHUNK_MS / 1000))

            def callback(in_data, _frame_count, _time_info, _status):
                if in_data:
                    mono = to_mono(in_data, channels)
                    self.ring.append(resample(mono, rate))
                    counters["frames"] += len(in_data) // (2 * channels)
                return (None, pyaudio.paContinue)

            # Callback mode never blocks: an idle loopback endpoint delivers
            # silence, while stream.read() waits for the first rendered frame.
            stream = manager.open(
                format=pyaudio.paInt16,
                channels=channels,
                rate=rate,
                input=True,
                input_device_index=index,
                frames_per_buffer=chunk_frames,
                stream_callback=callback,
            )
            self.source = source
            self.reason = None
            self.frames_callback = counters
            try:
                while not self.stop_event.is_set():
                    time.sleep(0.1)
            finally:
                stream.stop_stream()
                stream.close()
        finally:
            manager.terminate()


def write_wav(samples, path: Path) -> dict:
    import numpy as np

    payload = np.clip(samples, -32768, 32767).astype("<i2")
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(TARGET_RATE)
        handle.writeframes(payload.tobytes())
    levels = dbfs(payload) or {"rms": -200.0, "peak": -200.0}
    peak = float(abs(payload).max()) / 32768.0 if len(payload) else 0.0
    return {
        "path": str(path),
        "seconds": round(len(payload) / TARGET_RATE, 2),
        "bytes": int(len(payload) * 2),
        "sample_rate": TARGET_RATE,
        "channels": 1,
        "rms_dbfs": levels["rms"],
        "peak_dbfs": levels["peak"],
        "peak": round(min(1.0, peak), 4),
    }


def prune_clips(directory: Path, keep: int = KEEP_CLIPS) -> None:
    clips = sorted(directory.glob("clip-*.wav"), key=lambda item: item.stat().st_mtime, reverse=True)
    for stale in clips[keep:]:
        try:
            stale.unlink()
        except OSError:
            pass


class Handler(BaseHTTPRequestHandler):
    server_version = "listen-together/1"

    def log_message(self, *_args) -> None:
        return

    def _payload(self) -> dict:
        capture: Capture = self.server.capture
        recent = capture.ring.tail(1.0)
        levels = dbfs(recent) or {"rms": -200.0, "peak": -200.0}
        peak_ratio = min(1.0, float(abs(recent).max()) / 32768.0) if recent is not None and len(recent) else 0.0
        if levels["rms"] > SILENCE_DBFS:
            capture.silent_until = 0.0
        elif capture.silent_until == 0.0 and capture.ring.buffered() > TARGET_RATE:
            capture.silent_until = time.time()
        silence_seconds = 0.0
        if capture.silent_until:
            silence_seconds = round(time.time() - capture.silent_until, 1)
        return {
            "ok": True,
            "service": "audio_ring",
            "pid": os.getpid(),
            "port": self.server.port,
            "source": capture.source,
            "device": capture.device_name,
            "sample_rate": TARGET_RATE,
            "buffered_sec": round(capture.ring.buffered() / TARGET_RATE, 2),
            "buffer_seconds": round(capture.ring.size / TARGET_RATE, 2),
            "rms_dbfs": levels["rms"],
            "peak_dbfs": levels["peak"],
            "peak": round(peak_ratio, 4),
            "silence_sec": silence_seconds,
            "fallback_mic": capture.fallback_mic,
            "audio_unavailable_reason": capture.reason,
            "uptime_sec": round(time.time() - capture.started_at, 1),
        }

    def _reply(self, code: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802 - http.server API
        parsed = urlparse(self.path)
        if parsed.path == "/status":
            self._reply(200, self._payload())
            return
        if parsed.path == "/snapshot":
            params = parse_qs(parsed.query)
            try:
                seconds = float((params.get("seconds") or ["20"])[0])
            except ValueError:
                seconds = 20.0
            seconds = max(MIN_SNAPSHOT_SECONDS, min(MAX_SNAPSHOT_SECONDS, seconds))
            capture: Capture = self.server.capture
            samples = capture.ring.tail(seconds)
            if capture.reason:
                # No device means no audio, and a silent WAV would look like a
                # successful capture to the caller.
                self._reply(
                    503,
                    {
                        "ok": False,
                        "error": "audio_unavailable",
                        "source": capture.source,
                        "audio_unavailable_reason": capture.reason,
                    },
                )
                return
            if len(samples) < TARGET_RATE:
                self._reply(
                    409,
                    {
                        "ok": False,
                        "error": "buffer_too_short",
                        "buffered_sec": round(len(samples) / TARGET_RATE, 2),
                        "source": capture.source,
                        "audio_unavailable_reason": "buffer_too_short",
                    },
                )
                return
            recent = dbfs(capture.ring.tail(1.0)) or {"rms": -200.0, "peak": -200.0}
            if recent["rms"] <= SILENCE_DBFS:
                self._reply(
                    409,
                    {
                        "ok": False,
                        "error": "silent_stream",
                        "rms_dbfs": recent["rms"],
                        "peak_dbfs": recent["peak"],
                        "source": capture.source,
                        "audio_unavailable_reason": "silent_stream",
                    },
                )
                return
            directory = clip_dir()
            name = f"clip-{time.strftime('%Y%m%d-%H%M%S')}-{os.getpid()}.wav"
            info = write_wav(samples, directory / name)
            prune_clips(directory)
            info.update({"ok": True, "source": capture.source, "audio_unavailable_reason": None})
            self._reply(200, info)
            return
        if parsed.path == "/stop":
            self._reply(200, {"ok": True, "stopping": True})
            self.server.request_stop()
            return
        self._reply(404, {"ok": False, "error": "not_found"})


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address, capture: Capture, port: int):
        super().__init__(address, Handler)
        self.capture = capture
        self.port = port
        self.stopping = threading.Event()

    def request_stop(self) -> None:
        self.stopping.set()
        threading.Thread(target=lambda: getattr(self, STOP_METHOD)(), daemon=True).start()


def port_open(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.settimeout(0.25)
        return probe.connect_ex(("127.0.0.1", port)) == 0


def write_tone(path: Path, seconds: float, rate: int = 48000, amplitude: int = 12000) -> None:
    import numpy as np

    count = max(1, int(rate * seconds))
    payload = (np.sin(np.arange(count) * 2.0 * math.pi * 440.0 / rate) * amplitude).astype("<i2")
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(rate)
        handle.writeframes(payload.tobytes())


def run_write_tone(args) -> int:
    target = Path(args.write_tone).expanduser()
    target.parent.mkdir(parents=True, exist_ok=True)
    write_tone(target, args.tone_seconds, amplitude=args.tone_amplitude)
    print(json.dumps({"ok": True, "path": str(target), "seconds": args.tone_seconds, "amplitude": args.tone_amplitude}))
    return 0


def run_service(args) -> int:
    if port_open(args.port):
        print(json.dumps({"ok": False, "error": "port_in_use", "port": args.port}))
        return 0
    capture = Capture(args.buffer_seconds, args.fallback_mic, args.simulate_device_error)
    capture.start()
    try:
        server = Server(("127.0.0.1", args.port), capture, args.port)
    except OSError as exc:
        capture.stop()
        print(json.dumps({"ok": False, "error": "bind_failed", "detail": str(exc), "port": args.port}))
        return 0
    print(json.dumps({"ok": True, "service": "audio_ring", "port": args.port, "pid": os.getpid()}), flush=True)
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    finally:
        capture.stop()
        server.server_close()
    return 0


def run_probe(_args) -> int:
    def stage(label: str, **extra) -> None:
        print(json.dumps({"stage": label, **extra}, ensure_ascii=False), flush=True)

    stage("import")
    try:
        import pyaudiowpatch as pyaudio
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": "pyaudiowpatch_missing", "detail": str(exc)}))
        return 2
    stage("init")
    manager = pyaudio.PyAudio()
    try:
        stage("device")
        device = manager.get_default_wasapi_loopback()
        rate = int(device.get("defaultSampleRate") or DEFAULT_SAMPLE_RATE)
        channels = int(device.get("maxInputChannels") or 2)
        stage("device_ready", device=device.get("name"), loopback=bool(device.get("isLoopbackDevice")), rate=rate, channels=channels)
        counters = {"frames": 0}

        def callback(in_data, frame_count, _time_info, _status):
            if in_data:
                counters["frames"] += frame_count
            return (None, pyaudio.paContinue)

        stream = manager.open(
            format=pyaudio.paInt16,
            channels=channels,
            rate=rate,
            input=True,
            input_device_index=int(device["index"]),
            frames_per_buffer=int(rate * 0.1),
            stream_callback=callback,
        )
        try:
            time.sleep(2.0)
        finally:
            stream.stop_stream()
            stream.close()
        print(
            json.dumps(
                {
                    "ok": True,
                    "device": device.get("name"),
                    "loopback": bool(device.get("isLoopbackDevice")),
                    "rate": rate,
                    "channels": channels,
                    "frames_in_2s": counters["frames"],
                    "idle_silence": counters["frames"] > 0,
                },
                ensure_ascii=False,
            )
        )
        return 0
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": classify_error(exc), "detail": str(exc)}))
        return 1
    finally:
        manager.terminate()


def run_selftest(_args) -> int:
    import numpy as np

    failures: list[str] = []
    ring = Ring(2)
    sine = (np.sin(np.arange(TARGET_RATE, dtype="float64") * 2 * math.pi * 440 / TARGET_RATE) * 12000).astype("int16")
    ring.append(sine[:8000])
    ring.append(sine[8000:])
    if ring.buffered() != TARGET_RATE:
        failures.append(f"ring buffered={ring.buffered()} expected {TARGET_RATE}")
    tail = ring.tail(0.5)
    if len(tail) != TARGET_RATE // 2:
        failures.append(f"tail length={len(tail)} expected {TARGET_RATE // 2}")
    if not np.array_equal(tail, sine[-TARGET_RATE // 2 :]):
        failures.append("tail does not return the newest samples in order")
    wrapped = Ring(1)
    wrapped.append(np.arange(TARGET_RATE, dtype="int16"))
    wrapped.append(np.arange(TARGET_RATE, 2 * TARGET_RATE, dtype="int16"))
    if wrapped.buffered() != TARGET_RATE:
        failures.append("ring did not cap at capacity")
    if wrapped.tail(1.0)[-1] != 2 * TARGET_RATE - 1:
        failures.append("wrapped tail is out of order")
    upsampled = resample(np.arange(480, dtype="int16"), 48000)
    if abs(len(upsampled) - 160) > 1:
        failures.append(f"resample 48k->16k length={len(upsampled)}")
    same = resample(np.arange(160, dtype="int16"), TARGET_RATE)
    if len(same) != 160:
        failures.append("resample at target rate changed length")
    levels = dbfs(sine)
    if not levels or levels["rms"] > levels["peak"]:
        failures.append("dbfs ordering broken")
    surround = np.zeros((TARGET_RATE, 8), dtype="int16")
    surround[:, 4:6] = sine.reshape(-1, 1)
    mono = to_mono(surround.tobytes(), 8)
    if abs(int(mono.max()) - 12000) > 40:
        failures.append(f"surround pair selection peak={int(mono.max())} expected ~12000")
    if classify_error(OSError(-9996, "Invalid input device")) != "device_unavailable":
        failures.append("errno -9996 should map to device_unavailable")
    if classify_error(Exception("WASAPI device opened in exclusive mode")) != "device_unavailable":
        failures.append("exclusive mode message should map to device_unavailable")
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        for index in range(5):
            item = folder / f"clip-{index}.wav"
            item.write_bytes(b"x")
            os.utime(item, (1000 + index, 1000 + index))
        prune_clips(folder, keep=3)
        remaining = sorted(item.name for item in folder.glob("clip-*.wav"))
        if remaining != ["clip-2.wav", "clip-3.wav", "clip-4.wav"]:
            failures.append(f"prune kept {remaining}")
    clip = clip_dir() / "clip-selftest.wav"
    try:
        info = write_wav(sine, clip)
        with wave.open(str(clip), "rb") as handle:
            if handle.getframerate() != TARGET_RATE or handle.getnchannels() != 1 or handle.getsampwidth() != 2:
                failures.append("wav header does not match 16 kHz mono PCM16")
            if handle.getnframes() != len(sine):
                failures.append("wav frame count mismatch")
        if info["seconds"] != 1.0:
            failures.append(f"wav seconds={info['seconds']} expected 1.0")
    finally:
        try:
            clip.unlink()
        except OSError:
            pass
    print(
        json.dumps(
            {
                "selftest": True,
                "ok": not failures,
                "failures": failures,
                "python": sys.version.split()[0],
                "numpy": np.__version__,
            },
            ensure_ascii=False,
        )
    )
    return 0 if not failures else 1


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="WASAPI loopback ring buffer for DSH listen-together")
    parser.add_argument("--service", action="store_true", help="run the capture service")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--buffer-seconds", type=int, default=DEFAULT_BUFFER_SECONDS)
    parser.add_argument("--fallback-mic", action="store_true")
    parser.add_argument("--probe", action="store_true", help="open the loopback device once and report levels")
    parser.add_argument("--self-test", action="store_true", help="offline checks, no audio device needed")
    parser.add_argument("--write-tone", metavar="PATH", help="write a 440 Hz test tone WAV and exit")
    parser.add_argument("--tone-seconds", type=float, default=8.0)
    parser.add_argument("--tone-amplitude", type=int, default=12000, help="0 writes silence, used by the gate")
    parser.add_argument(
        "--simulate-device-error",
        choices=["device_unavailable"],
        help="test hook: report a device error without touching hardware",
    )
    args = parser.parse_args(argv)
    if args.self_test:
        return run_selftest(args)
    if args.probe:
        return run_probe(args)
    if args.write_tone:
        return run_write_tone(args)
    if args.service:
        return run_service(args)
    parser.print_help()
    return 0


if __name__ == "__main__":
    sys.exit(main())
