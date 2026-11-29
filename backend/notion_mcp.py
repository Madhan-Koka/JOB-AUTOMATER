"""Live Notion REST API integration, database auto-resolution, and MCP tool registry."""

from __future__ import annotations

import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from typing import Any

from backend.storage import (
    load_notion_database_override,
    load_staging_applications,
    save_notion_database_override,
    save_staging_applications,
)

NOTION_API_BASE = "https://api.notion.com/v1"
NOTION_VERSION = "2022-06-28"

VALID_STATUSES = ("Applied", "Draft", "Interviewing", "Offer", "Rejected", "Skipped")


class PageWithoutDatabaseError(Exception):
    def __init__(self, page_id: str, page_title: str | None = None) -> None:
        super().__init__(
            f'Provided ID {page_id} is a Notion page with no inline database yet. '
            'Create a "Job Applications" database inside this page or select an existing database in MCP & Setup.'
        )
        self.page_id = page_id
        self.page_title = page_title


def extract_notion_id(raw_input: str) -> str | None:
    trimmed = (raw_input or "").strip()
    if not trimmed:
        return None

    hyphen = re.search(
        r"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})",
        trimmed,
    )
    if hyphen:
        return hyphen.group(1).lower()

    clean = trimmed.split("?")[0].split("#")[0]
    hex32 = re.search(r"([0-9a-fA-F]{32})(?:[^0-9a-fA-F]|$)", clean)
    if hex32:
        h = hex32.group(1).lower()
        return f"{h[0:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:32]}"
    return None


def _get_notion_credentials() -> dict[str, Any] | None:
    token = os.environ.get("NOTION_TOKEN", "").strip()
    if not token:
        return None
    override_id = load_notion_database_override()
    env_id = os.environ.get("NOTION_DATABASE_ID", "").strip()
    raw_db_id = override_id or env_id
    if not raw_db_id:
        return None
    normalized = extract_notion_id(raw_db_id) or raw_db_id
    return {
        "token": token,
        "databaseId": normalized,
        "usingOverride": bool(override_id),
    }


def _notion_request(
    endpoint: str,
    token: str,
    *,
    method: str = "GET",
    payload: dict[str, Any] | None = None,
    timeout_s: float = 15.0,
) -> dict[str, Any]:
    url = f"{NOTION_API_BASE}{endpoint}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        headers={
            "Authorization": f"Bearer {token}",
            "Notion-Version": NOTION_VERSION,
            "Content-Type": "application/json",
            "User-Agent": "CadencePythonNotionMCP/2.0",
        },
        method=method,
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            return json.loads(resp.read().decode("utf-8", errors="replace"))
    except urllib.error.HTTPError as exc:
        detail = f"Notion API HTTP {exc.code}"
        try:
            body = json.loads(exc.read().decode("utf-8", errors="replace"))
            if isinstance(body, dict) and body.get("message"):
                detail = str(body["message"])
        except (json.JSONDecodeError, OSError):
            pass
        raise RuntimeError(detail) from exc
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise RuntimeError(f"Unable to reach Notion API: {exc}") from exc


def _resolve_active_notion_database(token: str, configured_id: str) -> dict[str, Any]:
    try:
        meta = _notion_request(f"/databases/{urllib.parse.quote(configured_id, safe='')}", token, method="GET")
        return {"databaseId": configured_id, "meta": meta}
    except RuntimeError as exc:
        msg = str(exc).lower()
        if "is a page, not a database" not in msg and "retrieve page api" not in msg:
            raise

        children = _notion_request(
            f"/blocks/{urllib.parse.quote(configured_id, safe='')}/children?page_size=50",
            token,
            method="GET",
        )
        for block in children.get("results") or []:
            if isinstance(block, dict) and block.get("type") == "child_database" and block.get("id"):
                child_id = str(block["id"])
                child_meta = _notion_request(
                    f"/databases/{urllib.parse.quote(child_id, safe='')}",
                    token,
                    method="GET",
                )
                return {
                    "databaseId": child_id,
                    "meta": child_meta,
                    "resolvedFromPageId": configured_id,
                }

        page_title: str | None = None
        try:
            page_meta = _notion_request(
                f"/pages/{urllib.parse.quote(configured_id, safe='')}", token, method="GET"
            )
            props = page_meta.get("properties") or {}
            for pval in props.values():
                if isinstance(pval, dict) and isinstance(pval.get("title"), list):
                    page_title = "".join(str(t.get("plain_text") or "") for t in pval["title"]) or None
                    break
        except RuntimeError:
            pass
        raise PageWithoutDatabaseError(configured_id, page_title) from exc


def discover_notion_databases() -> list[dict[str, Any]]:
    token = os.environ.get("NOTION_TOKEN", "").strip()
    if not token:
        return []
    try:
        res = _notion_request(
            "/search",
            token,
            method="POST",
            payload={
                "filter": {"property": "object", "value": "database"},
                "page_size": 25,
            },
        )
        out: list[dict[str, Any]] = []
        for item in res.get("results") or []:
            if not isinstance(item, dict) or item.get("object") != "database":
                continue
            title = "".join(str(t.get("plain_text") or "") for t in (item.get("title") or [])).strip()
            entry: dict[str, Any] = {
                "id": item.get("id", ""),
                "title": title or "Untitled Database",
            }
            if item.get("url"):
                entry["url"] = item["url"]
            out.append(entry)
        return out
    except RuntimeError:
        return []


def create_job_tracker_database_in_page(raw_page_id: str) -> dict[str, Any]:
    token = os.environ.get("NOTION_TOKEN", "").strip()
    if not token:
        raise ValueError("NOTION_TOKEN is not configured in Settings > Secrets.")
    page_id = extract_notion_id(raw_page_id)
    if not page_id:
        raise ValueError("Provide a valid Notion page ID or URL.")

    created = _notion_request(
        "/databases",
        token,
        method="POST",
        payload={
            "parent": {"type": "page_id", "page_id": page_id},
            "title": [{"type": "text", "text": {"content": "Job Applications"}}],
            "properties": {
                "Role": {"title": {}},
                "Company": {"rich_text": {}},
                "Base Resume": {"rich_text": {}},
                "Status": {
                    "select": {
                        "options": [
                            {"name": "Applied", "color": "green"},
                            {"name": "Interviewing", "color": "yellow"},
                            {"name": "Offer", "color": "blue"},
                            {"name": "Draft", "color": "gray"},
                            {"name": "Rejected", "color": "red"},
                            {"name": "Skipped", "color": "default"},
                        ]
                    }
                },
                "Match Score": {"number": {"format": "number"}},
                "Application Date": {"date": {}},
                "Job URL": {"url": {}},
                "PDF Path": {"rich_text": {}},
            },
        },
    )
    save_notion_database_override(str(created["id"]))
    return get_notion_status()


def set_active_notion_database_id(raw_input: str | None) -> dict[str, Any]:
    if not raw_input or not raw_input.strip():
        save_notion_database_override(None)
        return get_notion_status()
    parsed = extract_notion_id(raw_input)
    if not parsed:
        raise ValueError(
            "Could not find a valid 32-character Notion database ID in that input. Paste a Notion database URL or UUID."
        )
    save_notion_database_override(parsed)
    return get_notion_status()


def _find_prop_key(
    props: dict[str, Any],
    candidates: list[str],
    expected_types: list[str] | None = None,
) -> str | None:
    keys = list(props.keys())
    for cand in candidates:
        for k in keys:
            if k.lower() == cand.lower():
                if not expected_types or props[k].get("type") in expected_types:
                    return k
    if expected_types:
        for k in keys:
            if props[k].get("type") in expected_types:
                return k
    return None


def _read_plain_text(prop: dict[str, Any] | None) -> str:
    if not isinstance(prop, dict):
        return ""
    if isinstance(prop.get("title"), list):
        return "".join(str(t.get("plain_text") or "") for t in prop["title"])
    if isinstance(prop.get("rich_text"), list):
        return "".join(str(t.get("plain_text") or "") for t in prop["rich_text"])
    if isinstance(prop.get("url"), str):
        return prop["url"]
    if isinstance(prop.get("number"), (int, float)):
        return str(prop["number"])
    sel = prop.get("select")
    if isinstance(sel, dict) and isinstance(sel.get("name"), str):
        return sel["name"]
    st = prop.get("status")
    if isinstance(st, dict) and isinstance(st.get("name"), str):
        return st["name"]
    dt = prop.get("date")
    if isinstance(dt, dict) and isinstance(dt.get("start"), str):
        return dt["start"]
    return ""


def _extract_page_record(page: dict[str, Any], body_markdown: str = "") -> dict[str, Any]:
    props = page.get("properties") or {}
    entries = list(props.items())

    def find_by_names_or_type(names: list[str], fallback_type: str | None = None) -> dict[str, Any] | None:
        for name in names:
            for k, v in entries:
                if k.lower() == name.lower():
                    return v if isinstance(v, dict) else None
        if fallback_type:
            for _, v in entries:
                if isinstance(v, dict) and v.get("type") == fallback_type:
                    return v
        return None

    role = _read_plain_text(
        find_by_names_or_type(["Role", "Job Role", "Position", "Job Title", "Name"], "title")
    ) or "Untitled Role"
    company = _read_plain_text(
        find_by_names_or_type(["Company", "Company Name", "Organization"])
    ) or "Unknown Company"
    status_raw = (
        _read_plain_text(find_by_names_or_type(["Status", "Stage"], "status"))
        or _read_plain_text(find_by_names_or_type(["Status", "Stage"], "select"))
        or "Applied"
    )
    score_str = _read_plain_text(find_by_names_or_type(["Match Score", "Score"], "number")) or "0"
    try:
        score_val = int(round(float(score_str)))
    except ValueError:
        score_val = 0

    created_time = str(page.get("created_time") or "")
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    date_raw = (
        _read_plain_text(find_by_names_or_type(["Application Date", "Applied Date", "Date", "Applied On"], "date"))
        or (created_time[:10] if len(created_time) >= 10 else today)
    )
    job_url = _read_plain_text(find_by_names_or_type(["Job URL", "URL", "Link"], "url")) or ""
    pdf_path = _read_plain_text(find_by_names_or_type(["PDF Path", "Resume PDF", "Local PDF"])) or ""
    base_resume_name = (
        _read_plain_text(find_by_names_or_type(["Base Resume", "Resume Profile", "Resume"]))
        or "Base Resume"
    )
    status = status_raw if status_raw in VALID_STATUSES else "Applied"

    rec: dict[str, Any] = {
        "id": page.get("id", ""),
        "role": role,
        "company": company,
        "baseResumeName": base_resume_name,
        "status": status,
        "matchScore": score_val,
        "applicationDate": date_raw,
        "jobUrl": job_url,
        "pdfPath": pdf_path,
        "gapSkills": [],
        "tailoredSummary": "",
        "pageBodyMarkdown": body_markdown,
        "source": "notion_live",
    }
    if page.get("url"):
        rec["notionUrl"] = page["url"]
    return rec


def _markdown_to_notion_blocks(markdown: str) -> list[dict[str, Any]]:
    blocks: list[dict[str, Any]] = []
    for raw_line in markdown.split("\n"):
        line = raw_line.strip()
        if not line:
            continue
        clipped = line[:1900]
        if clipped.startswith("## "):
            blocks.append(
                {
                    "object": "block",
                    "type": "heading_2",
                    "heading_2": {"rich_text": [{"type": "text", "text": {"content": clipped[3:].strip()}}]},
                }
            )
        elif clipped.startswith("- "):
            blocks.append(
                {
                    "object": "block",
                    "type": "bulleted_list_item",
                    "bulleted_list_item": {
                        "rich_text": [{"type": "text", "text": {"content": clipped[2:].strip()}}]
                    },
                }
            )
        else:
            blocks.append(
                {
                    "object": "block",
                    "type": "paragraph",
                    "paragraph": {"rich_text": [{"type": "text", "text": {"content": clipped}}]},
                }
            )
        if len(blocks) >= 85:
            break
    return blocks


def _notion_blocks_to_markdown(blocks: list[dict[str, Any]]) -> str:
    out: list[str] = []
    for block in blocks:
        if not isinstance(block, dict):
            continue
        b_type = block.get("type")
        if not isinstance(b_type, str):
            continue
        payload = block.get(b_type)
        if not isinstance(payload, dict):
            continue
        text = "".join(str(t.get("plain_text") or "") for t in (payload.get("rich_text") or [])).strip()
        if not text:
            continue
        if b_type in ("heading_1", "heading_2", "heading_3"):
            out.append(f"## {text}")
        elif b_type in ("bulleted_list_item", "numbered_list_item"):
            out.append(f"- {text}")
        else:
            out.append(text)
    return "\n".join(out)


def get_notion_status() -> dict[str, Any]:
    has_token = bool(os.environ.get("NOTION_TOKEN", "").strip())
    override_id = load_notion_database_override()
    has_db_id = bool(override_id or os.environ.get("NOTION_DATABASE_ID", "").strip())
    creds = _get_notion_credentials()
    available_databases = discover_notion_databases() if has_token else []

    if not creds:
        return {
            "connected": False,
            "mode": "local_staging",
            "hasToken": has_token,
            "hasDatabaseId": has_db_id,
            "availableDatabases": available_databases,
            "notionVersion": NOTION_VERSION,
        }

    try:
        resolved = _resolve_active_notion_database(creds["token"], creds["databaseId"])
        meta = resolved["meta"]
        title = (
            "".join(str(t.get("plain_text") or "") for t in (meta.get("title") or []))
            or "Job Applications"
        )
        out: dict[str, Any] = {
            "connected": True,
            "mode": "notion_live",
            "hasToken": True,
            "hasDatabaseId": True,
            "activeDatabaseId": resolved["databaseId"],
            "usingOverride": creds["usingOverride"],
            "availableDatabases": available_databases,
            "databaseTitle": title,
            "detectedProperties": list((meta.get("properties") or {}).keys()),
            "notionVersion": NOTION_VERSION,
        }
        if resolved.get("resolvedFromPageId"):
            out["resolvedFromPageId"] = resolved["resolvedFromPageId"]
        if meta.get("url"):
            out["databaseUrl"] = meta["url"]
        return out
    except PageWithoutDatabaseError as err:
        return {
            "connected": False,
            "mode": "local_staging",
            "hasToken": has_token,
            "hasDatabaseId": has_db_id,
            "activeDatabaseId": creds["databaseId"],
            "usingOverride": creds["usingOverride"],
            "pageNeedsDatabase": {"pageId": err.page_id, "pageTitle": err.page_title},
            "availableDatabases": available_databases,
            "errorMessage": str(err),
            "notionVersion": NOTION_VERSION,
        }
    except Exception as err:
        return {
            "connected": False,
            "mode": "local_staging",
            "hasToken": has_token,
            "hasDatabaseId": has_db_id,
            "activeDatabaseId": creds["databaseId"],
            "usingOverride": creds["usingOverride"],
            "availableDatabases": available_databases,
            "errorMessage": str(err) or "Unable to reach Notion database.",
            "notionVersion": NOTION_VERSION,
        }


def list_applications() -> dict[str, Any]:
    creds = _get_notion_credentials()
    if not creds:
        return {"mode": "local_staging", "applications": load_staging_applications()}

    try:
        resolved = _resolve_active_notion_database(creds["token"], creds["databaseId"])
        result = _notion_request(
            f"/databases/{urllib.parse.quote(resolved['databaseId'], safe='')}/query",
            creds["token"],
            method="POST",
            payload={
                "page_size": 100,
                "sorts": [{"timestamp": "created_time", "direction": "descending"}],
            },
        )
        return {
            "mode": "notion_live",
            "applications": [_extract_page_record(p) for p in (result.get("results") or [])],
        }
    except Exception as err:
        return {
            "mode": "local_staging",
            "applications": load_staging_applications(),
            "errorMessage": f"Notion query failed ({err}). Showing Local Staging store.",
        }


def get_application_body_markdown(page_id: str) -> str:
    creds = _get_notion_credentials()
    if not creds:
        match = next((a for a in load_staging_applications() if a.get("id") == page_id), None)
        return str(match.get("pageBodyMarkdown") or "") if match else ""

    try:
        res = _notion_request(
            f"/blocks/{urllib.parse.quote(page_id, safe='')}/children?page_size=100",
            creds["token"],
            method="GET",
        )
        return _notion_blocks_to_markdown(res.get("results") or [])
    except RuntimeError:
        match = next((a for a in load_staging_applications() if a.get("id") == page_id), None)
        return str(match.get("pageBodyMarkdown") or "") if match else ""


def _norm_key(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (s or "").lower()).strip()


def notion_search_duplicate(company: str, role: str) -> dict[str, Any]:
    listed = list_applications()
    target_comp = _norm_key(company)
    target_role = _norm_key(role)

    matches = []
    for app in listed["applications"]:
        app_comp = _norm_key(app.get("company", ""))
        app_role = _norm_key(app.get("role", ""))
        comp_match = len(target_comp) > 1 and (
            app_comp == target_comp or target_comp in app_comp or app_comp in target_comp
        )
        role_match = len(target_role) > 2 and (
            app_role == target_role or target_role in app_role or app_role in target_role
        )
        if comp_match and role_match:
            m: dict[str, Any] = {
                "id": app.get("id", ""),
                "role": app.get("role", ""),
                "company": app.get("company", ""),
                "status": app.get("status", "Applied"),
                "applicationDate": app.get("applicationDate", ""),
                "matchScore": app.get("matchScore", 0),
            }
            if app.get("notionUrl"):
                m["notionUrl"] = app["notionUrl"]
            matches.append(m)

    return {
        "isDuplicate": len(matches) > 0,
        "source": listed["mode"],
        "matches": matches,
    }


def notion_create_application_page(data: dict[str, Any]) -> dict[str, Any]:
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    creds = _get_notion_credentials()

    if creds:
        resolved = _resolve_active_notion_database(creds["token"], creds["databaseId"])
        schema = resolved["meta"].get("properties") or {}
        properties: dict[str, Any] = {}

        title_key = _find_prop_key(schema, ["Role", "Job Role", "Position", "Job Title", "Name"], ["title"])
        if title_key:
            properties[title_key] = {
                "title": [{"type": "text", "text": {"content": str(data["role"])[:200]}}]
            }

        company_key = _find_prop_key(schema, ["Company", "Company Name", "Organization"], ["rich_text"])
        if company_key:
            properties[company_key] = {
                "rich_text": [{"type": "text", "text": {"content": str(data["company"])[:200]}}]
            }

        status_key = _find_prop_key(schema, ["Status", "Stage"], ["status", "select"])
        if status_key:
            s_type = schema[status_key].get("type")
            properties[status_key] = (
                {"status": {"name": data["status"]}}
                if s_type == "status"
                else {"select": {"name": data["status"]}}
            )

        score_key = _find_prop_key(schema, ["Match Score", "Score"], ["number"])
        if score_key:
            properties[score_key] = {"number": int(round(float(data.get("matchScore", 0))))}

        date_key = _find_prop_key(
            schema, ["Application Date", "Applied Date", "Date", "Applied On"], ["date"]
        )
        if date_key:
            properties[date_key] = {"date": {"start": today}}

        url_key = _find_prop_key(schema, ["Job URL", "URL", "Link"], ["url"])
        job_url = str(data.get("jobUrl") or "")
        if url_key and re.match(r"^https?://", job_url, flags=re.IGNORECASE):
            properties[url_key] = {"url": job_url}

        pdf_key = _find_prop_key(schema, ["PDF Path", "Resume PDF", "Local PDF"], ["rich_text"])
        if pdf_key:
            properties[pdf_key] = {
                "rich_text": [{"type": "text", "text": {"content": str(data.get("pdfPath") or "")[:300]}}]
            }

        base_key = _find_prop_key(schema, ["Base Resume", "Resume Profile", "Resume"], ["rich_text"])
        if base_key:
            properties[base_key] = {
                "rich_text": [
                    {"type": "text", "text": {"content": str(data.get("baseResumeName") or "")[:200]}}
                ]
            }

        created = _notion_request(
            "/pages",
            creds["token"],
            method="POST",
            payload={
                "parent": {"database_id": resolved["databaseId"]},
                "properties": properties,
                "children": _markdown_to_notion_blocks(str(data.get("pageBodyMarkdown") or "")),
            },
        )
        rec = _extract_page_record(created, str(data.get("pageBodyMarkdown") or ""))
        rec.update(
            {
                "role": data["role"],
                "company": data["company"],
                "baseResumeName": data["baseResumeName"],
                "status": data["status"],
                "matchScore": data["matchScore"],
                "applicationDate": today,
                "jobUrl": job_url,
                "pdfPath": data.get("pdfPath", ""),
                "gapSkills": data.get("gapSkills", []),
                "tailoredSummary": data.get("tailoredSummary", ""),
                "pageBodyMarkdown": data.get("pageBodyMarkdown", ""),
                "source": "notion_live",
            }
        )
        return rec

    apps = load_staging_applications()
    record = {
        "id": f"stage_{int(time.time() * 1000)}",
        "role": data["role"],
        "company": data["company"],
        "baseResumeName": data["baseResumeName"],
        "status": data["status"],
        "matchScore": int(round(float(data.get("matchScore", 0)))),
        "applicationDate": today,
        "jobUrl": data.get("jobUrl", ""),
        "pdfPath": data.get("pdfPath", ""),
        "gapSkills": data.get("gapSkills", []),
        "tailoredSummary": data.get("tailoredSummary", ""),
        "pageBodyMarkdown": data.get("pageBodyMarkdown", ""),
        "source": "local_staging",
    }
    save_staging_applications([record, *apps])
    return record


def notion_update_application_status(page_id: str, status: str) -> dict[str, Any]:
    creds = _get_notion_credentials()
    if creds and not page_id.startswith("stage_"):
        resolved = _resolve_active_notion_database(creds["token"], creds["databaseId"])
        props = resolved["meta"].get("properties") or {}
        status_key = _find_prop_key(props, ["Status", "Stage"], ["status", "select"])
        if not status_key:
            raise ValueError("Could not find a Status or Stage select/status property in your Notion database.")
        prop_type = props[status_key].get("type")
        _notion_request(
            f"/pages/{urllib.parse.quote(page_id, safe='')}",
            creds["token"],
            method="PATCH",
            payload={
                "properties": {
                    status_key: (
                        {"status": {"name": status}} if prop_type == "status" else {"select": {"name": status}}
                    )
                }
            },
        )
        return {"id": page_id, "status": status, "source": "notion_live"}

    apps = load_staging_applications()
    updated = [{**a, "status": status} if a.get("id") == page_id else a for a in apps]
    save_staging_applications(updated)
    return {"id": page_id, "status": status, "source": "local_staging"}


def get_registered_mcp_tools() -> list[dict[str, Any]]:
    return [
        {
            "server": "Notion MCP",
            "transport": "Official Notion MCP (@notionhq/notion-mcp-server) / Python Notion API Bridge",
            "packageName": "@notionhq/notion-mcp-server",
            "toolName": "notion-search",
            "description": "Queries the scoped Job Applications database to verify whether a Company + Role entry already exists before tailoring.",
            "inputSchema": {
                "company": "string (target company name)",
                "role": "string (target job title)",
            },
        },
        {
            "server": "Notion MCP",
            "transport": "Official Notion MCP (@notionhq/notion-mcp-server) / Python Notion API Bridge",
            "packageName": "@notionhq/notion-mcp-server",
            "toolName": "notion-create-pages",
            "description": "Creates a new structured row in Job Applications and writes Gap Skills, Tailored Bullets, and Cover Note into the Notion page body.",
            "inputSchema": {
                "role": "string",
                "company": "string",
                "baseResumeName": "string",
                "matchScore": "number (0-100)",
                "status": "Applied | Draft | Interviewing | Offer | Rejected | Skipped",
                "pdfPath": "string (local generated PDF path)",
                "pageBodyMarkdown": "string (markdown converted to Notion blocks)",
            },
        },
        {
            "server": "Notion MCP",
            "transport": "Official Notion MCP (@notionhq/notion-mcp-server) / Python Notion API Bridge",
            "packageName": "@notionhq/notion-mcp-server",
            "toolName": "notion-update-page",
            "description": "Updates application lifecycle status on an existing Notion Job Tracker page.",
            "inputSchema": {
                "pageId": "string (Notion page UUID)",
                "status": "Applied | Draft | Interviewing | Offer | Rejected | Skipped",
            },
        },
        {
            "server": "Playwright MCP + Search",
            "transport": "Python Concurrent Portal Scraper + Gemini Google Search Grounding",
            "packageName": "@playwright/mcp",
            "toolName": "search-preferred-roles + scrape-openings",
            "description": "Step 3 two-phase discovery tool that searches active job openings for preferred roles first, then scrapes full live job descriptions for selected openings.",
            "inputSchema": {
                "preferredRoles": "list[str] (user preferred target roles)",
                "location": "string (city, country, or Remote)",
                "portals": "list[LinkedIn | Greenhouse | Lever | Ashby | Naukri | Indeed | Wellfound]",
            },
        },
        {
            "server": "Playwright MCP",
            "transport": "Microsoft Playwright MCP (@playwright/mcp)",
            "packageName": "@playwright/mcp",
            "toolName": "browser_snapshot",
            "description": "Captures semantic accessibility tree references (e.g., [ref=e12]) of ATS portals instead of brittle CSS selectors.",
            "inputSchema": {
                "url": "string (validated job portal URL)",
                "formOnly": "boolean",
            },
        },
        {
            "server": "Playwright MCP",
            "transport": "Microsoft Playwright MCP (@playwright/mcp)",
            "packageName": "@playwright/mcp",
            "toolName": "browser_fill_form + browser_file_upload",
            "description": "Populates mapped candidate fields, uploads the generated PDF resume, prompts for any missing required fields, and logs to Notion.",
            "inputSchema": {
                "fields": "list[{ ref: str, value: str }]",
                "resumePdfPath": "string",
                "pauseBeforeSubmit": "true (enforced when required fields are missing)",
            },
        },
    ]
