#!/usr/bin/env python3
"""Persistent ultra-fast local STT worker for ReadX Freefall.

Supports:
1. Primary (Recommended for Chinese/English): FunAudioLLM SenseVoiceSmall INT8 via `sherpa-onnx`
   - Non-autoregressive CTC/encoder-only: ~40-90 ms on CPU, SOTA Chinese + mixed EN accuracy.
2. Fallback: Freefall `whisper:small` quantized ONNX via `onnx-asr` + `onnxruntime`.

Protocol: newline-delimited JSON over stdin/stdout (UTF-8).
"""

from __future__ import annotations

import argparse
import base64
import inspect
import json
import os
import re
import sys
import time
from pathlib import Path

os.environ.setdefault("ORT_LOG_SEVERITY_LEVEL", "3")

import numpy as np

DEFAULT_SAMPLE_RATE = 16_000
MAX_THREADS = 4
SENSEVOICE_TAG_RE = re.compile(r"<\|[^|]+\|>")


def _emit(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _normalize_lang(lang: str | None) -> str | None:
    if not lang:
        return None
    low = lang.strip().lower()
    if not low or low in {"auto", "detect"}:
        return None
    if low.startswith("zh"):
        return "zh"
    if low.startswith("en"):
        return "en"
    if "-" in low:
        return low.split("-", 1)[0]
    return low


def _is_sensevoice_dir(model_dir: Path) -> bool:
    return (
        model_dir.is_dir()
        and (model_dir / "model.int8.onnx").is_file()
        and (model_dir / "tokens.txt").is_file()
    )


def _is_whisper_dir(model_dir: Path) -> bool:
    return (
        model_dir.is_dir()
        and (model_dir / "encoder_model_quantized.onnx").is_file()
        and (model_dir / "decoder_model_merged_quantized.onnx").is_file()
    )


class SenseVoiceEngine:
    model_name = "sense-voice-small"

    def __init__(self, model_dir: Path) -> None:
        import sherpa_onnx

        threads = min(MAX_THREADS, os.cpu_count() or 1)
        self._recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=str(model_dir / "model.int8.onnx"),
            tokens=str(model_dir / "tokens.txt"),
            num_threads=threads,
            use_itn=True,
            language="auto",
            provider="cpu",
            debug=False,
        )

    def recognize(self, wave: np.ndarray, sample_rate: int, lang: str | None) -> str:
        stream = self._recognizer.create_stream()
        stream.accept_waveform(sample_rate, wave)
        self._recognizer.decode_stream(stream)
        raw = str(getattr(stream.result, "text", "") or "")
        cleaned = SENSEVOICE_TAG_RE.sub("", raw).strip()
        return cleaned


class WhisperEngine:
    model_name = "whisper:small"

    def __init__(self, model_dir: Path) -> None:
        import onnx_asr
        import onnxruntime as ort

        ort.set_default_logger_severity(3)
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = min(MAX_THREADS, os.cpu_count() or 1)
        opts.inter_op_num_threads = 1
        opts.log_severity_level = 3
        self._asr = onnx_asr.load_model(
            "whisper",
            str(model_dir),
            quantization="quantized",
            sess_options=opts,
            providers=["CPUExecutionProvider"],
        )
        sig = inspect.signature(self._asr.recognize)
        self._supports_lang = "language" in sig.parameters or any(
            p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
        )

    def recognize(self, wave: np.ndarray, sample_rate: int, lang: str | None) -> str:
        kwargs: dict = {"sample_rate": sample_rate}
        norm_lang = _normalize_lang(lang)
        if self._supports_lang and norm_lang:
            kwargs["language"] = norm_lang
        result = self._asr.recognize(wave, **kwargs)
        if isinstance(result, str):
            return result.strip()
        if isinstance(result, (list, tuple)):
            return " ".join(str(x).strip() for x in result if x).strip()
        return str(result).strip()


def _decode_pcm_b64(pcm_b64: str, sample_rate: int) -> np.ndarray | None:
    raw = base64.b64decode(pcm_b64)
    if len(raw) < 320:  # < 10ms at 16kHz int16
        return None
    if len(raw) % 2 == 1:
        raw = raw[:-1]
    wave = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if wave.size < int(sample_rate * 0.08):
        return None
    rms = float(np.sqrt(np.mean(wave * wave)))
    if rms < 0.0025:
        return None
    return wave


def _load_engine(model_dir: Path):
    if _is_sensevoice_dir(model_dir):
        return SenseVoiceEngine(model_dir)
    if _is_whisper_dir(model_dir):
        return WhisperEngine(model_dir)
    # Try sibling defaults if parent dir was passed
    if _is_sensevoice_dir(model_dir / "sense-voice-small"):
        return SenseVoiceEngine(model_dir / "sense-voice-small")
    if _is_whisper_dir(model_dir / "whisper-small-quantized"):
        return WhisperEngine(model_dir / "whisper-small-quantized")
    raise FileNotFoundError(f"No valid SenseVoiceSmall or whisper:small model found in: {model_dir}")


def main() -> int:
    parser = argparse.ArgumentParser(description="ReadX Freefall local ultra-fast STT worker")
    parser.add_argument(
        "--model-dir",
        default=os.environ.get("FREEFALL_STT_MODEL_DIR", os.environ.get("FREEFALL_WHISPER_DIR", "")),
        help="Path to sense-voice-small or whisper-small-quantized directory",
    )
    args = parser.parse_args()
    base_dir = Path(__file__).resolve().parent
    if args.model_dir:
        model_dir = Path(args.model_dir)
    elif _is_sensevoice_dir(base_dir / "sense-voice-small"):
        model_dir = base_dir / "sense-voice-small"
    else:
        model_dir = base_dir / "whisper-small-quantized"

    t0 = time.perf_counter()
    try:
        engine = _load_engine(model_dir)
    except Exception as exc:
        _emit({"ok": False, "event": "error", "model": "unknown", "error": f"{type(exc).__name__}: {exc}"})
        return 1

    load_ms = int((time.perf_counter() - t0) * 1000)
    _emit({
        "ok": True,
        "event": "ready",
        "model": engine.model_name,
        "modelDir": str(model_dir),
        "loadMs": load_ms,
    })

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as exc:
            _emit({"ok": False, "error": f"invalid json: {exc}"})
            continue
        op = str(req.get("op") or "transcribe")
        if op == "ping":
            _emit({"ok": True, "model": engine.model_name})
            continue
        if op == "shutdown":
            _emit({"ok": True, "event": "bye"})
            return 0
        if op == "transcribe":
            pcm_b64 = req.get("pcmBase64") or req.get("pcm_b64") or ""
            sr = int(req.get("sampleRate") or req.get("sample_rate") or DEFAULT_SAMPLE_RATE)
            lang = req.get("language") or req.get("lang")
            ts = time.perf_counter()
            try:
                wave = _decode_pcm_b64(pcm_b64, sr)
                text = "" if wave is None else engine.recognize(wave, sr, lang)
                elapsed_ms = int((time.perf_counter() - ts) * 1000)
                _emit({"ok": True, "text": text, "model": engine.model_name, "elapsedMs": elapsed_ms})
            except Exception as exc:
                elapsed_ms = int((time.perf_counter() - ts) * 1000)
                _emit({
                    "ok": False,
                    "error": f"{type(exc).__name__}: {exc}",
                    "model": engine.model_name,
                    "elapsedMs": elapsed_ms,
                })
            continue
        _emit({"ok": False, "error": f"unknown op: {op}"})

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
