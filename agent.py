#!/usr/bin/env python3
"""Cadence — Python Multi-MCP Job Application Studio CLI & Server Entrypoint.

Usage:
    python3 agent.py serve --port 3000
    python3 agent.py status
    python3 agent.py resumes
    python3 agent.py search --roles "Frontend Engineer" "Full-Stack Engineer" --location Remote
"""

from __future__ import annotations

import argparse
import json
import sys

from backend.app import run_server
from backend.mcp_server import serve_stdio
from backend.notion_mcp import get_notion_status
from backend.portal_scraper import scrape_live_public_portals
from backend.storage import load_dotenv, load_resumes


def _cmd_serve(args: argparse.Namespace) -> int:
    run_server(host=args.host, port=args.port)
    return 0


def _cmd_mcp(_args: argparse.Namespace) -> int:
    serve_stdio()
    return 0


def _cmd_status(_args: argparse.Namespace) -> int:
    resumes = load_resumes()
    notion = get_notion_status()
    summary = {
        "runtime": "python",
        "pythonVersion": sys.version.split()[0],
        "resumeProfilesCount": len(resumes),
        "notionConnected": notion.get("connected", False),
        "notionMode": notion.get("mode", "local_staging"),
        "notionDatabaseTitle": notion.get("databaseTitle"),
    }
    print(json.dumps(summary, indent=2))
    return 0


def _cmd_resumes(_args: argparse.Namespace) -> int:
    resumes = load_resumes()
    if not resumes:
        print("No resume profiles saved yet. Import a PDF or add a profile in the Resume Library.")
        return 0
    for idx, r in enumerate(resumes, start=1):
        roles = ", ".join(r.get("preferredRoles") or []) or "(none set)"
        print(f"{idx}. {r.get('name')} — {r.get('fullName')} | Preferred Roles: {roles}")
    return 0


def _cmd_search(args: argparse.Namespace) -> int:
    resumes = load_resumes()
    if not resumes:
        print(
            "Error: No resume profile found. Import your PDF resume or create a profile first.",
            file=sys.stderr,
        )
        return 1
    query = " ".join(args.roles)
    portals = args.portals or ["Greenhouse", "Lever", "Ashby"]
    res = scrape_live_public_portals(
        query=query,
        location=args.location or "",
        portals=portals,
        resume_context=resumes[0],
        max_results=args.limit,
    )
    print(json.dumps(res, indent=2))
    return 0


def main(argv: list[str] | None = None) -> int:
    load_dotenv()
    parser = argparse.ArgumentParser(
        prog="cadence",
        description="Cadence — Python Multi-MCP Job Application Studio",
    )
    sub = parser.add_subparsers(dest="command")

    p_serve = sub.add_parser("serve", help="Run the Python HTTP API & web server")
    p_serve.add_argument("--host", default="0.0.0.0", help="Bind host (default: 0.0.0.0)")
    p_serve.add_argument("--port", type=int, default=8000, help="Bind port (default: 8000)")
    p_serve.set_defaults(func=_cmd_serve)

    p_mcp = sub.add_parser("mcp", help="Run the Python JSON-RPC 2.0 MCP stdio server")
    p_mcp.set_defaults(func=_cmd_mcp)

    p_status = sub.add_parser("status", help="Inspect Python runtime, resumes, and Notion status")
    p_status.set_defaults(func=_cmd_status)

    p_resumes = sub.add_parser("resumes", help="List saved JSON resume profiles")
    p_resumes.set_defaults(func=_cmd_resumes)

    p_search = sub.add_parser("search", help="Search live job openings for preferred roles")
    p_search.add_argument("--roles", nargs="+", required=True, help="Preferred role titles to search")
    p_search.add_argument("--location", default="", help="Optional location filter (e.g. Remote)")
    p_search.add_argument("--portals", nargs="*", help="Portals to query (Greenhouse, Lever, Ashby)")
    p_search.add_argument("--limit", type=int, default=8, help="Max results")
    p_search.set_defaults(func=_cmd_search)

    args = parser.parse_args(argv)
    if not hasattr(args, "func"):
        parser.print_help()
        return 0
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
