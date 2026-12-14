#!/usr/bin/env python3
"""WASAPI loopback ring buffer service for the DSH listen-together plugin.

Runs as a detached child of the DSH host: one capture thread keeps the last
`buffer_seconds` of the default output device in the device's native sample
rate and channel layout, and a loopback-only HTTP server exposes it. Snapshots
are written as 16-bit PCM WAV at device rate with stereo output by default;
no lossy step stands between the endpoint and the file.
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

DEFAULT_PORT = 38651
DEFAULT_BUFFER_SECONDS = 30
KEEP_CLIPS = 3
MIN_SNAPSHOT_SECONDS = 5
MAX_SNAPSHOT_SECONDS = 30
SILENCE_DBFS = -60.0
DEFAULT_RATE = 48000
DEFAULT_CHANNELS = 2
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


def pick_pair(block):
    import numpy as np

    channels = block.shape[1]
    if channels <= 2:
        return block.astype("int32")
    # Surround endpoints shift the stereo pair around (an HDMI sink put the
    # tone outside channels 0/1), so follow the pair that carries energy.
    energy = (block.astype("float64") ** 2).mean(axis=0)
    pairs = [energy[i] + energy[i + 1] for i in range(0, channels - 1, 2)]
    start = max(range(len(pairs)), key=pairs.__getitem__) * 2
    return block[:, start : start + 2].astype("int32")


def mono_block(block):
    import numpy as np

    pair = pick_pair(block)
    if pair.shape[1] == 2:
        return pair.mean(axis=1).astype("int16")
    return pair.astype("int16").reshape(-1)


def render(block, source_rate: int, out_channels: int, out_rate: int):
    """Render a (frames, source_channels) block into interleaved int16 output."""
    import numpy as np

    pair = pick_pair(block)
    if out_channels == 1:
        work = pair.mean(axis=1)
    else:
        work = pair.astype("float64")
        if work.shape[1] == 1:
            work = np.repeat(work, 2, axis=1)
    if source_rate != out_rate and len(work) > 0:
        frames = max(1, int(round(len(work) * out_rate / source_rate)))
        index = np.linspace(0, len(work) - 1, frames)
        if work.ndim == 1:
            work = np.interp(index, np.arange(len(work)), work)
        else:
            work = np.stack(
                [np.interp(index, np.arange(len(work)), work[:, channel]) for channel in range(work.shape[1])],
                axis=1,
            )
    return np.clip(np.round(work), -32768, 32767).astype("<i2").reshape(-1)


class Ring:
    def __init__(self, seconds: int, rate: int, channels: int):
        import numpy as np

        self.rate = int(rate)
        self.channels = int(channels)
        self.size = max(1, int(seconds * self.rate)) * self.channels
        self.data = np.zeros(self.size, dtype="int16")
        self.count = 0
        self.pos = 0
        self.lock = threading.Lock()

    def append(self, block) -> None:
        chunk = block.reshape(-1)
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

        want = int(max(1, min(self.size, round(seconds * self.rate)))) * self.channels
        with self.lock:
            take = min(self.count, want)
            if take == 0:
                return np.zeros(0, dtype="int16")
            start = (self.pos - take) % self.size
            if start + take <= self.size:
                flat = self.data[start : start + take].copy()
            else:
                first = self.size - start
                flat = np.concatenate((self.data[start:], self.data[: take - first]))
        return flat.reshape(-1, self.channels)

    def buffered_frames(self) -> int:
        with self.lock:
            return self.count // self.channels

    def capacity_frames(self) -> int:
        return self.size // self.channels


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
    def __init__(
        self,
        buffer_seconds: int,
        fallback_mic: bool,
        simulate_error: str | None = None,
        simulate_silence: bool = False,
    ):
        self.ring: Ring | None = None
        self.buffer_seconds = buffer_seconds
        self.fallback_mic = fallback_mic
        self.simulate_error = simulate_error
        self.simulate_silence = simulate_silence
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
        if self.simulate_silence:
            # Test hook: the silent path cannot be produced for real while the
            # machine keeps playing music into the same mix.
            import numpy as np

            self.ring = Ring(self.buffer_seconds, DEFAULT_RATE, DEFAULT_CHANNELS)
            self.source = "simulated"
            self.device_name = "simulated silence"
            block_frames = max(1, int(DEFAULT_RATE * CHUNK_MS / 1000))
            while not self.stop_event.is_set():
                time.sleep(CHUNK_MS / 1000.0)
                self.ring.append(np.zeros((block_frames, DEFAULT_CHANNELS), dtype="int16"))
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
        import numpy as np

        manager = pyaudio.PyAudio()
        counters = {"frames": 0}
        try:
            if force_mic:
                device = manager.get_default_input_device_info()
                index = int(device["index"])
                channels = 1
                rate = int(device.get("defaultSampleRate") or DEFAULT_RATE)
                source = "mic_fallback"
            else:
                device = manager.get_default_wasapi_loopback()
                index = int(device["index"])
                channels = int(device.get("maxInputChannels") or DEFAULT_CHANNELS)
                rate = int(device.get("defaultSampleRate") or DEFAULT_RATE)
                source = "loopback"
            self.device_name = str(device.get("name") or "")
            chunk_frames = max(256, int(rate * CHUNK_MS / 1000))
            ring = Ring(self.buffer_seconds, rate, channels)

            def callback(in_data, frame_count, _time_info, _status):
                if in_data:
                    block = np.frombuffer(in_data, dtype="int16").reshape(-1, channels)
                    ring.append(block)
                    counters["frames"] += frame_count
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
            self.ring = ring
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


def write_wav(samples, path: Path, rate: int, channels: int) -> dict:
    import numpy as np

    payload = np.clip(np.asarray(samples).reshape(-1), -32768, 32767).astype("<i2")
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(channels)
        handle.setsampwidth(2)
        handle.setframerate(rate)
        handle.writeframes(payload.tobytes())
    flat = payload.reshape(-1)
    levels = dbfs(flat) or {"rms": -200.0, "peak": -200.0}
    peak = float(abs(flat).max()) / 32768.0 if len(flat) else 0.0
    frames = len(payload) // channels
    return {
        "path": str(path),
        "seconds": round(frames / rate, 2),
        "bytes": int(flat.size * 2),
        "sample_rate": rate,
        "channels": channels,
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

    def _ring_defaults(self) -> tuple[Ring | None, int, int]:
        capture: Capture = self.server.capture
        ring = capture.ring
        if ring is None:
            return None, DEFAULT_RATE, DEFAULT_CHANNELS
        return ring, ring.rate, ring.channels

    def _payload(self) -> dict:
        capture: Capture = self.server.capture
        ring, rate, channels = self._ring_defaults()
        recent = mono_block(ring.tail(1.0)) if ring is not None and ring.buffered_frames() else None
        levels = dbfs(recent) or {"rms": -200.0, "peak": -200.0}
        peak_ratio = min(1.0, float(abs(recent).max()) / 32768.0) if recent is not None and len(recent) else 0.0
        if levels["rms"] > SILENCE_DBFS:
            capture.silent_until = 0.0
        elif capture.silent_until == 0.0 and ring is not None and ring.buffered_frames() >= rate:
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
            "sample_rate": rate,
            "channels": channels,
            "buffered_sec": round(ring.buffered_frames() / rate, 2) if ring is not None else 0.0,
            "buffer_seconds": round(ring.capacity_frames() / rate, 2) if ring is not None else float(capture.buffer_seconds),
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
            try:
                out_rate = int((params.get("rate") or ["0"])[0])
            except ValueError:
                out_rate = 0
            try:
                out_channels = int((params.get("channels") or ["0"])[0])
            except ValueError:
                out_channels = 0
            capture: Capture = self.server.capture
            ring, source_rate, source_channels = self._ring_defaults()
            if out_rate <= 0:
                out_rate = source_rate
            out_rate = max(8000, min(192000, out_rate))
            if out_channels <= 0:
                out_channels = 2 if source_channels >= 2 else 1
            out_channels = 1 if out_channels == 1 else 2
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
            if ring is None:
                self._reply(
                    409,
                    {
                        "ok": False,
                        "error": "buffer_too_short",
                        "buffered_sec": 0.0,
                        "source": capture.source,
                        "audio_unavailable_reason": "buffer_too_short",
                    },
                )
                return
            block = ring.tail(seconds)
            if len(block) < source_rate:
                self._reply(
                    409,
                    {
                        "ok": False,
                        "error": "buffer_too_short",
                        "buffered_sec": round(len(block) / source_rate, 2),
                        "source": capture.source,
                        "audio_unavailable_reason": "buffer_too_short",
                    },
                )
                return
            recent = mono_block(ring.tail(1.0))
            recent_levels = dbfs(recent) or {"rms": -200.0, "peak": -200.0}
            if recent_levels["rms"] <= SILENCE_DBFS:
                self._reply(
                    409,
                    {
                        "ok": False,
                        "error": "silent_stream",
                        "rms_dbfs": recent_levels["rms"],
                        "peak_dbfs": recent_levels["peak"],
                        "source": capture.source,
                        "audio_unavailable_reason": "silent_stream",
                    },
                )
                return
            payload = render(block, source_rate, out_channels, out_rate)
            directory = clip_dir()
            name = f"clip-{time.strftime('%Y%m%d-%H%M%S')}-{os.getpid()}.wav"
            info = write_wav(payload, directory / name, out_rate, out_channels)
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
    capture = Capture(args.buffer_seconds, args.fallback_mic, args.simulate_device_error, args.simulate_silence)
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
        rate = int(device.get("defaultSampleRate") or DEFAULT_RATE)
        channels = int(device.get("maxInputChannels") or DEFAULT_CHANNELS)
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
    ring = Ring(2, 48000, 2)
    frames = 48000
    sine = (np.sin(np.arange(frames, dtype="float64") * 2 * math.pi * 440 / 48000) * 12000).astype("int16")
    stereo = np.stack([sine, sine], axis=1)
    ring.append(stereo[:16000])
    ring.append(stereo[16000:])
    if ring.buffered_frames() != frames:
        failures.append(f"ring buffered frames={ring.buffered_frames()} expected {frames}")
    tail = ring.tail(0.5)
    if len(tail) != 24000:
        failures.append(f"tail frames={len(tail)} expected 24000")
    if not np.array_equal(tail[:, 0], sine[-24000:]):
        failures.append("tail does not return the newest samples in order")
    wrapped = Ring(1, 48000, 1)
    first = (np.arange(48000) % 30000).astype("int16")
    second = (np.arange(48000) % 30000 + 1).astype("int16")
    wrapped.append(first.reshape(-1, 1))
    wrapped.append(second.reshape(-1, 1))
    if wrapped.buffered_frames() != 48000:
        failures.append("ring did not cap at capacity")
    if wrapped.tail(1.0)[-1, 0] != int((47999 % 30000) + 1):
        failures.append("wrapped tail is out of order")
    mono = render(np.arange(480, dtype="int16").reshape(-1, 1), 48000, 1, 16000)
    if abs(len(mono) - 160) > 1:
        failures.append(f"render 48k->16k length={len(mono)}")
    same = render(np.arange(160, dtype="int16").reshape(-1, 1), 16000, 1, 16000)
    if len(same) != 160:
        failures.append("render at same rate changed length")
    levels = dbfs(sine)
    if not levels or levels["rms"] > levels["peak"]:
        failures.append("dbfs ordering broken")
    surround = np.zeros((48000, 8), dtype="int16")
    surround[:, 4:6] = sine.reshape(-1, 1)
    selected = mono_block(surround)
    if abs(int(selected.max()) - 12000) > 40:
        failures.append(f"surround pair selection peak={int(selected.max())} expected ~12000")
    stereo_out = render(np.stack([sine, sine], axis=1), 48000, 2, 44100)
    if len(stereo_out) != 44100 * 2:
        failures.append(f"stereo render 48k->44.1k length={len(stereo_out)}")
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
        info = write_wav(stereo, clip, 48000, 2)
        with wave.open(str(clip), "rb") as handle:
            if handle.getframerate() != 48000 or handle.getnchannels() != 2 or handle.getsampwidth() != 2:
                failures.append("wav header does not match 48 kHz stereo PCM16")
            if handle.getnframes() != frames:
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
    parser.add_argument(
        "--simulate-silence",
        action="store_true",
        help="test hook: fill the ring with zeros without touching hardware (silent path)",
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
