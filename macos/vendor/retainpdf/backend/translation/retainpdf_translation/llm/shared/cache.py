from __future__ import annotations

from contextlib import contextmanager
import hashlib
import json
import os
import re
import sqlite3
import tempfile
import threading
import time
from pathlib import Path

from retainpdf_base import paths

from retainpdf_translation.core.context import build_item_context
from retainpdf_translation.core.engine_identity import _PROMPT_HASHES
from retainpdf_translation.core.engine_identity import FORMULA_SEGMENT_STRATEGY_VERSION
from retainpdf_translation.core.engine_identity import PLAIN_TEXT_STRATEGY_VERSION
from retainpdf_translation.core.engine_identity import TRANSLATION_POLICY_VERSION
from retainpdf_translation.core.engine_identity import TRANSLATION_PROMPT_FILES
from retainpdf_translation.core.engine_identity import TRANSLATION_PROTOCOL_VERSION
from retainpdf_translation.core.engine_identity import translation_engine_identity
from retainpdf_translation.core.payload.parts.result_entries import with_sanitized_translation
from retainpdf_translation.llm.shared.provider_runtime import extract_single_item_translation_text
from retainpdf_translation.llm.shared.provider_runtime import normalize_base_url
from retainpdf_translation.llm.validation.english_residue import normalize_inline_whitespace
from retainpdf_translation.llm.validation.placeholder_tokens import strip_placeholders
from retainpdf_translation.workflow.checkpoint.identity import canonical_endpoint_identity


UNESCAPED_INLINE_DOLLAR_RE = re.compile(r"(?<!\\)\$")
UNIT_CACHE_KEY_VERSION = "translation-unit-cache-v2"

_CACHE_PROVIDER_LOCK = threading.RLock()
_ACTIVE_CACHE_PROVIDER = ""
_SQLITE_LOCK = threading.RLock()
_SQLITE_CONN: sqlite3.Connection | None = None
_SQLITE_PATH: Path | None = None


@contextmanager
def translation_cache_provider_scope(provider: str):
    """Bind the active logical translation provider for cache key normalization."""
    global _ACTIVE_CACHE_PROVIDER
    normalized = str(provider or "").strip().lower()
    with _CACHE_PROVIDER_LOCK:
        previous = _ACTIVE_CACHE_PROVIDER
        _ACTIVE_CACHE_PROVIDER = normalized
    try:
        yield
    finally:
        with _CACHE_PROVIDER_LOCK:
            _ACTIVE_CACHE_PROVIDER = previous


def _current_cache_provider() -> str:
    with _CACHE_PROVIDER_LOCK:
        return _ACTIVE_CACHE_PROVIDER


def _sqlite_cache_path() -> Path:
    return paths.TRANSLATION_UNIT_CACHE_DIR / "unit-cache.sqlite"


def _get_sqlite_conn() -> sqlite3.Connection | None:
    global _SQLITE_CONN, _SQLITE_PATH
    target = _sqlite_cache_path()
    with _SQLITE_LOCK:
        if _SQLITE_CONN is not None and _SQLITE_PATH == target and target.parent.exists():
            return _SQLITE_CONN
        if _SQLITE_CONN is not None:
            try:
                _SQLITE_CONN.close()
            except Exception:
                pass
            _SQLITE_CONN = None
            _SQLITE_PATH = None
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            conn = sqlite3.connect(str(target), timeout=10.0, check_same_thread=False)
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=NORMAL")
            conn.execute("PRAGMA busy_timeout=5000")
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS unit_cache (
                    cache_key TEXT PRIMARY KEY,
                    decision TEXT NOT NULL,
                    translated_text TEXT NOT NULL,
                    updated_at REAL NOT NULL
                )
                """
            )
            conn.commit()
            _SQLITE_CONN = conn
            _SQLITE_PATH = target
            return conn
        except Exception:
            return None


def _prompt_context_signature(item: dict) -> dict[str, str]:
    context = build_item_context(item)
    include_continuation = str(item.get("translation_context_mode", "needed") or "needed").strip().lower() != "off"
    return {
        "before": context.context_before_for_prompt(),
        "after": context.context_after_for_prompt(),
        # Formula-segment requests use the continuation component independently
        # of the merged window. Keep that distinction in the cache identity.
        "continuation_before": normalize_inline_whitespace(strip_placeholders(str(item.get("continuation_prev_text", "") or ""))) if include_continuation else "",
        "continuation_after": normalize_inline_whitespace(strip_placeholders(str(item.get("continuation_next_text", "") or ""))) if include_continuation else "",
    }


def _unit_source_text(item: dict) -> str:
    return (
        item.get("translation_unit_protected_source_text")
        or item.get("protected_source_text")
        or item.get("source_text")
        or ""
    )


def _strategy_signature(item: dict) -> str:
    source_text = _unit_source_text(item)
    if "[[FORMULA_" in source_text or "<f" in source_text:
        return FORMULA_SEGMENT_STRATEGY_VERSION
    return PLAIN_TEXT_STRATEGY_VERSION


def _has_balanced_inline_math_delimiters(text: str) -> bool:
    return len(UNESCAPED_INLINE_DOLLAR_RE.findall(text or "")) % 2 == 0


UNRESTORED_PROTECTED_TOKEN_RE = re.compile(
    r"(?:<|\\langle\s*|&lt;)\s*[futnvc]\d+-[0-9a-z]{3}\s*(?:/>|\\rangle|&gt;|>)"
)


def has_unrestored_protected_tokens(text: str) -> bool:
    """译文里还留着 `<f1-e32/>` 这类保护 token。"""
    return bool(UNRESTORED_PROTECTED_TOKEN_RE.search(text or ""))


def cache_key_for_item(
    item: dict,
    *,
    model: str,
    base_url: str,
    domain_guidance: str = "",
    mode: str = "fast",
    target_lang: str = "zh-CN",
    target_language_name: str = "简体中文",
) -> str:
    engine_identity = translation_engine_identity(mode=mode)
    stable_base_url = canonical_endpoint_identity(
        base_url=normalize_base_url(base_url),
        translation_provider=_current_cache_provider(),
    )
    payload = {
        # Deliberately invalidate pre-context keys, including context-free ones.
        "cache_key_version": UNIT_CACHE_KEY_VERSION,
        "model": model.strip(),
        "base_url": stable_base_url,
        "domain_guidance": (domain_guidance or "").strip(),
        "mode": mode.strip() or "fast",
        "target_lang": (target_lang or "zh-CN").strip() or "zh-CN",
        "target_language_name": (target_language_name or "简体中文").strip() or "简体中文",
        **engine_identity,
        "strategy_signature": _strategy_signature(item),
        "translation_style_hint": str(item.get("translation_style_hint", "") or "").strip(),
        "translation_structure_kind": str(item.get("translation_structure_kind", "") or "").strip(),
        "source_text": _unit_source_text(item),
        "prompt_context": _prompt_context_signature(item),
    }
    body = json.dumps(payload, ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(body.encode("utf-8")).hexdigest()


def _cache_path(cache_key: str) -> Path:
    return paths.TRANSLATION_UNIT_CACHE_DIR / cache_key[:2] / f"{cache_key}.json"


_PRUNE_DONE = False
_PRUNE_LOCK = threading.Lock()
UNIT_CACHE_TTL_DAYS_ENV = "RETAIN_TRANSLATION_UNIT_CACHE_TTL_DAYS"
DEFAULT_UNIT_CACHE_TTL_DAYS = 90


def _ensure_shard_dir(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)


def _atomic_write_cache_payload(path: Path, payload: dict[str, str]) -> None:
    _ensure_shard_dir(path)
    fd, temp_name = tempfile.mkstemp(
        prefix=f".{path.name}.",
        suffix=".tmp",
        dir=path.parent,
        text=True,
    )
    temp_path = Path(temp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False)
            handle.flush()
        os.replace(temp_path, path)
    except Exception:
        try:
            temp_path.unlink()
        except FileNotFoundError:
            pass
        raise


def _unit_cache_ttl_seconds() -> float:
    raw = str(os.environ.get(UNIT_CACHE_TTL_DAYS_ENV, "") or "").strip()
    try:
        days = float(raw) if raw else float(DEFAULT_UNIT_CACHE_TTL_DAYS)
    except ValueError:
        days = float(DEFAULT_UNIT_CACHE_TTL_DAYS)
    return days * 86400.0


def _prune_expired_cache_entries_once() -> None:
    global _PRUNE_DONE
    with _PRUNE_LOCK:
        if _PRUNE_DONE:
            return
        _PRUNE_DONE = True
    ttl = _unit_cache_ttl_seconds()
    if ttl <= 0:
        return
    cutoff = time.time() - ttl
    conn = _get_sqlite_conn()
    if conn is not None:
        try:
            with _SQLITE_LOCK:
                cur = conn.execute("DELETE FROM unit_cache WHERE updated_at < ?", (cutoff,))
                conn.commit()
                if cur.rowcount and cur.rowcount > 0:
                    print(f"translation unit cache pruned (sqlite): {cur.rowcount} expired entries", flush=True)
        except Exception:
            pass
    root = paths.TRANSLATION_UNIT_CACHE_DIR
    try:
        if not root.exists():
            return
        removed = 0
        for shard in root.iterdir():
            if not shard.is_dir() or len(shard.name) != 2:
                continue
            for entry in shard.iterdir():
                try:
                    if entry.is_file() and entry.stat().st_mtime < cutoff:
                        entry.unlink()
                        removed += 1
                except OSError:
                    continue
        if removed:
            print(f"translation unit cache pruned: {removed} expired entries", flush=True)
    except Exception:
        return


def _sanitize_cached_translation_text(text: str) -> tuple[str, bool]:
    sanitized, metadata = with_sanitized_translation(str(text or "").strip(), {})
    return sanitized, bool(metadata)


def _load_raw_entry(cache_key: str) -> tuple[dict[str, str] | None, bool]:
    """Return (payload, from_legacy_json)."""
    conn = _get_sqlite_conn()
    if conn is not None:
        try:
            with _SQLITE_LOCK:
                row = conn.execute(
                    "SELECT decision, translated_text FROM unit_cache WHERE cache_key = ?",
                    (cache_key,),
                ).fetchone()
            if row is not None:
                return {"decision": str(row[0] or "translate"), "translated_text": str(row[1] or "")}, False
        except Exception:
            pass
    path = _cache_path(cache_key)
    if not path.exists():
        return None, False
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(payload, dict):
            return payload, True
    except Exception:
        return None, False
    return None, False


def _save_sqlite_entries(entries: list[tuple[str, str, str]]) -> bool:
    if not entries:
        return True
    conn = _get_sqlite_conn()
    if conn is None:
        return False
    now = time.time()
    try:
        with _SQLITE_LOCK:
            conn.executemany(
                """
                INSERT OR REPLACE INTO unit_cache(cache_key, decision, translated_text, updated_at)
                VALUES (?, ?, ?, ?)
                """,
                [(k, d, t, now) for k, d, t in entries],
            )
            conn.commit()
        return True
    except Exception:
        return False


def load_cached_translation(
    item: dict,
    *,
    model: str,
    base_url: str,
    domain_guidance: str = "",
    mode: str = "fast",
    target_lang: str = "zh-CN",
    target_language_name: str = "简体中文",
) -> dict[str, str]:
    cache_key = cache_key_for_item(
        item,
        model=model,
        base_url=base_url,
        domain_guidance=domain_guidance,
        mode=mode,
        target_lang=target_lang,
        target_language_name=target_language_name,
    )
    payload, from_legacy = _load_raw_entry(cache_key)
    if payload is None:
        return {}
    decision = str(payload.get("decision", "translate") or "translate").strip() or "translate"
    raw_translated_text = str(payload.get("translated_text", "") or "").strip()
    translated_text = extract_single_item_translation_text(raw_translated_text, str(item.get("item_id", "") or ""))
    translated_text, sanitized = _sanitize_cached_translation_text(translated_text)
    if str(item.get("math_mode", "") or "").strip() == "direct_typst" and translated_text and not _has_balanced_inline_math_delimiters(translated_text):
        return {}
    if has_unrestored_protected_tokens(translated_text):
        return {}
    if translated_text != raw_translated_text or sanitized or from_legacy:
        if not _save_sqlite_entries([(cache_key, decision, translated_text)]):
            healed_payload = {
                "cache_key": cache_key,
                "decision": decision,
                "translated_text": translated_text,
            }
            _atomic_write_cache_payload(_cache_path(cache_key), healed_payload)
    return {
        "decision": decision,
        "translated_text": translated_text,
    }


def _prepare_cache_row(
    item: dict,
    translation_result: dict[str, str],
    *,
    model: str,
    base_url: str,
    domain_guidance: str = "",
    mode: str = "fast",
    target_lang: str = "zh-CN",
    target_language_name: str = "简体中文",
) -> tuple[str, str, str] | None:
    decision = str(translation_result.get("decision", "translate") or "translate").strip() or "translate"
    translated_text = str(translation_result.get("translated_text", "") or "").strip()
    translated_text = extract_single_item_translation_text(translated_text, str(item.get("item_id", "") or ""))
    translated_text, _sanitized = _sanitize_cached_translation_text(translated_text)
    if not translated_text and decision != "keep_origin":
        return None
    if has_unrestored_protected_tokens(translated_text):
        return None
    cache_key = cache_key_for_item(
        item,
        model=model,
        base_url=base_url,
        domain_guidance=domain_guidance,
        mode=mode,
        target_lang=target_lang,
        target_language_name=target_language_name,
    )
    return cache_key, decision, translated_text


def store_cached_translation(
    item: dict,
    translation_result: dict[str, str],
    *,
    model: str,
    base_url: str,
    domain_guidance: str = "",
    mode: str = "fast",
    target_lang: str = "zh-CN",
    target_language_name: str = "简体中文",
) -> None:
    row = _prepare_cache_row(
        item,
        translation_result,
        model=model,
        base_url=base_url,
        domain_guidance=domain_guidance,
        mode=mode,
        target_lang=target_lang,
        target_language_name=target_language_name,
    )
    if row is None:
        return
    _prune_expired_cache_entries_once()
    if not _save_sqlite_entries([row]):
        cache_key, decision, translated_text = row
        _atomic_write_cache_payload(
            _cache_path(cache_key),
            {"cache_key": cache_key, "decision": decision, "translated_text": translated_text},
        )


def split_cached_batch(
    batch: list[dict],
    *,
    model: str,
    base_url: str,
    domain_guidance: str = "",
    mode: str = "fast",
    target_lang: str = "zh-CN",
    target_language_name: str = "简体中文",
) -> tuple[dict[str, dict[str, str]], list[dict]]:
    cached: dict[str, dict[str, str]] = {}
    missing: list[dict] = []
    for item in batch:
        cached_result = load_cached_translation(
            item,
            model=model,
            base_url=base_url,
            domain_guidance=domain_guidance,
            mode=mode,
            target_lang=target_lang,
            target_language_name=target_language_name,
        )
        if cached_result:
            cached[item["item_id"]] = cached_result
        else:
            missing.append(item)
    return cached, missing


def store_cached_batch(
    batch: list[dict],
    translated: dict[str, dict[str, str]],
    *,
    model: str,
    base_url: str,
    domain_guidance: str = "",
    mode: str = "fast",
    target_lang: str = "zh-CN",
    target_language_name: str = "简体中文",
) -> None:
    rows: list[tuple[str, str, str]] = []
    for item in batch:
        item_id = item.get("item_id", "")
        translated_result = translated.get(item_id, {})
        if not translated_result:
            continue
        row = _prepare_cache_row(
            item,
            translated_result,
            model=model,
            base_url=base_url,
            domain_guidance=domain_guidance,
            mode=mode,
            target_lang=target_lang,
            target_language_name=target_language_name,
        )
        if row is not None:
            rows.append(row)
    if not rows:
        return
    _prune_expired_cache_entries_once()
    if not _save_sqlite_entries(rows):
        for cache_key, decision, translated_text in rows:
            _atomic_write_cache_payload(
                _cache_path(cache_key),
                {"cache_key": cache_key, "decision": decision, "translated_text": translated_text},
            )
