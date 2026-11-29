"""Strict request payload validators for the Cadence Python HTTP API."""

from __future__ import annotations

from typing import Any

ALL_PORTALS = ("LinkedIn", "Greenhouse", "Lever", "Ashby", "Naukri", "Indeed", "Wellfound")
VALID_STATUSES = ("Applied", "Draft", "Interviewing", "Offer", "Rejected", "Skipped")
VALID_FIELD_TYPES = ("text", "email", "url", "textarea", "file", "select")
VALID_FIELD_SOURCES = ("resume", "tailored", "saved_profile", "missing_from_user")


class ValidationError(ValueError):
    """Raised when an incoming JSON payload fails schema validation."""


def _as_dict(value: Any, label: str = "body") -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ValidationError(f"{label}: expected a JSON object.")
    return value


def _req_str(obj: dict[str, Any], key: str, *, min_len: int = 1, max_len: int = 500, msg: str | None = None) -> str:
    val = obj.get(key)
    if not isinstance(val, str):
        raise ValidationError(f"{key}: {msg or 'expected string'}")
    if len(val.strip()) < min_len:
        raise ValidationError(f"{key}: {msg or f'must be at least {min_len} character(s)'}")
    if len(val) > max_len:
        raise ValidationError(f"{key}: exceeds max length ({max_len})")
    return val


def _opt_str(obj: dict[str, Any], key: str, *, default: str = "", max_len: int = 500) -> str:
    val = obj.get(key)
    if val is None:
        return default
    if not isinstance(val, str):
        raise ValidationError(f"{key}: expected string")
    if len(val) > max_len:
        raise ValidationError(f"{key}: exceeds max length ({max_len})")
    return val


def _opt_str_list(obj: dict[str, Any], key: str, *, max_item_len: int = 200) -> list[str]:
    val = obj.get(key)
    if val is None:
        return []
    if not isinstance(val, list):
        raise ValidationError(f"{key}: expected array of strings")
    out: list[str] = []
    for item in val:
        if not isinstance(item, str):
            raise ValidationError(f"{key}: every item must be a string")
        cleaned = item.strip()
        if cleaned:
            out.append(cleaned[:max_item_len])
    return out


def validate_base_resume(raw: Any, *, forced_id: str | None = None) -> dict[str, Any]:
    data = _as_dict(raw)
    name = _req_str(data, "name", min_len=1, max_len=120, msg="Profile name is required")
    full_name = _req_str(data, "fullName", min_len=1, max_len=120, msg="Full name is required")

    raw_exp = data.get("experience")
    if raw_exp is None:
        raw_exp = []
    if not isinstance(raw_exp, list):
        raise ValidationError("experience: expected an array")
    experience: list[dict[str, Any]] = []
    for idx, item in enumerate(raw_exp):
        e = _as_dict(item, f"experience.{idx}")
        eid = _req_str(e, "id", min_len=1, max_len=120)
        bullets = e.get("bullets")
        if not isinstance(bullets, list) or not all(isinstance(b, str) for b in bullets):
            raise ValidationError(f"experience.{idx}.bullets: expected array of strings")
        experience.append(
            {
                "id": eid,
                "company": _opt_str(e, "company", max_len=200),
                "role": _opt_str(e, "role", max_len=200),
                "location": _opt_str(e, "location", max_len=200),
                "period": _opt_str(e, "period", max_len=120),
                "bullets": bullets,
            }
        )

    raw_edu = data.get("education")
    if raw_edu is None:
        raw_edu = []
    if not isinstance(raw_edu, list):
        raise ValidationError("education: expected an array")
    education: list[dict[str, Any]] = []
    for idx, item in enumerate(raw_edu):
        e = _as_dict(item, f"education.{idx}")
        entry: dict[str, Any] = {
            "id": _req_str(e, "id", min_len=1, max_len=120),
            "institution": _opt_str(e, "institution", max_len=200),
            "degree": _opt_str(e, "degree", max_len=200),
            "period": _opt_str(e, "period", max_len=120),
        }
        if isinstance(e.get("details"), str):
            entry["details"] = e["details"]
        education.append(entry)

    out: dict[str, Any] = {
        "name": name,
        "targetTrack": _opt_str(data, "targetTrack", max_len=120),
        "preferredRoles": _opt_str_list(data, "preferredRoles", max_item_len=120),
        "tags": _opt_str_list(data, "tags", max_item_len=80),
        "fullName": full_name,
        "headline": _opt_str(data, "headline", max_len=160),
        "email": _opt_str(data, "email", max_len=160),
        "phone": _opt_str(data, "phone", max_len=60),
        "location": _opt_str(data, "location", max_len=120),
        "linkedinUrl": _opt_str(data, "linkedinUrl", max_len=300),
        "githubUrl": _opt_str(data, "githubUrl", max_len=300),
        "summary": _opt_str(data, "summary", max_len=5000),
        "skills": _opt_str_list(data, "skills", max_item_len=100),
        "experience": experience,
        "education": education,
    }
    if isinstance(data.get("portfolioUrl"), str):
        out["portfolioUrl"] = data["portfolioUrl"][:300]
    if forced_id:
        out["id"] = forced_id
    elif isinstance(data.get("id"), str) and data["id"].strip():
        out["id"] = data["id"].strip()
    return out


def validate_job_input(raw: Any) -> dict[str, Any]:
    data = _as_dict(raw, "job")
    company = _req_str(data, "company", min_len=1, max_len=150, msg="Company name is required")
    role = _req_str(data, "role", min_len=1, max_len=180, msg="Role title is required")
    job_desc = _req_str(
        data,
        "jobDescription",
        min_len=30,
        max_len=25000,
        msg="Job description must be at least 30 characters",
    )
    threshold_raw = data.get("minMatchThreshold", 65)
    if not isinstance(threshold_raw, (int, float)) or threshold_raw < 0 or threshold_raw > 100:
        raise ValidationError("minMatchThreshold: must be a number between 0 and 100")

    return {
        "company": company,
        "role": role,
        "jobUrl": _opt_str(data, "jobUrl", max_len=500),
        "location": _opt_str(data, "location", max_len=150),
        "jobDescription": job_desc,
        "minMatchThreshold": float(threshold_raw),
    }


def validate_portals(raw_portals: Any) -> list[str]:
    if raw_portals is None:
        return list(ALL_PORTALS)
    if not isinstance(raw_portals, list) or len(raw_portals) == 0:
        raise ValidationError("portals: select at least one job portal")
    out: list[str] = []
    for p in raw_portals:
        if p not in ALL_PORTALS:
            raise ValidationError(f"portals: unsupported portal '{p}'")
        if p not in out:
            out.append(p)
    return out


def validate_playwright_fields(raw_fields: Any) -> list[dict[str, Any]]:
    if not isinstance(raw_fields, list) or len(raw_fields) == 0:
        raise ValidationError("fields: at least one application field is required")
    out: list[dict[str, Any]] = []
    for idx, item in enumerate(raw_fields):
        f = _as_dict(item, f"fields.{idx}")
        fid = _req_str(f, "id", min_len=1, max_len=120)
        label = _req_str(f, "label", min_len=1, max_len=300)
        ftype = f.get("fieldType", "text")
        if ftype not in VALID_FIELD_TYPES:
            raise ValidationError(f"fields.{idx}.fieldType: invalid field type")
        source = f.get("source", "resume")
        if source not in VALID_FIELD_SOURCES:
            source = "resume"
        entry: dict[str, Any] = {
            "id": fid,
            "ref": _opt_str(f, "ref", default="e12", max_len=32),
            "label": label,
            "fieldType": ftype,
            "value": _opt_str(f, "value", default="", max_len=5000),
            "editable": bool(f.get("editable", True)),
            "required": bool(f.get("required", False)),
            "source": source,
        }
        if isinstance(f.get("options"), list):
            entry["options"] = [str(o) for o in f["options"]]
        if isinstance(f.get("placeholder"), str):
            entry["placeholder"] = f["placeholder"]
        if isinstance(f.get("profileKey"), str):
            entry["profileKey"] = f["profileKey"]
        out.append(entry)
    return out
