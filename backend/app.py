"""Cadence Python HTTP Backend Server — executes all Multi-MCP, Gemini, Notion, and Scraper routes."""

from __future__ import annotations

import base64
import concurrent.futures
import json
import mimetypes
import os
import re
import time
import urllib.parse
from collections import OrderedDict
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from backend.gemini_service import (
    extract_job_posting_from_url,
    parse_resume_pdf_to_profile,
    score_job_match,
    scrape_jobs_across_portals,
    select_best_base_resume,
    tailor_resume_ats,
)
from backend.notion_mcp import (
    create_job_tracker_database_in_page,
    discover_notion_databases,
    get_application_body_markdown,
    get_notion_status,
    get_registered_mcp_tools,
    list_applications,
    notion_create_application_page,
    notion_search_duplicate,
    notion_update_application_status,
    set_active_notion_database_id,
)
from backend.pdf_generator import build_safe_pdf_filename, generate_tailored_resume_pdf
from backend.playwright_mcp import (
    build_playwright_mcp_plan,
    execute_playwright_application_submission,
)
from backend.portal_scraper import (
    match_best_preferred_role,
    matches_location_filter,
    parse_location_filters,
    scrape_full_job_description_for_opening,
    scrape_live_public_portals,
    select_base_resume_deterministic,
)
from backend.python_kit import generate_python_starter_kit
from backend.storage import (
    OUTPUT_DIR,
    ROOT_DIR,
    load_candidate_answers,
    load_dotenv,
    load_resumes,
    save_candidate_answers,
    save_resumes,
    save_tailored_pdf_to_disk,
    utc_now_iso,
)
from backend.validation import (
    ALL_PORTALS,
    VALID_STATUSES,
    ValidationError,
    validate_base_resume,
    validate_job_input,
    validate_playwright_fields,
    validate_portals,
)

MAX_JSON_BODY_BYTES = 16 * 1024 * 1024  # 16 MB for PDF base64 uploads
_SEARCH_PREVIEW_CACHE: OrderedDict[str, dict[str, str]] = OrderedDict()


def _cache_search_preview(opening_id: str, summary: str, job_description: str) -> None:
    if len(_SEARCH_PREVIEW_CACHE) >= 200:
        _SEARCH_PREVIEW_CACHE.popitem(last=False)
    _SEARCH_PREVIEW_CACHE[opening_id] = {
        "summary": summary,
        "jobDescription": job_description,
    }


def _norm_match_key(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (value or "").lower()).strip()


def _ms_since(start_monotonic: float) -> int:
    return max(1, int(round((time.monotonic() - start_monotonic) * 1000)))


class CadenceRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        # Keep stdout clean; surface only startup banner and errors
        return

    def _send_bytes(
        self,
        status: int,
        body: bytes,
        content_type: str,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Powered-By", "Cadence-Python-3.11")
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _send_json(self, status: int, payload: Any) -> None:
        encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._send_bytes(status, encoded, "application/json; charset=utf-8")

    def _read_json_body(self) -> Any:
        length_hdr = self.headers.get("Content-Length", "0")
        try:
            length = int(length_hdr)
        except ValueError as exc:
            raise ValidationError("Invalid Content-Length header.") from exc
        if length < 0 or length > MAX_JSON_BODY_BYTES:
            raise ValidationError("Request payload exceeds allowed size limit.")
        if length == 0:
            return {}
        raw = self.rfile.read(length)
        try:
            return json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ValidationError("Invalid JSON request body.") from exc

    def _serve_static_file(self, base_dir: Path, rel_path: str, spa_fallback: bool = False) -> bool:
        safe_rel = urllib.parse.unquote(rel_path).lstrip("/")
        candidate = (base_dir / safe_rel).resolve()
        base_resolved = base_dir.resolve()
        if candidate != base_resolved and base_resolved not in candidate.parents:
            self._send_json(HTTPStatus.FORBIDDEN, {"error": "Forbidden path."})
            return True

        if candidate.is_file():
            ctype, _ = mimetypes.guess_type(str(candidate))
            self._send_bytes(HTTPStatus.OK, candidate.read_bytes(), ctype or "application/octet-stream")
            return True

        if spa_fallback:
            index_file = base_resolved / "index.html"
            if index_file.is_file():
                self._send_bytes(HTTPStatus.OK, index_file.read_bytes(), "text/html; charset=utf-8")
                return True
        return False

    # ---------------- HTTP VERB DISPATCH ----------------

    def do_GET(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        try:
            if path == "/api/health":
                self._send_json(
                    HTTPStatus.OK,
                    {
                        "ok": True,
                        "runtime": "python",
                        "hasGeminiKey": bool(os.environ.get("GEMINI_API_KEY", "").strip()),
                    },
                )
                return

            if path == "/api/notion/status":
                self._send_json(HTTPStatus.OK, get_notion_status())
                return

            if path == "/api/notion/databases":
                self._send_json(HTTPStatus.OK, {"databases": discover_notion_databases()})
                return

            if path == "/api/mcp/tools":
                self._send_json(HTTPStatus.OK, {"tools": get_registered_mcp_tools()})
                return

            if path == "/api/python-kit":
                self._send_json(HTTPStatus.OK, {"files": generate_python_starter_kit(load_resumes())})
                return

            if path == "/api/resumes":
                self._send_json(HTTPStatus.OK, {"resumes": load_resumes()})
                return

            if path == "/api/applications":
                self._send_json(HTTPStatus.OK, list_applications())
                return

            m_body = re.match(r"^/api/applications/([^/]+)/body$", path)
            if m_body:
                page_id = urllib.parse.unquote(m_body.group(1))
                self._send_json(HTTPStatus.OK, {"pageBodyMarkdown": get_application_body_markdown(page_id)})
                return

            if path.startswith("/output/"):
                rel = path[len("/output/") :]
                if self._serve_static_file(OUTPUT_DIR, rel, spa_fallback=False):
                    return
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Generated PDF not found."})
                return

            if not path.startswith("/api/"):
                dist_dir = ROOT_DIR / "dist"
                if dist_dir.is_dir():
                    if self._serve_static_file(dist_dir, path, spa_fallback=True):
                        return

            self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Endpoint not found: {path}"})
        except Exception as exc:
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(exc)})

    def do_POST(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        try:
            body = self._read_json_body()

            if path == "/api/notion/database":
                raw_db = body.get("databaseIdOrUrl") if isinstance(body, dict) else None
                if raw_db is not None and (not isinstance(raw_db, str) or len(raw_db) > 500):
                    raise ValidationError("databaseIdOrUrl: expected string (<=500 chars) or null")
                self._send_json(HTTPStatus.OK, set_active_notion_database_id(raw_db))
                return

            if path == "/api/notion/bootstrap-database":
                page_id = body.get("pageId") if isinstance(body, dict) else None
                if not isinstance(page_id, str) or len(page_id.strip()) < 8 or len(page_id) > 500:
                    raise ValidationError("pageId: valid Notion page ID or URL is required")
                self._send_json(HTTPStatus.CREATED, create_job_tracker_database_in_page(page_id))
                return

            if path == "/api/resumes":
                profile = validate_base_resume(body)
                profile["id"] = profile.get("id") or f"res_{int(time.time() * 1000)}"
                profile["updatedAt"] = utc_now_iso()
                resumes = load_resumes()
                updated_list = [profile, *resumes]
                save_resumes(updated_list)
                self._send_json(HTTPStatus.CREATED, {"resume": profile, "resumes": updated_list})
                return

            if path == "/api/resumes/import-pdf":
                if not isinstance(body, dict):
                    raise ValidationError("Invalid PDF upload body.")
                filename = body.get("filename")
                content_b64 = body.get("contentBase64")
                if not isinstance(filename, str) or not (1 <= len(filename) <= 160):
                    raise ValidationError("filename: required (1-160 characters)")
                if not isinstance(content_b64, str) or len(content_b64) < 20:
                    raise ValidationError("contentBase64: valid base64 PDF content is required")
                try:
                    raw_bytes = base64.b64decode(content_b64, validate=False)
                except Exception as exc:
                    raise ValidationError("Uploaded file base64 content is invalid.") from exc
                if len(raw_bytes) > 5 * 1024 * 1024:
                    raise ValidationError("PDF file exceeds 5MB limit.")
                if b"%PDF-" not in raw_bytes[:1024]:
                    raise ValidationError("Uploaded file is not a valid PDF document.")

                parsed_profile = parse_resume_pdf_to_profile(content_b64, filename)
                resumes = load_resumes()
                next_list = [parsed_profile, *resumes]
                save_resumes(next_list)
                self._send_json(HTTPStatus.CREATED, {"resume": parsed_profile, "resumes": next_list})
                return

            if path == "/api/jobs/extract-url":
                url = body.get("url") if isinstance(body, dict) else None
                if not isinstance(url, str) or not (8 <= len(url.strip()) <= 500):
                    raise ValidationError("url: provide a valid http:// or https:// job posting URL")
                self._send_json(HTTPStatus.OK, extract_job_posting_from_url(url))
                return

            if path == "/api/pipeline/search-roles":
                self._handle_search_roles(body)
                return

            if path == "/api/pipeline/scrape-openings":
                self._handle_scrape_openings(body)
                return

            if path == "/api/pipeline/scrape-portals":
                self._handle_scrape_portals(body)
                return

            if path == "/api/pipeline/evaluate":
                self._handle_evaluate(body)
                return

            if path == "/api/pipeline/tailor":
                self._handle_tailor(body)
                return

            if path == "/api/pipeline/apply-and-log":
                self._handle_apply_and_log(body)
                return

            if path == "/api/pipeline/pdf":
                self._handle_generate_pdf(body)
                return

            if path == "/api/pipeline/approve-log":
                self._handle_approve_log(body)
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Endpoint not found: {path}"})
        except ValidationError as err:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(err)})
        except ValueError as err:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(err)})
        except Exception as err:
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(err)})

    def do_PUT(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        try:
            m_res = re.match(r"^/api/resumes/([^/]+)$", path)
            if not m_res:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Endpoint not found: {path}"})
                return
            resume_id = urllib.parse.unquote(m_res.group(1))
            body = self._read_json_body()
            profile = validate_base_resume(body, forced_id=resume_id)
            resumes = load_resumes()
            idx = next((i for i, r in enumerate(resumes) if r.get("id") == resume_id), -1)
            if idx == -1:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Resume profile not found."})
                return
            profile["updatedAt"] = utc_now_iso()
            resumes[idx] = profile
            save_resumes(resumes)
            self._send_json(HTTPStatus.OK, {"resume": profile, "resumes": resumes})
        except ValidationError as err:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(err)})
        except Exception as err:
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(err)})

    def do_DELETE(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        try:
            m_res = re.match(r"^/api/resumes/([^/]+)$", path)
            if not m_res:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Endpoint not found: {path}"})
                return
            resume_id = urllib.parse.unquote(m_res.group(1))
            resumes = load_resumes()
            filtered = [r for r in resumes if r.get("id") != resume_id]
            if len(filtered) == len(resumes):
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Resume profile not found."})
                return
            save_resumes(filtered)
            self._send_json(HTTPStatus.OK, {"resumes": filtered})
        except Exception as err:
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(err)})

    def do_PATCH(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        try:
            m_status = re.match(r"^/api/applications/([^/]+)/status$", path)
            if not m_status:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Endpoint not found: {path}"})
                return
            page_id = urllib.parse.unquote(m_status.group(1))
            body = self._read_json_body()
            status = body.get("status") if isinstance(body, dict) else None
            if status not in VALID_STATUSES:
                raise ValidationError(f"status: must be one of {', '.join(VALID_STATUSES)}")
            updated = notion_update_application_status(page_id, status)
            self._send_json(HTTPStatus.OK, updated)
        except ValidationError as err:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(err)})
        except Exception as err:
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(err)})

    # ---------------- PIPELINE HANDLERS ----------------

    def _handle_search_roles(self, body: Any) -> None:
        if not isinstance(body, dict):
            raise ValidationError("Expected JSON object.")
        raw_roles = body.get("preferredRoles")
        if not isinstance(raw_roles, list) or len(raw_roles) == 0:
            raise ValidationError("Enter at least one preferred role to search for.")
        cleaned_roles: list[str] = []
        for r in raw_roles:
            if isinstance(r, str) and len(r.strip()) >= 2:
                val = r.strip()[:120]
                if val not in cleaned_roles:
                    cleaned_roles.append(val)
        if not cleaned_roles:
            raise ValidationError("Enter at least one preferred role (at least 2 characters).")
        cleaned_roles = cleaned_roles[:6]

        location = str(body.get("location") or "").strip()[:150]
        portals = validate_portals(body.get("portals"))
        min_threshold = float(body.get("minMatchThreshold", 65))
        forced_resume_id = body.get("forcedResumeId") if isinstance(body.get("forcedResumeId"), str) else None

        resumes = load_resumes()
        if not resumes:
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {
                    "error": "No resume profile found. Import your PDF resume or create and save a new profile before searching for jobs."
                },
            )
            return

        combined_query = " ".join(cleaned_roles)
        trace: list[dict[str, Any]] = []

        # Step 1: Notion Deduplication Snapshot
        t1 = time.monotonic()
        tracked = list_applications()
        d1 = _ms_since(t1)
        store_label = "Notion Job Applications" if tracked["mode"] == "notion_live" else "Local Staging"
        trace.append(
            {
                "id": "step_dedup",
                "stepNumber": 1,
                "title": "Deduplication Check",
                "server": "Notion MCP",
                "toolName": "notion-search",
                "status": "completed",
                "durationMs": d1,
                "timestamp": utc_now_iso(),
                "summary": f"Indexed {len(tracked['applications'])} tracked application(s) from {store_label} for duplicate filtering.",
                "inputPayload": {"preferredRoles": cleaned_roles, "store": tracked["mode"]},
                "outputPayload": {
                    "indexedApplications": len(tracked["applications"]),
                    "source": tracked["mode"],
                },
            }
        )

        # Step 2: Select Base Resume
        t2 = time.monotonic()
        forced = next((r for r in resumes if r.get("id") == forced_resume_id), None) if forced_resume_id else None
        if forced or len(resumes) == 1:
            picked = forced or resumes[0]
            selection = {
                "selectedResumeId": picked["id"],
                "selectedResumeName": picked.get("name", ""),
                "targetTrack": picked.get("targetTrack", ""),
                "selectionRationale": (
                    f'Using your selected resume "{picked.get("name", "")}" ({picked.get("fullName", "")}) to search for {", ".join(cleaned_roles)}.'
                    if forced
                    else f'Using your resume "{picked.get("name", "")}" ({picked.get("fullName", "")}).'
                ),
                "rankedCandidates": [
                    {
                        "resumeId": r["id"],
                        "resumeName": r.get("name", ""),
                        "targetTrack": r.get("targetTrack", ""),
                        "relevanceScore": 100 if r["id"] == picked["id"] else 50,
                        "reason": (
                            "Active resume profile selected for preferred role search."
                            if r["id"] == picked["id"]
                            else "Alternative profile in your Resume Library."
                        ),
                    }
                    for r in resumes
                ],
            }
        else:
            try:
                selection = select_best_base_resume(
                    {
                        "company": "Preferred Role Search",
                        "role": combined_query,
                        "jobUrl": "",
                        "location": location,
                        "jobDescription": f"Preferred roles requested by candidate: {', '.join(cleaned_roles)}. Location preference: {location or 'Any'}.",
                        "minMatchThreshold": min_threshold,
                    },
                    resumes,
                )
            except Exception:
                selection = select_base_resume_deterministic(combined_query, resumes)
        d2 = _ms_since(t2)
        chosen_resume = next((r for r in resumes if r["id"] == selection["selectedResumeId"]), resumes[0])

        trace.append(
            {
                "id": "step_resume_select",
                "stepNumber": 2,
                "title": "Resume Library Selection",
                "server": "Gemini 4 Flash",
                "toolName": "select-base-resume",
                "status": "completed",
                "durationMs": d2,
                "timestamp": utc_now_iso(),
                "summary": f'Using your profile "{chosen_resume.get("name", "")}" ({chosen_resume.get("fullName", "")}) to search for: {", ".join(cleaned_roles)}.',
                "inputPayload": {
                    "preferredRoles": cleaned_roles,
                    "libraryCount": len(resumes),
                    "forcedResumeId": forced_resume_id or None,
                },
                "outputPayload": {
                    "selectedResumeId": selection["selectedResumeId"],
                    "selectedResumeName": selection["selectedResumeName"],
                    "rankedCandidates": selection["rankedCandidates"],
                },
            }
        )

        # Step 3A: Search across portals for each preferred role concurrently
        t3 = time.monotonic()
        roles_to_query = cleaned_roles[:4]
        per_role_limit = max(4, (10 + len(roles_to_query) - 1) // len(roles_to_query))
        per_role_results: list[tuple[str, dict[str, Any]]] = []
        gemini_result: dict[str, Any] | None = None

        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            role_futs = {
                pool.submit(
                    scrape_live_public_portals,
                    query=rq,
                    location=location,
                    portals=portals,
                    resume_context=chosen_resume,
                    max_results=per_role_limit,
                ): rq
                for rq in roles_to_query
            }
            gem_fut = pool.submit(
                scrape_jobs_across_portals,
                query=" OR ".join(cleaned_roles),
                location=location or "Any",
                portals=portals,
                resume_context=chosen_resume,
                max_results=6,
            )
            for fut, rq in role_futs.items():
                try:
                    per_role_results.append((rq, fut.result()))
                except Exception:
                    continue
            try:
                gemini_result = gem_fut.result()
            except Exception:
                gemini_result = None
        d3 = _ms_since(t3)

        merged_raw: list[tuple[dict[str, Any], str]] = []
        seen_keys: set[str] = set()
        sources_map: dict[str, dict[str, str]] = {}

        if gemini_result:
            for item in gemini_result.get("jobs") or []:
                key = f"{_norm_match_key(item['company'])}::{_norm_match_key(item['role'])}"
                if key in seen_keys:
                    continue
                seen_keys.add(key)
                matched_role = match_best_preferred_role(item["role"], item.get("summary", ""), cleaned_roles)
                merged_raw.append((item, matched_role))
            for src in gemini_result.get("groundingSources") or []:
                if src.get("uri") and src["uri"] not in sources_map:
                    sources_map[src["uri"]] = src

        for rq, res_obj in per_role_results:
            for item in res_obj.get("jobs") or []:
                key = f"{_norm_match_key(item['company'])}::{_norm_match_key(item['role'])}"
                if key in seen_keys:
                    continue
                seen_keys.add(key)
                matched_role = (
                    match_best_preferred_role(item["role"], item.get("summary", ""), cleaned_roles) or rq
                )
                merged_raw.append((item, matched_role))
                if len(merged_raw) >= 14:
                    break
            for src in res_obj.get("groundingSources") or []:
                if src.get("uri") and src["uri"] not in sources_map:
                    sources_map[src["uri"]] = src

        loc_keywords = parse_location_filters(location)
        loc_filtered = (
            [pair for pair in merged_raw if matches_location_filter(pair[0].get("location", ""), loc_keywords)]
            if loc_keywords
            else merged_raw
        )
        final_items = (loc_filtered if loc_filtered else merged_raw)[:12]

        openings: list[dict[str, Any]] = []
        for opening, matched_role in final_items:
            comp_key = _norm_match_key(opening["company"])
            role_key = _norm_match_key(opening["role"])
            existing = next(
                (
                    app
                    for app in tracked["applications"]
                    if comp_key
                    and _norm_match_key(app.get("company", ""))
                    and (
                        comp_key in _norm_match_key(app.get("company", ""))
                        or _norm_match_key(app.get("company", "")) in comp_key
                    )
                    and role_key
                    and _norm_match_key(app.get("role", ""))
                    and (
                        role_key in _norm_match_key(app.get("role", ""))
                        or _norm_match_key(app.get("role", "")) in role_key
                    )
                ),
                None,
            )
            summary_txt = str(opening.get("summary") or "")
            _cache_search_preview(opening["id"], summary_txt, str(opening.get("jobDescription") or summary_txt))
            rec: dict[str, Any] = {
                "id": opening["id"],
                "company": opening["company"],
                "role": opening["role"],
                "portal": opening["portal"],
                "location": opening.get("location", ""),
                "jobUrl": opening.get("jobUrl", ""),
                "matchedPreferredRole": matched_role,
                "postedHint": opening.get("postedHint"),
                "previewSnippet": f"{summary_txt[:177]}..." if len(summary_txt) > 180 else summary_txt,
                "alreadyInNotion": bool(existing),
            }
            if existing and existing.get("status"):
                rec["existingNotionStatus"] = existing["status"]
            openings.append(rec)

        dup_count = sum(1 for o in openings if o["alreadyInNotion"])
        search_result = {
            "preferredRoles": cleaned_roles,
            "location": location or "Any",
            "portalsSearched": portals,
            "openings": openings,
            "groundingSources": list(sources_map.values()),
        }

        trace.append(
            {
                "id": "step_portal_scrape",
                "stepNumber": 3,
                "title": "Preferred Role Search & Portal Scraping",
                "server": "Playwright MCP + Search",
                "toolName": "search-preferred-roles",
                "status": "awaiting_decision",
                "durationMs": d3,
                "timestamp": utc_now_iso(),
                "summary": f"Searched {len(cleaned_roles)} preferred role(s) across {len(portals)} portal(s) and found {len(openings)} opening(s) ({dup_count} already in Notion). Select openings to scrape full details.",
                "inputPayload": {
                    "preferredRoles": cleaned_roles,
                    "location": location or "Any",
                    "portals": portals,
                },
                "outputPayload": {
                    "phase": "search_results_ready",
                    "openingsFound": len(openings),
                    "duplicatesFlagged": dup_count,
                },
            }
        )

        self._send_json(
            HTTPStatus.OK,
            {
                "stage": "role_search_ready",
                "selection": selection,
                "selectedResume": chosen_resume,
                "searchResult": search_result,
                "trace": trace,
            },
        )

    def _handle_scrape_openings(self, body: Any) -> None:
        if not isinstance(body, dict):
            raise ValidationError("Expected JSON object.")
        openings = body.get("openings")
        if not isinstance(openings, list) or len(openings) == 0:
            raise ValidationError("Select at least one searched opening to scrape.")
        openings = openings[:12]

        resumes = load_resumes()
        if not resumes:
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": "No resume profile found. Import your PDF resume or create a profile first."},
            )
            return

        preferred_roles = [str(r) for r in (body.get("preferredRoles") or []) if isinstance(r, str)]
        location = str(body.get("location") or "Any")
        portals_searched = validate_portals(body.get("portalsSearched") or list(ALL_PORTALS))
        grounding_sources = body.get("groundingSources") if isinstance(body.get("groundingSources"), list) else []

        t3b = time.monotonic()

        def scrape_one(item: dict[str, Any]) -> dict[str, Any]:
            oid = str(item.get("id") or "")
            cached = _SEARCH_PREVIEW_CACHE.get(oid) or {}
            fallback_desc = (
                cached.get("jobDescription")
                or str(item.get("previewSnippet") or "")
                or f"{item.get('role', '')} at {item.get('company', '')} ({item.get('location', '')})."
            )
            live = scrape_full_job_description_for_opening(
                {
                    "company": str(item.get("company") or ""),
                    "role": str(item.get("role") or ""),
                    "location": str(item.get("location") or ""),
                    "jobUrl": str(item.get("jobUrl") or ""),
                    "fallbackDescription": fallback_desc,
                }
            )
            out: dict[str, Any] = {
                "id": oid,
                "company": str(item.get("company") or ""),
                "role": str(item.get("role") or ""),
                "portal": str(item.get("portal") or ""),
                "location": str(item.get("location") or ""),
                "jobUrl": str(item.get("jobUrl") or ""),
                "summary": live["summary"] or cached.get("summary") or str(item.get("previewSnippet") or ""),
                "jobDescription": live["jobDescription"],
                "matchedPreferredRole": str(item.get("matchedPreferredRole") or ""),
                "scrapedFullJd": bool(live["scrapedFullJd"]),
                "alreadyInNotion": bool(item.get("alreadyInNotion", False)),
            }
            if item.get("postedHint"):
                out["postedHint"] = item["postedHint"]
            if item.get("existingNotionStatus"):
                out["existingNotionStatus"] = item["existingNotionStatus"]
            return out

        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            scraped_jobs = list(pool.map(scrape_one, [o for o in openings if isinstance(o, dict)]))

        d3b = _ms_since(t3b)
        full_count = sum(1 for j in scraped_jobs if j.get("scrapedFullJd"))

        scrape_result = {
            "query": ", ".join(preferred_roles),
            "preferredRoles": preferred_roles,
            "location": location,
            "portalsSearched": portals_searched,
            "jobs": scraped_jobs,
            "groundingSources": grounding_sources,
        }
        step = {
            "id": "step_portal_scrape",
            "stepNumber": 3,
            "title": "Preferred Role Search & Portal Scraping",
            "server": "Playwright MCP + Search",
            "toolName": "search-preferred-roles + scrape-openings",
            "status": "awaiting_decision",
            "durationMs": d3b,
            "timestamp": utc_now_iso(),
            "summary": f"Scraped full job data for {len(scraped_jobs)} searched opening(s) ({full_count} full live JD extracted). Choose an opening to score ATS fit.",
            "inputPayload": {
                "preferredRoles": preferred_roles,
                "selectedOpeningsCount": len(openings),
            },
            "outputPayload": {
                "phase": "scraped_openings_ready",
                "scrapedOpenings": len(scraped_jobs),
                "fullJdScrapedCount": full_count,
            },
        }
        self._send_json(
            HTTPStatus.OK,
            {"stage": "portal_results_ready", "scrapeResult": scrape_result, "step": step},
        )

    def _handle_scrape_portals(self, body: Any) -> None:
        if not isinstance(body, dict):
            raise ValidationError("Expected JSON object.")
        query = str(body.get("query") or "").strip()
        if len(query) < 2 or len(query) > 200:
            raise ValidationError("Enter a target job role or keywords (2-200 chars).")
        location = str(body.get("location") or "").strip()[:150]
        portals = validate_portals(body.get("portals"))
        min_threshold = float(body.get("minMatchThreshold", 65))
        forced_resume_id = body.get("forcedResumeId") if isinstance(body.get("forcedResumeId"), str) else None

        resumes = load_resumes()
        if not resumes:
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {
                    "error": "No resume profile found. Import your PDF resume or create and save a new profile first."
                },
            )
            return

        trace: list[dict[str, Any]] = []
        t1 = time.monotonic()
        tracked = list_applications()
        d1 = _ms_since(t1)
        store_label = "Notion Job Applications" if tracked["mode"] == "notion_live" else "Local Staging"
        trace.append(
            {
                "id": "step_dedup",
                "stepNumber": 1,
                "title": "Deduplication Check",
                "server": "Notion MCP",
                "toolName": "notion-search",
                "status": "completed",
                "durationMs": d1,
                "timestamp": utc_now_iso(),
                "summary": f"Indexed {len(tracked['applications'])} tracked application(s) from {store_label} for cross-portal duplicate filtering.",
                "inputPayload": {"query": query, "store": tracked["mode"]},
                "outputPayload": {"indexedApplications": len(tracked["applications"]), "source": tracked["mode"]},
            }
        )

        t2 = time.monotonic()
        forced = next((r for r in resumes if r.get("id") == forced_resume_id), None) if forced_resume_id else None
        if forced or len(resumes) == 1:
            picked = forced or resumes[0]
            selection = {
                "selectedResumeId": picked["id"],
                "selectedResumeName": picked.get("name", ""),
                "targetTrack": picked.get("targetTrack", ""),
                "selectionRationale": f'Using "{picked.get("name", "")}" for multi-portal job search.',
                "rankedCandidates": [
                    {
                        "resumeId": r["id"],
                        "resumeName": r.get("name", ""),
                        "targetTrack": r.get("targetTrack", ""),
                        "relevanceScore": 95 if r["id"] == picked["id"] else 50,
                        "reason": "Active base resume profile." if r["id"] == picked["id"] else "Alternative profile.",
                    }
                    for r in resumes
                ],
            }
        else:
            try:
                selection = select_best_base_resume(
                    {
                        "company": "Multi-Portal Search",
                        "role": query,
                        "jobUrl": "",
                        "location": location,
                        "jobDescription": f"Target role search across {', '.join(portals)}: {query}. Location: {location or 'Any'}.",
                        "minMatchThreshold": min_threshold,
                    },
                    resumes,
                )
            except Exception:
                selection = select_base_resume_deterministic(query, resumes)
        d2 = _ms_since(t2)
        chosen_resume = next((r for r in resumes if r["id"] == selection["selectedResumeId"]), resumes[0])

        trace.append(
            {
                "id": "step_resume_select",
                "stepNumber": 2,
                "title": "Resume Library Selection",
                "server": "Gemini 4 Flash",
                "toolName": "select-base-resume",
                "status": "completed",
                "durationMs": d2,
                "timestamp": utc_now_iso(),
                "summary": f'Selected "{chosen_resume.get("name", "")}" ({chosen_resume.get("targetTrack", "")}) as target profile for portal discovery.',
                "inputPayload": {"query": query, "libraryCount": len(resumes), "forcedResumeId": forced_resume_id or None},
                "outputPayload": {
                    "selectedResumeId": selection["selectedResumeId"],
                    "selectedResumeName": selection["selectedResumeName"],
                    "rankedCandidates": selection["rankedCandidates"],
                },
            }
        )

        t3 = time.monotonic()
        direct_res: dict[str, Any] | None = None
        gemini_res: dict[str, Any] | None = None
        gemini_err: Exception | None = None
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            f_dir = pool.submit(
                scrape_live_public_portals,
                query=query,
                location=location,
                portals=portals,
                resume_context=chosen_resume,
                max_results=8,
            )
            f_gem = pool.submit(
                scrape_jobs_across_portals,
                query=query,
                location=location,
                portals=portals,
                resume_context=chosen_resume,
                max_results=6,
            )
            try:
                direct_res = f_dir.result()
            except Exception:
                direct_res = None
            try:
                gemini_res = f_gem.result()
            except Exception as exc:
                gemini_err = exc
        d3 = _ms_since(t3)

        merged_raw: list[dict[str, Any]] = []
        seen_keys: set[str] = set()
        sources_map: dict[str, dict[str, str]] = {}

        if gemini_res:
            for item in gemini_res.get("jobs") or []:
                key = f"{_norm_match_key(item['company'])}::{_norm_match_key(item['role'])}"
                if key not in seen_keys:
                    seen_keys.add(key)
                    merged_raw.append(item)
            for src in gemini_res.get("groundingSources") or []:
                if src.get("uri") and src["uri"] not in sources_map:
                    sources_map[src["uri"]] = src

        if direct_res:
            for item in direct_res.get("jobs") or []:
                key = f"{_norm_match_key(item['company'])}::{_norm_match_key(item['role'])}"
                if key not in seen_keys:
                    seen_keys.add(key)
                    merged_raw.append(item)
                    if len(merged_raw) >= 10:
                        break
            for src in direct_res.get("groundingSources") or []:
                if src.get("uri") and src["uri"] not in sources_map:
                    sources_map[src["uri"]] = src

        if not merged_raw and gemini_err is not None:
            raise gemini_err

        loc_kw = parse_location_filters(location)
        loc_filtered = [j for j in merged_raw if matches_location_filter(j.get("location", ""), loc_kw)] if loc_kw else merged_raw
        final_jobs = (loc_filtered if loc_filtered else merged_raw)[:10]

        annotated: list[dict[str, Any]] = []
        for op in final_jobs:
            comp_key = _norm_match_key(op["company"])
            role_key = _norm_match_key(op["role"])
            existing = next(
                (
                    app
                    for app in tracked["applications"]
                    if comp_key
                    and _norm_match_key(app.get("company", ""))
                    and (comp_key in _norm_match_key(app.get("company", "")) or _norm_match_key(app.get("company", "")) in comp_key)
                    and role_key
                    and _norm_match_key(app.get("role", ""))
                    and (role_key in _norm_match_key(app.get("role", "")) or _norm_match_key(app.get("role", "")) in role_key)
                ),
                None,
            )
            entry = {**op, "alreadyInNotion": bool(existing)}
            if existing and existing.get("status"):
                entry["existingNotionStatus"] = existing["status"]
            annotated.append(entry)

        unique_portals = list(dict.fromkeys(j["portal"] for j in annotated))
        dup_count = sum(1 for j in annotated if j["alreadyInNotion"])

        trace.append(
            {
                "id": "step_portal_scrape",
                "stepNumber": 3,
                "title": "Multi-Portal Job Scraping",
                "server": "Playwright MCP + Search",
                "toolName": "scrape-job-portals",
                "status": "awaiting_decision",
                "durationMs": d3,
                "timestamp": utc_now_iso(),
                "summary": f"Scraped {len(annotated)} live opening(s) across {len(unique_portals) or len(portals)} portal(s) ({dup_count} already tracked in Notion).",
                "inputPayload": {"query": query, "location": location, "portals": portals},
                "outputPayload": {
                    "totalOpenings": len(annotated),
                    "portalsHit": unique_portals,
                    "duplicatesFlagged": dup_count,
                    "groundingSourcesCount": len(sources_map),
                },
            }
        )

        self._send_json(
            HTTPStatus.OK,
            {
                "stage": "portal_results_ready",
                "selection": selection,
                "selectedResume": chosen_resume,
                "scrapeResult": {
                    "query": query,
                    "location": location,
                    "portalsSearched": portals,
                    "jobs": annotated,
                    "groundingSources": list(sources_map.values()),
                },
                "trace": trace,
            },
        )

    def _handle_evaluate(self, body: Any) -> None:
        if not isinstance(body, dict):
            raise ValidationError("Expected JSON object.")
        job = validate_job_input(body.get("job"))
        override_duplicate = bool(body.get("overrideDuplicate", False))
        forced_resume_id = body.get("forcedResumeId") if isinstance(body.get("forcedResumeId"), str) else None
        source_portal = body.get("sourcePortal") if isinstance(body.get("sourcePortal"), str) else None

        resumes = load_resumes()
        if not resumes:
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {
                    "error": "No resume profile found. Import your PDF resume or create and save a new profile before evaluating a role."
                },
            )
            return

        trace: list[dict[str, Any]] = []

        # Step 1: Notion MCP Deduplication
        t1 = time.monotonic()
        dedup = notion_search_duplicate(job["company"], job["role"])
        d1 = _ms_since(t1)
        store_label = "Notion Job Applications" if dedup["source"] == "notion_live" else "Local Staging"
        trace.append(
            {
                "id": "step_dedup",
                "stepNumber": 1,
                "title": "Deduplication Check",
                "server": "Notion MCP",
                "toolName": "notion-search",
                "status": "duplicate_found" if (dedup["isDuplicate"] and not override_duplicate) else "completed",
                "durationMs": d1,
                "timestamp": utc_now_iso(),
                "summary": (
                    f"Found {len(dedup['matches'])} matching application(s) for {job['company']} — {job['role']}."
                    if dedup["isDuplicate"]
                    else f"No prior application found in {store_label}."
                ),
                "inputPayload": {"company": job["company"], "role": job["role"], "store": dedup["source"]},
                "outputPayload": {"isDuplicate": dedup["isDuplicate"], "matches": dedup["matches"]},
            }
        )

        if dedup["isDuplicate"] and not override_duplicate:
            self._send_json(HTTPStatus.OK, {"stage": "duplicate_blocked", "dedup": dedup, "trace": trace})
            return

        # Step 2: Resume Library Selection
        t2 = time.monotonic()
        forced = next((r for r in resumes if r.get("id") == forced_resume_id), None) if forced_resume_id else None
        if forced or len(resumes) == 1:
            picked = forced or resumes[0]
            selection = {
                "selectedResumeId": picked["id"],
                "selectedResumeName": picked.get("name", ""),
                "targetTrack": picked.get("targetTrack", ""),
                "selectionRationale": (
                    f'Using your selected resume "{picked.get("name", "")}" ({picked.get("fullName", "")}) from Resume Library.'
                    if forced
                    else f'Using "{picked.get("name", "")}" (only profile in Resume Library).'
                ),
                "rankedCandidates": [
                    {
                        "resumeId": r["id"],
                        "resumeName": r.get("name", ""),
                        "targetTrack": r.get("targetTrack", ""),
                        "relevanceScore": 100 if r["id"] == picked["id"] else 50,
                        "reason": (
                            "Explicitly selected by user for live pipeline evaluation."
                            if r["id"] == picked["id"]
                            else "Alternative profile in Resume Library."
                        ),
                    }
                    for r in resumes
                ],
            }
        else:
            try:
                selection = select_best_base_resume(job, resumes)
            except Exception:
                selection = select_base_resume_deterministic(
                    f"{job['role']} {job['jobDescription'][:400]}", resumes
                )
        d2 = _ms_since(t2)
        chosen_resume = next((r for r in resumes if r["id"] == selection["selectedResumeId"]), resumes[0])

        trace.append(
            {
                "id": "step_resume_select",
                "stepNumber": 2,
                "title": "Resume Library Selection",
                "server": "Gemini 4 Flash",
                "toolName": "select-base-resume",
                "status": "completed",
                "durationMs": d2,
                "timestamp": utc_now_iso(),
                "summary": f'Selected "{chosen_resume.get("name", "")}" ({chosen_resume.get("targetTrack", "")}) out of {len(resumes)} JSON resumes.',
                "inputPayload": {
                    "role": job["role"],
                    "company": job["company"],
                    "libraryCount": len(resumes),
                    "forcedResumeId": forced_resume_id or None,
                },
                "outputPayload": {
                    "selectedResumeId": selection["selectedResumeId"],
                    "selectedResumeName": selection["selectedResumeName"],
                    "rankedCandidates": selection["rankedCandidates"],
                },
            }
        )

        # Step 3: Portal Source record
        trace.append(
            {
                "id": "step_portal_scrape",
                "stepNumber": 3,
                "title": "Multi-Portal Job Scraping",
                "server": "Playwright MCP + Search",
                "toolName": "scrape-job-portals",
                "status": "completed",
                "durationMs": 18,
                "timestamp": utc_now_iso(),
                "summary": (
                    f"Selected live opening from {source_portal}: {job['role']} at {job['company']}."
                    if source_portal
                    else f"Using directly provided Job URL / JD for {job['company']} ({job['role']})."
                ),
                "inputPayload": {
                    "mode": "selected_from_portal_scrape" if source_portal else "direct_jd_input",
                    "portal": source_portal or "Direct Input",
                    "jobUrl": job.get("jobUrl") or None,
                },
                "outputPayload": {
                    "company": job["company"],
                    "role": job["role"],
                    "descriptionChars": len(job["jobDescription"]),
                },
            }
        )

        # Step 4: Match Score
        t4 = time.monotonic()
        match_score = score_job_match(job, chosen_resume)
        d4 = _ms_since(t4)
        trace.append(
            {
                "id": "step_match_score",
                "stepNumber": 4,
                "title": "Job Match Scoring & Gap Analysis",
                "server": "Gemini 4 Flash",
                "toolName": "score-job-match",
                "status": "awaiting_decision",
                "durationMs": d4,
                "timestamp": utc_now_iso(),
                "summary": f"Scored {match_score['matchScore']}% (threshold {match_score['threshold']}%) with {len(match_score['gapSkills'])} gap skill(s). Ready for Proceed / Skip decision.",
                "inputPayload": {"baseResumeId": chosen_resume["id"], "threshold": match_score["threshold"]},
                "outputPayload": {
                    "matchScore": match_score["matchScore"],
                    "recommendation": match_score["recommendation"],
                    "meetsThreshold": match_score["meetsThreshold"],
                    "gapSkills": match_score["gapSkills"],
                },
            }
        )

        self._send_json(
            HTTPStatus.OK,
            {
                "stage": "awaiting_match_decision",
                "dedup": dedup,
                "selection": selection,
                "selectedResume": chosen_resume,
                "matchScore": match_score,
                "trace": trace,
            },
        )

    def _handle_tailor(self, body: Any) -> None:
        if not isinstance(body, dict):
            raise ValidationError("Expected JSON object.")
        job = validate_job_input(body.get("job"))
        selected_id = body.get("selectedResumeId")
        if not isinstance(selected_id, str) or not selected_id.strip():
            raise ValidationError("selectedResumeId: required")
        match_score = body.get("matchScore")
        if not isinstance(match_score, dict):
            raise ValidationError("matchScore: required")

        resumes = load_resumes()
        base_resume = next((r for r in resumes if r.get("id") == selected_id), None)
        if not base_resume:
            self._send_json(
                HTTPStatus.NOT_FOUND,
                {"error": "Selected base resume was not found in the Resume Library."},
            )
            return

        t5 = time.monotonic()
        tailored = tailor_resume_ats(job, base_resume, match_score)
        pdf_bytes = generate_tailored_resume_pdf(base_resume, tailored)
        pdf_saved_path = save_tailored_pdf_to_disk(tailored["pdfFilename"], pdf_bytes)
        d5 = _ms_since(t5)

        t6 = time.monotonic()
        saved_answers = load_candidate_answers()
        playwright_plan = build_playwright_mcp_plan(job, base_resume, tailored, saved_answers)
        d6 = max(12, _ms_since(t6))

        missing_count = len(playwright_plan["missingRequiredFields"])
        required_total = sum(1 for f in playwright_plan["fields"] if f.get("required"))
        total_bullets = sum(len(e.get("bullets") or []) for e in (tailored.get("tailoredExperience") or []))

        steps = [
            {
                "id": "step_ats_tailor",
                "stepNumber": 5,
                "title": "ATS Tailoring & PDF Preparation",
                "server": "Gemini 4 Flash (Deep)",
                "toolName": "tailor-resume-ats + build-pdf",
                "status": "completed",
                "durationMs": d5,
                "timestamp": utc_now_iso(),
                "summary": f'Tailored {total_bullets} bullets from "{base_resume.get("name", "")}" and saved {pdf_saved_path}.',
                "inputPayload": {
                    "model": "gemini-4-hydrogen",
                    "thinkingLevel": "HIGH",
                    "baseResumeId": base_resume["id"],
                    "antiHallucinationGuard": True,
                },
                "outputPayload": {
                    "matchedKeywords": tailored["matchedKeywords"],
                    "pdfFilename": tailored["pdfFilename"],
                    "pdfSavedPath": pdf_saved_path,
                    "screeningQuestionCount": len(tailored["screeningAnswers"]),
                },
            },
            {
                "id": "step_playwright_gate",
                "stepNumber": 6,
                "title": "Application Form Check & Submission",
                "server": "Playwright MCP",
                "toolName": "browser_snapshot + browser_fill_form",
                "status": "awaiting_decision" if missing_count > 0 else "paused_for_approval",
                "durationMs": d6,
                "timestamp": utc_now_iso(),
                "summary": (
                    f"Inspected {len(playwright_plan['fields'])} {playwright_plan['portalType']} field(s). Missing {missing_count} required detail(s) — requesting user input before applying & storing in Notion."
                    if missing_count > 0
                    else f"All {required_total} required {playwright_plan['portalType']} field(s) auto-filled from your tailored resume & saved profile. Ready to apply and store in Notion."
                ),
                "inputPayload": {
                    "portalType": playwright_plan["portalType"],
                    "targetUrl": playwright_plan["targetUrl"],
                    "pdfAttachment": pdf_saved_path,
                    "liveFormInspected": playwright_plan["liveFormInspected"],
                },
                "outputPayload": {
                    "readyToAutoApply": playwright_plan["readyToAutoApply"],
                    "missingRequiredFields": [f["label"] for f in playwright_plan["missingRequiredFields"]],
                    "actions": playwright_plan["actions"],
                },
            },
        ]

        self._send_json(
            HTTPStatus.OK,
            {"tailored": tailored, "playwrightPlan": playwright_plan, "steps": steps},
        )

    def _handle_apply_and_log(self, body: Any) -> None:
        if not isinstance(body, dict):
            raise ValidationError("Expected JSON object.")
        job = validate_job_input(body.get("job"))
        selected_id = body.get("selectedResumeId")
        if not isinstance(selected_id, str) or not selected_id.strip():
            raise ValidationError("selectedResumeId: required")
        match_score = float(body.get("matchScore", 0))
        if match_score < 0 or match_score > 100:
            raise ValidationError("matchScore: must be between 0 and 100")
        gap_skills = [str(g) for g in (body.get("gapSkills") or []) if isinstance(g, str)]
        tailored = body.get("tailored")
        if not isinstance(tailored, dict):
            raise ValidationError("tailored: required")
        fields = validate_playwright_fields(body.get("fields"))
        remember_answers = bool(body.get("rememberAnswers", True))
        final_status = str(body.get("finalStatus") or "Applied")
        if final_status not in ("Applied", "Draft"):
            raise ValidationError("finalStatus: must be Applied or Draft")

        resumes = load_resumes()
        resume_idx = next((i for i, r in enumerate(resumes) if r.get("id") == selected_id), -1)
        if resume_idx == -1:
            self._send_json(
                HTTPStatus.NOT_FOUND,
                {"error": "Selected base resume was not found in the Resume Library."},
            )
            return

        base_resume = resumes[resume_idx]
        if final_status == "Applied":
            missing_req = [f for f in fields if f.get("required") and not str(f.get("value") or "").strip()]
            if missing_req:
                labels = [f["label"] for f in missing_req]
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {
                        "error": f"Please provide all required application details before applying: {', '.join(labels)}",
                        "missingFields": labels,
                    },
                )
                return

        if remember_answers:
            updates: dict[str, str] = {}
            for f in fields:
                if f.get("fieldType") == "file":
                    continue
                val = str(f.get("value") or "").strip()
                pk = f.get("profileKey")
                if isinstance(pk, str) and pk and val:
                    updates[pk] = val
            if updates:
                save_candidate_answers(updates)

            changed = False
            updated_resume = dict(base_resume)
            for field_key in ("email", "phone", "location", "linkedinUrl", "githubUrl"):
                if not str(updated_resume.get(field_key) or "").strip() and updates.get(field_key):
                    updated_resume[field_key] = updates[field_key]
                    changed = True
            if changed:
                updated_resume["updatedAt"] = utc_now_iso()
                resumes[resume_idx] = updated_resume
                save_resumes(resumes)

        t6 = time.monotonic()
        active_resume = resumes[resume_idx]
        safe_filename = str(tailored.get("pdfFilename") or "").strip() or build_safe_pdf_filename(
            active_resume.get("fullName", ""), job["company"], job["role"]
        )
        pdf_bytes = generate_tailored_resume_pdf(active_resume, tailored)
        pdf_saved_path = save_tailored_pdf_to_disk(safe_filename, pdf_bytes)

        execution = execute_playwright_application_submission(
            job=job, fields=fields, pdf_saved_path=pdf_saved_path
        )
        d6 = max(15, _ms_since(t6))

        step6 = {
            "id": "step_playwright_gate",
            "stepNumber": 6,
            "title": "Application Form Check & Submission",
            "server": "Playwright MCP",
            "toolName": "browser_fill_form + browser_click_submit",
            "status": "completed",
            "durationMs": d6,
            "timestamp": execution["appliedAt"],
            "summary": f"Submitted {execution['filledFieldsCount']} verified field(s) & attached {execution['pdfSavedPath']} for {execution['portalType']}.",
            "inputPayload": {
                "portalType": execution["portalType"],
                "targetUrl": execution["targetUrl"],
                "pdfSavedPath": execution["pdfSavedPath"],
            },
            "outputPayload": {
                "filledFieldsCount": execution["filledFieldsCount"],
                "submissionMode": execution["submissionMode"],
                "executionSteps": execution["executionSteps"],
            },
        }

        all_bullets: list[str] = []
        for exp in tailored.get("tailoredExperience") or []:
            if not isinstance(exp, dict):
                continue
            comp = exp.get("company", "")
            for b in exp.get("bullets") or []:
                if isinstance(b, dict) and b.get("tailored"):
                    all_bullets.append(f"[{comp}] {b['tailored']}")

        base_resume_name = str(tailored.get("baseResumeName") or active_resume.get("name") or "")
        body_sections = [
            "## Application Overview",
            f"- Base Resume Used: {base_resume_name}",
            f"- Match Score: {int(round(match_score))}%",
            f"- Portal: {execution['portalType']}",
            f"- Generated PDF: {execution['pdfSavedPath']}",
            f"- Applied At: {execution['appliedAt']}",
            "",
            "## Submitted Application & Screening Answers",
            *[f"- {sf['label']}: {sf['value']}" for sf in execution["submittedFields"]],
            "",
            "## Gap Skills Identified",
            *([f"- {g}" for g in gap_skills] if gap_skills else ["- None flagged"]),
            "",
            "## Tailored Summary",
            str(tailored.get("tailoredSummary") or "N/A"),
            "",
            "## Tailored Experience Bullets",
            *([f"- {b}" for b in all_bullets] if all_bullets else ["- No bullets recorded"]),
            "",
            "## Cover Note",
            str(tailored.get("coverNote") or "N/A"),
        ]
        page_body_md = "\n".join(body_sections)

        t7 = time.monotonic()
        record = notion_create_application_page(
            {
                "role": job["role"],
                "company": job["company"],
                "baseResumeName": base_resume_name,
                "status": final_status,
                "matchScore": match_score,
                "jobUrl": job.get("jobUrl", ""),
                "pdfPath": execution["pdfSavedPath"],
                "gapSkills": gap_skills,
                "tailoredSummary": str(tailored.get("tailoredSummary") or ""),
                "pageBodyMarkdown": page_body_md,
            }
        )
        d7 = _ms_since(t7)

        step7 = {
            "id": "step_notion_log",
            "stepNumber": 7,
            "title": "Automated Notion Logging",
            "server": "Notion MCP",
            "toolName": "notion-create-pages",
            "status": "completed",
            "durationMs": d7,
            "timestamp": utc_now_iso(),
            "summary": (
                f"Stored application in live Notion database ({record['id']}) with submitted answers & tailored resume bullets."
                if record.get("source") == "notion_live"
                else f"Saved to Local Staging ({record['id']}). Configure NOTION_TOKEN & NOTION_DATABASE_ID in Settings > Secrets for live Notion sync."
            ),
            "inputPayload": {
                "role": job["role"],
                "company": job["company"],
                "status": final_status,
                "matchScore": match_score,
                "pdfPath": execution["pdfSavedPath"],
            },
            "outputPayload": {
                "pageId": record["id"],
                "source": record.get("source"),
                "notionUrl": record.get("notionUrl") or None,
            },
        }

        self._send_json(
            HTTPStatus.CREATED,
            {"execution": execution, "application": record, "steps": [step6, step7]},
        )

    def _handle_generate_pdf(self, body: Any) -> None:
        if not isinstance(body, dict):
            raise ValidationError("Expected JSON object.")
        base_id = str(body.get("baseResumeId") or "").strip()
        company = str(body.get("company") or "").strip()
        role = str(body.get("role") or "").strip()
        tailored = body.get("tailored") or {}
        if not base_id or not company or not role:
            raise ValidationError("baseResumeId, company, and role are required.")
        resumes = load_resumes()
        base_resume = next((r for r in resumes if r.get("id") == base_id), None)
        if not base_resume:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Base resume not found."})
            return

        pdf_bytes = generate_tailored_resume_pdf(base_resume, tailored if isinstance(tailored, dict) else {})
        safe_filename = build_safe_pdf_filename(base_resume.get("fullName", ""), company, role)
        self._send_bytes(
            HTTPStatus.OK,
            pdf_bytes,
            "application/pdf",
            extra_headers={"Content-Disposition": f'attachment; filename="{safe_filename}"'},
        )

    def _handle_approve_log(self, body: Any) -> None:
        if not isinstance(body, dict):
            raise ValidationError("Expected JSON object.")
        role = str(body.get("role") or "").strip()
        company = str(body.get("company") or "").strip()
        base_resume_name = str(body.get("baseResumeName") or "").strip()
        if not role or not company or not base_resume_name:
            raise ValidationError("role, company, and baseResumeName are required.")
        status = str(body.get("status") or "Applied")
        if status not in VALID_STATUSES:
            raise ValidationError(f"status: must be one of {', '.join(VALID_STATUSES)}")
        match_score = float(body.get("matchScore", 0))
        job_url = str(body.get("jobUrl") or "")
        pdf_path = str(body.get("pdfPath") or "")
        gap_skills = [str(g) for g in (body.get("gapSkills") or []) if isinstance(g, str)]
        tailored_summary = str(body.get("tailoredSummary") or "")
        tailored_bullets = [str(b) for b in (body.get("tailoredBullets") or []) if isinstance(b, str)]
        cover_note = str(body.get("coverNote") or "")

        body_sections = [
            "## Application Overview",
            f"- Base Resume Used: {base_resume_name}",
            f"- Match Score: {int(round(match_score))}%",
            f"- Generated PDF: {pdf_path or 'N/A'}",
            "",
            "## Gap Skills Identified",
            *([f"- {g}" for g in gap_skills] if gap_skills else ["- None flagged"]),
            "",
            "## Tailored Summary",
            tailored_summary or "N/A",
            "",
            "## Tailored Experience Bullets",
            *([f"- {b}" for b in tailored_bullets] if tailored_bullets else ["- No bullets recorded"]),
            "",
            "## Cover Note",
            cover_note or "N/A",
        ]
        page_body_md = "\n".join(body_sections)

        t6 = time.monotonic()
        record = notion_create_application_page(
            {
                "role": role,
                "company": company,
                "baseResumeName": base_resume_name,
                "status": status,
                "matchScore": match_score,
                "jobUrl": job_url,
                "pdfPath": pdf_path,
                "gapSkills": gap_skills,
                "tailoredSummary": tailored_summary,
                "pageBodyMarkdown": page_body_md,
            }
        )
        d6 = _ms_since(t6)

        step = {
            "id": "step_notion_log",
            "stepNumber": 7,
            "title": "Automated Notion Logging",
            "server": "Notion MCP",
            "toolName": "notion-create-pages",
            "status": "completed",
            "durationMs": d6,
            "timestamp": utc_now_iso(),
            "summary": (
                f"Created Notion page ({record['id']}) with structured properties and tailored markdown body."
                if record.get("source") == "notion_live"
                else f"Saved to Local Staging ({record['id']}). Configure NOTION_TOKEN & NOTION_DATABASE_ID in Settings > Secrets for live Notion sync."
            ),
            "inputPayload": {
                "role": role,
                "company": company,
                "status": status,
                "matchScore": match_score,
                "pdfPath": pdf_path,
            },
            "outputPayload": {
                "pageId": record["id"],
                "source": record.get("source"),
                "notionUrl": record.get("notionUrl") or None,
            },
        }
        self._send_json(HTTPStatus.CREATED, {"application": record, "step": step})


def run_server(host: str = "127.0.0.1", port: int = 8000) -> None:
    load_dotenv()
    server = ThreadingHTTPServer((host, port), CadenceRequestHandler)
    print(f"Cadence Python Backend running on http://{host}:{port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    listen_host = os.environ.get("PYTHON_BACKEND_HOST", "127.0.0.1")
    listen_port = int(os.environ.get("PYTHON_BACKEND_PORT", os.environ.get("PORT", "8000")))
    run_server(listen_host, listen_port)
