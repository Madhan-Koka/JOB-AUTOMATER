"""Cadence Python Model Context Protocol (MCP) JSON-RPC 2.0 stdio server.

Allows MCP-compatible clients (Gemini CLI, Cursor, VS Code, Claude Desktop) to invoke
Cadence's Resume Library, Preferred-Role Search, Portal Scraper, Match Scorer, ATS Tailor,
and Notion Job Tracker tools directly over stdio without third-party dependencies.

Run:
    python3 -m backend.mcp_server
    # or:
    python3 agent.py mcp
"""

from __future__ import annotations

import json
import sys
from typing import Any

from backend.gemini_service import (
    score_job_match,
    select_best_base_resume,
    tailor_resume_ats,
)
from backend.notion_mcp import (
    get_notion_status,
    list_applications,
    notion_create_application_page,
    notion_search_duplicate,
    notion_update_application_status,
)
from backend.pdf_generator import build_safe_pdf_filename, generate_tailored_resume_pdf
from backend.portal_scraper import (
    match_best_preferred_role,
    scrape_full_job_description_for_opening,
    scrape_live_public_portals,
)
from backend.storage import load_dotenv, load_resumes, save_tailored_pdf_to_disk

PROTOCOL_VERSION = "2024-11-05"
SERVER_INFO = {
    "name": "cadence-python-mcp",
    "version": "2.0.0",
}

TOOL_DEFINITIONS: list[dict[str, Any]] = [
    {
        "name": "list_resume_profiles",
        "description": "Return all candidate base resume profiles stored in the local JSON Resume Library.",
        "inputSchema": {
            "type": "object",
            "properties": {},
            "additionalProperties": False,
        },
    },
    {
        "name": "search_preferred_roles",
        "description": "Step 3A: Search live job portals (Greenhouse, Ashby, Lever, Remotive, Arbeitnow) for the candidate's preferred roles and optional location.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "preferredRoles": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Preferred job role titles to search for.",
                },
                "location": {
                    "type": "string",
                    "description": "Optional city, region, or 'Remote' location filter.",
                },
                "portals": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Job portals to query (Greenhouse, Ashby, Lever, LinkedIn, Indeed, Naukri, Wellfound).",
                },
                "maxResults": {
                    "type": "integer",
                    "description": "Maximum openings to return (4-12).",
                },
            },
            "required": ["preferredRoles"],
        },
    },
    {
        "name": "scrape_job_opening",
        "description": "Step 3B: Scrape the full live job description from a previously searched opening URL.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "company": {"type": "string"},
                "role": {"type": "string"},
                "location": {"type": "string"},
                "jobUrl": {"type": "string"},
                "fallbackDescription": {"type": "string"},
            },
            "required": ["company", "role", "jobUrl"],
        },
    },
    {
        "name": "score_job_fit",
        "description": "Step 4: Evaluate 0-100 ATS match percentage and Gap Skills against a base resume before tailoring.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "company": {"type": "string"},
                "role": {"type": "string"},
                "jobDescription": {"type": "string"},
                "resumeId": {
                    "type": "string",
                    "description": "Optional base resume ID; auto-selects best resume if omitted.",
                },
                "minMatchThreshold": {"type": "number"},
            },
            "required": ["company", "role", "jobDescription"],
        },
    },
    {
        "name": "tailor_resume_and_build_pdf",
        "description": "Step 5: Generate anti-hallucination ATS tailored resume bullets and build a local PDF in ./output/.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "company": {"type": "string"},
                "role": {"type": "string"},
                "jobDescription": {"type": "string"},
                "resumeId": {"type": "string"},
            },
            "required": ["company", "role", "jobDescription"],
        },
    },
    {
        "name": "notion_check_duplicate",
        "description": "Step 1: Check whether an application for Company + Role already exists in the scoped Notion database.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "company": {"type": "string"},
                "role": {"type": "string"},
            },
            "required": ["company", "role"],
        },
    },
    {
        "name": "notion_list_applications",
        "description": "List all tracked job applications from the connected Notion database or local staging store.",
        "inputSchema": {
            "type": "object",
            "properties": {},
            "additionalProperties": False,
        },
    },
    {
        "name": "notion_log_application",
        "description": "Step 7: Create a structured Job Application entry with markdown body in the connected Notion database.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "role": {"type": "string"},
                "company": {"type": "string"},
                "baseResumeName": {"type": "string"},
                "status": {"type": "string"},
                "matchScore": {"type": "number"},
                "jobUrl": {"type": "string"},
                "pdfPath": {"type": "string"},
                "pageBodyMarkdown": {"type": "string"},
            },
            "required": ["role", "company", "baseResumeName", "matchScore"],
        },
    },
    {
        "name": "notion_update_status",
        "description": "Update an existing application's lifecycle status in Notion or local staging.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "pageId": {"type": "string"},
                "status": {"type": "string"},
            },
            "required": ["pageId", "status"],
        },
    },
]


def _pick_resume(resumes: list[dict[str, Any]], resume_id: str | None, job: dict[str, Any]) -> dict[str, Any]:
    if not resumes:
        raise ValueError("Resume Library is empty. Import a resume PDF or add a profile first.")
    if resume_id:
        found = next((r for r in resumes if r.get("id") == resume_id), None)
        if not found:
            raise ValueError(f"Resume ID '{resume_id}' not found.")
        return found
    if len(resumes) == 1:
        return resumes[0]
    selection = select_best_base_resume(job, resumes)
    return next((r for r in resumes if r.get("id") == selection["selectedResumeId"]), resumes[0])


def execute_mcp_tool(name: str, arguments: dict[str, Any] | None = None) -> dict[str, Any]:
    """Dispatch a single MCP tool call and return a JSON-serializable result dictionary."""
    args = arguments if isinstance(arguments, dict) else {}

    if name == "list_resume_profiles":
        resumes = load_resumes()
        return {"count": len(resumes), "resumes": resumes}

    if name == "search_preferred_roles":
        resumes = load_resumes()
        if not resumes:
            raise ValueError("No resume profile found. Import a resume PDF or add a profile first.")
        roles = [str(r).strip() for r in (args.get("preferredRoles") or []) if str(r).strip()]
        if not roles:
            raise ValueError("preferredRoles must contain at least one role title.")
        portals = args.get("portals") or ["Greenhouse", "Lever", "Ashby"]
        location = str(args.get("location") or "")
        max_results = int(args.get("maxResults") or 8)
        raw = scrape_live_public_portals(
            query=" ".join(roles),
            location=location,
            portals=[str(p) for p in portals],
            resume_context=resumes[0],
            max_results=max_results,
        )
        openings = []
        for item in raw.get("jobs") or []:
            openings.append(
                {
                    "id": item["id"],
                    "company": item["company"],
                    "role": item["role"],
                    "portal": item["portal"],
                    "location": item["location"],
                    "jobUrl": item["jobUrl"],
                    "matchedPreferredRole": match_best_preferred_role(
                        item["role"], item.get("summary", ""), roles
                    ),
                    "previewSnippet": item.get("summary", "")[:180],
                }
            )
        return {
            "preferredRoles": roles,
            "location": location or "Any",
            "openings": openings,
            "groundingSources": raw.get("groundingSources") or [],
        }

    if name == "scrape_job_opening":
        return scrape_full_job_description_for_opening(
            {
                "company": str(args.get("company") or ""),
                "role": str(args.get("role") or ""),
                "location": str(args.get("location") or ""),
                "jobUrl": str(args.get("jobUrl") or ""),
                "fallbackDescription": str(args.get("fallbackDescription") or ""),
            }
        )

    if name == "score_job_fit":
        resumes = load_resumes()
        job = {
            "company": str(args.get("company") or ""),
            "role": str(args.get("role") or ""),
            "jobUrl": "",
            "location": "",
            "jobDescription": str(args.get("jobDescription") or ""),
            "minMatchThreshold": float(args.get("minMatchThreshold", 65)),
        }
        chosen = _pick_resume(resumes, args.get("resumeId"), job)
        score = score_job_match(job, chosen)
        return {"selectedResume": {"id": chosen["id"], "name": chosen.get("name")}, "matchScore": score}

    if name == "tailor_resume_and_build_pdf":
        resumes = load_resumes()
        job = {
            "company": str(args.get("company") or ""),
            "role": str(args.get("role") or ""),
            "jobUrl": "",
            "location": "",
            "jobDescription": str(args.get("jobDescription") or ""),
            "minMatchThreshold": 65,
        }
        chosen = _pick_resume(resumes, args.get("resumeId"), job)
        match = score_job_match(job, chosen)
        tailored = tailor_resume_ats(job, chosen, match)
        pdf_bytes = generate_tailored_resume_pdf(chosen, tailored)
        filename = build_safe_pdf_filename(chosen.get("fullName", ""), job["company"], job["role"])
        pdf_path = save_tailored_pdf_to_disk(filename, pdf_bytes)
        return {"pdfSavedPath": pdf_path, "matchScore": match, "tailored": tailored}

    if name == "notion_check_duplicate":
        return notion_search_duplicate(str(args.get("company") or ""), str(args.get("role") or ""))

    if name == "notion_list_applications":
        return {"status": get_notion_status(), **list_applications()}

    if name == "notion_log_application":
        return notion_create_application_page(
            {
                "role": str(args.get("role") or ""),
                "company": str(args.get("company") or ""),
                "baseResumeName": str(args.get("baseResumeName") or "Base Resume"),
                "status": str(args.get("status") or "Applied"),
                "matchScore": float(args.get("matchScore", 0)),
                "jobUrl": str(args.get("jobUrl") or ""),
                "pdfPath": str(args.get("pdfPath") or ""),
                "gapSkills": [],
                "tailoredSummary": "",
                "pageBodyMarkdown": str(args.get("pageBodyMarkdown") or ""),
            }
        )

    if name == "notion_update_status":
        return notion_update_application_status(
            str(args.get("pageId") or ""), str(args.get("status") or "Applied")
        )

    raise KeyError(f"Unknown MCP tool: {name}")


def handle_jsonrpc_message(message: dict[str, Any]) -> dict[str, Any] | None:
    """Process a single JSON-RPC 2.0 MCP message and return a response dict (or None for notifications)."""
    req_id = message.get("id")
    method = message.get("method")
    params = message.get("params") if isinstance(message.get("params"), dict) else {}

    if method == "notifications/initialized":
        return None

    if method == "initialize":
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {"tools": {}},
                "serverInfo": SERVER_INFO,
            },
        }

    if method == "ping":
        return {"jsonrpc": "2.0", "id": req_id, "result": {}}

    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOL_DEFINITIONS}}

    if method == "tools/call":
        tool_name = str(params.get("name") or "")
        tool_args = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
        try:
            result = execute_mcp_tool(tool_name, tool_args)
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "content": [
                        {
                            "type": "text",
                            "text": json.dumps(result, indent=2, ensure_ascii=False),
                        }
                    ],
                    "isError": False,
                },
            }
        except Exception as exc:
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "content": [{"type": "text", "text": f"Tool error: {exc}"}],
                    "isError": True,
                },
            }

    if req_id is None:
        return None
    return {
        "jsonrpc": "2.0",
        "id": req_id,
        "error": {"code": -32601, "message": f"Method not found: {method}"},
    }


def serve_stdio() -> None:
    """Run newline-delimited JSON-RPC 2.0 MCP server over stdin/stdout."""
    load_dotenv()
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            err = {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32700, "message": "Parse error"},
            }
            sys.stdout.write(json.dumps(err) + "\n")
            sys.stdout.flush()
            continue

        if not isinstance(msg, dict):
            continue
        response = handle_jsonrpc_message(msg)
        if response is not None:
            sys.stdout.write(json.dumps(response, ensure_ascii=False) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    serve_stdio()
