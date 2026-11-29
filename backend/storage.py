"""Persistent file-backed JSON storage and safe PDF disk output for Cadence."""

from __future__ import annotations

import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT_DIR = Path(os.getcwd()).resolve()
DATA_DIR = (ROOT_DIR / "data").resolve()
OUTPUT_DIR = (ROOT_DIR / "output").resolve()

RESUMES_FILE = (DATA_DIR / "resumes.json").resolve()
STAGING_APPS_FILE = (DATA_DIR / "staging-applications.json").resolve()
NOTION_CONFIG_FILE = (DATA_DIR / "notion-config.json").resolve()
CANDIDATE_ANSWERS_FILE = (DATA_DIR / "candidate-answers.json").resolve()


def load_dotenv(dotenv_path: Path | None = None) -> None:
    """Load simple KEY=VALUE lines from .env without overriding existing process env vars."""
    target = dotenv_path or (ROOT_DIR / ".env")
    if not target.exists():
        return
    try:
        for raw_line in target.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            key = key.strip()
            value = value.strip()
            if (value.startswith('"') and value.endswith('"')) or (
                value.startswith("'") and value.endswith("'")
            ):
                value = value[1:-1]
            if key:
                os.environ.setdefault(key, value)
    except OSError:
        return


def _assert_inside_dir(target: Path, parent: Path, label: str) -> None:
    resolved = target.resolve()
    parent_resolved = parent.resolve()
    if resolved != parent_resolved and parent_resolved not in resolved.parents:
        raise ValueError(f"Invalid storage path outside {label} directory.")


def _ensure_data_dir() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def load_resumes() -> list[dict[str, Any]]:
    """Return user resume profiles from data/resumes.json (starts empty with zero hardcoded profiles)."""
    _ensure_data_dir()
    _assert_inside_dir(RESUMES_FILE, DATA_DIR, "data")
    if not RESUMES_FILE.exists():
        RESUMES_FILE.write_text("[]\n", encoding="utf-8")
        return []
    try:
        parsed = json.loads(RESUMES_FILE.read_text(encoding="utf-8"))
        if isinstance(parsed, list):
            return parsed
    except (OSError, json.JSONDecodeError):
        pass
    return []


def save_resumes(resumes: list[dict[str, Any]]) -> None:
    _ensure_data_dir()
    _assert_inside_dir(RESUMES_FILE, DATA_DIR, "data")
    RESUMES_FILE.write_text(json.dumps(resumes, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def load_staging_applications() -> list[dict[str, Any]]:
    """Return local staging application records (empty by default)."""
    _ensure_data_dir()
    _assert_inside_dir(STAGING_APPS_FILE, DATA_DIR, "data")
    if not STAGING_APPS_FILE.exists():
        STAGING_APPS_FILE.write_text("[]\n", encoding="utf-8")
        return []
    try:
        parsed = json.loads(STAGING_APPS_FILE.read_text(encoding="utf-8"))
        if isinstance(parsed, list):
            return parsed
    except (OSError, json.JSONDecodeError):
        pass
    return []


def save_staging_applications(apps: list[dict[str, Any]]) -> None:
    _ensure_data_dir()
    _assert_inside_dir(STAGING_APPS_FILE, DATA_DIR, "data")
    STAGING_APPS_FILE.write_text(json.dumps(apps, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def load_notion_database_override() -> str | None:
    _ensure_data_dir()
    _assert_inside_dir(NOTION_CONFIG_FILE, DATA_DIR, "data")
    if not NOTION_CONFIG_FILE.exists():
        return None
    try:
        parsed = json.loads(NOTION_CONFIG_FILE.read_text(encoding="utf-8"))
        if isinstance(parsed, dict):
            db_id = parsed.get("databaseId")
            if isinstance(db_id, str) and db_id.strip():
                return db_id.strip()
    except (OSError, json.JSONDecodeError):
        pass
    return None


def save_notion_database_override(database_id: str | None) -> None:
    _ensure_data_dir()
    _assert_inside_dir(NOTION_CONFIG_FILE, DATA_DIR, "data")
    if not database_id or not database_id.strip():
        if NOTION_CONFIG_FILE.exists():
            NOTION_CONFIG_FILE.unlink()
        return
    payload = {"databaseId": database_id.strip(), "updatedAt": utc_now_iso()}
    NOTION_CONFIG_FILE.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def load_candidate_answers() -> dict[str, str]:
    _ensure_data_dir()
    _assert_inside_dir(CANDIDATE_ANSWERS_FILE, DATA_DIR, "data")
    if not CANDIDATE_ANSWERS_FILE.exists():
        return {}
    try:
        parsed = json.loads(CANDIDATE_ANSWERS_FILE.read_text(encoding="utf-8"))
        if isinstance(parsed, dict):
            cleaned: dict[str, str] = {}
            for k, v in parsed.items():
                if isinstance(k, str) and isinstance(v, str) and v.strip():
                    cleaned[k] = v.strip()
            return cleaned
    except (OSError, json.JSONDecodeError):
        pass
    return {}


def save_candidate_answers(updates: dict[str, str]) -> dict[str, str]:
    _ensure_data_dir()
    _assert_inside_dir(CANDIDATE_ANSWERS_FILE, DATA_DIR, "data")
    current = load_candidate_answers()
    for key, value in updates.items():
        if not isinstance(key, str) or not isinstance(value, str):
            continue
        safe_key = key.strip()[:80]
        safe_val = value.strip()[:1000]
        if safe_key and safe_val:
            current[safe_key] = safe_val
    CANDIDATE_ANSWERS_FILE.write_text(
        json.dumps(current, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    return current


def save_tailored_pdf_to_disk(safe_filename: str, pdf_bytes: bytes) -> str:
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    base_name = re.sub(r"[^a-zA-Z0-9._-]", "_", Path(safe_filename).name)
    if not base_name:
        base_name = "Tailored_Resume.pdf"
    final_name = base_name if base_name.lower().endswith(".pdf") else f"{base_name}.pdf"
    full_path = (OUTPUT_DIR / final_name).resolve()
    _assert_inside_dir(full_path, OUTPUT_DIR, "output")
    full_path.write_bytes(pdf_bytes)
    return f"./output/{final_name}"
