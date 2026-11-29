"""Concurrent Python multi-portal job search and live full job description scraper."""

from __future__ import annotations

import concurrent.futures
import json
import re
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from typing import Any

GREENHOUSE_BOARDS: list[tuple[str, str]] = [
    ("anthropic", "Anthropic"),
    ("stripe", "Stripe"),
    ("vercel", "Vercel"),
    ("cloudflare", "Cloudflare"),
    ("figma", "Figma"),
    ("databricks", "Databricks"),
    ("scaleai", "Scale AI"),
    ("discord", "Discord"),
    ("coinbase", "Coinbase"),
]

ASHBY_BOARDS: list[tuple[str, str]] = [
    ("notion", "Notion"),
    ("linear", "Linear"),
    ("supabase", "Supabase"),
    ("replit", "Replit"),
    ("perplexity", "Perplexity"),
    ("elevenlabs", "ElevenLabs"),
    ("ramp", "Ramp"),
    ("vanta", "Vanta"),
    ("openai", "OpenAI"),
]

LEVER_BOARDS: list[tuple[str, str]] = [
    ("palantir", "Palantir"),
    ("spotify", "Spotify"),
    ("ro", "Ro"),
]

STOP_WORDS = {
    "the",
    "and",
    "for",
    "with",
    "from",
    "into",
    "that",
    "this",
    "role",
    "jobs",
    "job",
    "openings",
    "looking",
    "seeking",
    "remote",
    "hybrid",
    "onsite",
    "or",
    "in",
    "at",
    "to",
    "of",
    "a",
    "an",
}

LOCATION_ALIASES: dict[str, list[str]] = {
    "remote": ["remote", "worldwide", "anywhere", "distributed", "work from home", "wfh"],
    "hybrid": ["hybrid"],
    "onsite": ["on-site", "onsite", "in-office", "in office"],
    "sf": ["san francisco", "sf", "bay area"],
    "san francisco": ["san francisco", "sf", "bay area"],
    "nyc": ["new york", "nyc", "manhattan", "brooklyn"],
    "new york": ["new york", "nyc", "manhattan", "brooklyn"],
    "us": ["united states", "usa", "u.s.", "us", "north america"],
    "usa": ["united states", "usa", "u.s.", "us", "north america"],
    "united states": ["united states", "usa", "u.s.", "us", "north america"],
    "uk": ["united kingdom", "uk", "london", "england"],
    "united kingdom": ["united kingdom", "uk", "london", "england"],
    "london": ["london", "united kingdom", "uk"],
    "bengaluru": ["bengaluru", "bangalore", "india"],
    "bangalore": ["bengaluru", "bangalore", "india"],
    "india": [
        "india",
        "bengaluru",
        "bangalore",
        "hyderabad",
        "pune",
        "mumbai",
        "delhi",
        "gurgaon",
        "noida",
        "chennai",
    ],
    "hyderabad": ["hyderabad", "india"],
    "mumbai": ["mumbai", "india"],
    "pune": ["pune", "india"],
    "canada": ["canada", "toronto", "vancouver", "montreal"],
    "europe": [
        "europe",
        "emea",
        "germany",
        "berlin",
        "london",
        "uk",
        "france",
        "paris",
        "amsterdam",
        "dublin",
        "ireland",
    ],
    "germany": ["germany", "berlin", "munich", "frankfurt", "hamburg"],
}

MULTI_WORD_LOCATIONS = [
    "san francisco",
    "new york",
    "united states",
    "united kingdom",
    "bay area",
    "los angeles",
    "north america",
    "work from home",
    "in office",
]

IGNORE_LOCATION_WORDS = {"any", "anywhere", "all", "everywhere", "global", "or", "and", "in"}


def tokenize(text: str) -> list[str]:
    cleaned = re.sub(r"[^a-z0-9+#.\s]+", " ", (text or "").lower())
    return [w for w in cleaned.split() if len(w) >= 2 and w not in STOP_WORDS]


def strip_html(raw: str) -> str:
    if not raw:
        return ""
    s = (
        raw.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
        .replace("&quot;", '"')
        .replace("&#39;", "'")
        .replace("&nbsp;", " ")
    )
    s = re.sub(r"<script[\s\S]*?</script>", " ", s, flags=re.IGNORECASE)
    s = re.sub(r"<style[\s\S]*?</style>", " ", s, flags=re.IGNORECASE)
    s = re.sub(r"<[^>]+>", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def format_posted_date(raw: str | int | float | None) -> str:
    if not raw:
        return "Active listing"
    try:
        if isinstance(raw, (int, float)):
            ts = raw / 1000.0 if raw > 1e12 else float(raw)
            dt = datetime.fromtimestamp(ts, tz=timezone.utc)
        else:
            s = str(raw).strip().replace("Z", "+00:00")
            dt = datetime.fromisoformat(s)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
        diff_days = max(0, int((datetime.now(timezone.utc) - dt).total_seconds() // 86400))
        if diff_days == 0:
            return "Updated today"
        if diff_days == 1:
            return "Updated 1d ago"
        if diff_days <= 30:
            return f"Updated {diff_days}d ago"
        return f"Listed {dt.strftime('%Y-%m-%d')}"
    except (ValueError, OSError, OverflowError):
        return "Active listing"


def parse_location_filters(raw_location: str | None) -> list[str]:
    cleaned = (raw_location or "").strip().lower()
    if not cleaned or cleaned in IGNORE_LOCATION_WORDS:
        return []

    terms: list[str] = []
    seen: set[str] = set()

    def add_term(term: str) -> None:
        if term not in seen:
            seen.add(term)
            terms.append(term)

    remaining = cleaned
    for phrase in MULTI_WORD_LOCATIONS:
        if phrase in remaining:
            add_term(phrase)
            for alias in LOCATION_ALIASES.get(phrase, []):
                add_term(alias)
            remaining = remaining.replace(phrase, " ")

    for part in re.split(r"[,/|;\s]+", remaining):
        p = part.strip()
        if len(p) >= 2 and p not in IGNORE_LOCATION_WORDS:
            add_term(p)
            for alias in LOCATION_ALIASES.get(p, []):
                add_term(alias)

    return terms


def matches_location_filter(job_location: str, location_keywords: list[str]) -> bool:
    if not location_keywords:
        return True
    hay = (job_location or "").lower()
    if not hay:
        return False
    for kw in location_keywords:
        if len(kw) <= 3:
            if re.search(rf"(^|[^a-z0-9]){re.escape(kw)}([^a-z0-9]|$)", hay, flags=re.IGNORECASE):
                return True
        elif kw in hay:
            return True
    return False


def _compute_relevance_score(
    title: str,
    location: str,
    body: str,
    query_tokens: list[str],
    location_keywords: list[str],
    resume_tokens: list[str],
) -> int:
    title_l = title.lower()
    loc_l = location.lower()
    body_l = body.lower()[:3500]

    score = 0
    query_hits = 0
    for tok in query_tokens:
        if tok in title_l:
            score += 14
            query_hits += 1
        elif tok in body_l:
            score += 4
            query_hits += 1

    if query_tokens and query_hits == 0:
        return 0

    if location_keywords:
        if matches_location_filter(location, location_keywords):
            score += 32
    elif "remote" in loc_l:
        score += 3

    for r_tok in resume_tokens:
        if r_tok in title_l:
            score += 3
        elif r_tok in body_l:
            score += 1

    return score


def _fetch_json(url: str, timeout_s: float = 4.5) -> Any:
    try:
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": "CadencePythonPortalScraper/2.0",
                "Accept": "application/json",
            },
            method="GET",
        )
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            if resp.status < 200 or resp.status >= 300:
                return None
            return json.loads(resp.read().decode("utf-8", errors="replace"))
    except Exception:
        return None


def _scrape_single_greenhouse_board(
    slug: str,
    company: str,
    query_tokens: list[str],
    location_tokens: list[str],
    resume_tokens: list[str],
) -> list[dict[str, Any]]:
    data = _fetch_json(f"https://boards-api.greenhouse.io/v1/boards/{slug}/jobs", 4.5)
    jobs = data.get("jobs") if isinstance(data, dict) else None
    if not isinstance(jobs, list) or not jobs:
        return []

    prelim = []
    for j in jobs:
        if not isinstance(j, dict):
            continue
        loc = (j.get("location") or {}).get("name") or "Remote / Hybrid"
        title = str(j.get("title") or "")
        s = _compute_relevance_score(title, loc, "", query_tokens, location_tokens, resume_tokens)
        if s > 0:
            prelim.append((s, j, loc))

    prelim.sort(key=lambda x: x[0], reverse=True)
    limit = 4 if location_tokens else 2
    detailed: list[dict[str, Any]] = []

    for _, j, loc in prelim[:limit]:
        detail = _fetch_json(f"https://boards-api.greenhouse.io/v1/boards/{slug}/jobs/{j['id']}", 3.5)
        content = detail.get("content") if isinstance(detail, dict) else None
        clean_desc = (
            strip_html(content)[:3200]
            if content
            else f"{j.get('title', '')} at {company} ({loc}). Active Greenhouse opening."
        )
        summary = f"{clean_desc[:217].strip()}..." if len(clean_desc) > 220 else clean_desc
        final_score = _compute_relevance_score(
            str(j.get("title") or ""), loc, clean_desc, query_tokens, location_tokens, resume_tokens
        )
        detailed.append(
            {
                "score": final_score,
                "sourceTitle": f"{company} Careers (Greenhouse)",
                "sourceUri": f"https://boards.greenhouse.io/{slug}",
                "opening": {
                    "id": f"gh_{slug}_{j['id']}",
                    "company": company,
                    "role": str(j.get("title") or "").strip(),
                    "portal": "Greenhouse",
                    "location": loc,
                    "jobUrl": j.get("absolute_url") or f"https://boards.greenhouse.io/{slug}/jobs/{j['id']}",
                    "postedHint": format_posted_date(j.get("updated_at")),
                    "summary": summary,
                    "jobDescription": clean_desc,
                },
            }
        )
    return detailed


def _scrape_single_ashby_board(
    slug: str,
    company: str,
    query_tokens: list[str],
    location_tokens: list[str],
    resume_tokens: list[str],
) -> list[dict[str, Any]]:
    data = _fetch_json(f"https://api.ashbyhq.com/posting-api/job-board/{slug}", 4.5)
    jobs = data.get("jobs") if isinstance(data, dict) else None
    if not isinstance(jobs, list) or not jobs:
        return []

    scored = []
    for j in jobs:
        if not isinstance(j, dict):
            continue
        loc = j.get("location") or ("Remote" if j.get("isRemote") else "Hybrid")
        raw_body = j.get("descriptionPlain") or (
            strip_html(j.get("descriptionHtml") or "") if j.get("descriptionHtml") else ""
        )
        clean_desc = (
            re.sub(r"\s+", " ", raw_body).strip()[:3200]
            or f"{j.get('title', '')} at {company} ({loc}). Active Ashby job opening."
        )
        score = _compute_relevance_score(
            str(j.get("title") or ""), loc, clean_desc, query_tokens, location_tokens, resume_tokens
        )
        if score > 0:
            scored.append((score, j, loc, clean_desc))

    scored.sort(key=lambda x: x[0], reverse=True)
    limit = 4 if location_tokens else 2
    return [
        {
            "score": score,
            "sourceTitle": f"{company} Jobs (Ashby)",
            "sourceUri": f"https://jobs.ashbyhq.com/{slug}",
            "opening": {
                "id": f"ashby_{slug}_{j['id']}",
                "company": company,
                "role": str(j.get("title") or "").strip(),
                "portal": "Ashby",
                "location": loc,
                "jobUrl": j.get("jobUrl") or f"https://jobs.ashbyhq.com/{slug}/{j['id']}",
                "postedHint": format_posted_date(j.get("publishedAt")),
                "summary": f"{clean_desc[:217].strip()}..." if len(clean_desc) > 220 else clean_desc,
                "jobDescription": clean_desc,
            },
        }
        for score, j, loc, clean_desc in scored[:limit]
    ]


def _scrape_single_lever_board(
    slug: str,
    company: str,
    query_tokens: list[str],
    location_tokens: list[str],
    resume_tokens: list[str],
) -> list[dict[str, Any]]:
    data = _fetch_json(f"https://api.lever.co/v0/postings/{slug}?mode=json", 4.5)
    if not isinstance(data, list) or not data:
        return []

    scored = []
    for j in data:
        if not isinstance(j, dict):
            continue
        cats = j.get("categories") or {}
        loc = cats.get("location") or "Remote / Hybrid"
        list_text = " ".join(
            f"{lst.get('text') or ''}: {strip_html(lst.get('content') or '')}"
            for lst in (j.get("lists") or [])
            if isinstance(lst, dict)
        )
        clean_desc = re.sub(r"\s+", " ", f"{j.get('descriptionPlain') or ''} {list_text}").strip()[:3200]
        score = _compute_relevance_score(
            str(j.get("text") or ""), loc, clean_desc, query_tokens, location_tokens, resume_tokens
        )
        if score > 0:
            scored.append((score, j, loc, clean_desc))

    scored.sort(key=lambda x: x[0], reverse=True)
    limit = 4 if location_tokens else 2
    return [
        {
            "score": score,
            "sourceTitle": f"{company} Postings (Lever)",
            "sourceUri": f"https://jobs.lever.co/{slug}",
            "opening": {
                "id": f"lever_{slug}_{j['id']}",
                "company": company,
                "role": str(j.get("text") or "").strip(),
                "portal": "Lever",
                "location": loc,
                "jobUrl": j.get("hostedUrl") or f"https://jobs.lever.co/{slug}/{j['id']}",
                "postedHint": format_posted_date(j.get("createdAt")),
                "summary": f"{clean_desc[:217].strip()}..." if len(clean_desc) > 220 else clean_desc,
                "jobDescription": (
                    clean_desc
                    if len(clean_desc) >= 60
                    else f"{j.get('text', '')} at {company} ({loc}). Active Lever job posting."
                ),
            },
        }
        for score, j, loc, clean_desc in scored[:limit]
    ]


def _scrape_public_aggregator_feeds(
    query: str,
    query_tokens: list[str],
    location_tokens: list[str],
    resume_tokens: list[str],
) -> list[dict[str, Any]]:
    candidates: list[dict[str, Any]] = []
    primary_term = query_tokens[0] if query_tokens else (query.split()[0] if query.split() else "engineer")

    remotive = _fetch_json(
        f"https://remotive.com/api/remote-jobs?search={urllib.parse.quote(primary_term)}&limit=25", 4.5
    )
    for j in (remotive.get("jobs") or []) if isinstance(remotive, dict) else []:
        if not isinstance(j, dict):
            continue
        loc = j.get("candidate_required_location") or "Remote"
        clean_desc = strip_html(j.get("description") or "")[:3000]
        score = _compute_relevance_score(
            str(j.get("title") or ""), loc, clean_desc, query_tokens, location_tokens, resume_tokens
        )
        if score <= 0:
            continue
        candidates.append(
            {
                "score": score,
                "sourceTitle": "Remotive Remote Jobs Board",
                "sourceUri": "https://remotive.com/remote-jobs",
                "opening": {
                    "id": f"remotive_{j.get('id')}",
                    "company": str(j.get("company_name") or "").strip(),
                    "role": str(j.get("title") or "").strip(),
                    "portal": "Remotive",
                    "location": loc,
                    "jobUrl": str(j.get("url") or ""),
                    "postedHint": format_posted_date(j.get("publication_date")),
                    "summary": f"{clean_desc[:217].strip()}..." if len(clean_desc) > 220 else clean_desc,
                    "jobDescription": (
                        clean_desc
                        if len(clean_desc) >= 60
                        else f"{j.get('title', '')} at {j.get('company_name', '')} ({loc})."
                    ),
                },
            }
        )

    arbeitnow = _fetch_json("https://www.arbeitnow.com/api/job-board-api", 4.5)
    for j in ((arbeitnow.get("data") or [])[:120]) if isinstance(arbeitnow, dict) else []:
        if not isinstance(j, dict):
            continue
        loc = j.get("location") or ("Remote" if j.get("remote") else "Hybrid")
        clean_desc = strip_html(j.get("description") or "")[:3000]
        score = _compute_relevance_score(
            str(j.get("title") or ""), loc, clean_desc, query_tokens, location_tokens, resume_tokens
        )
        if score <= 0:
            continue
        created_at = j.get("created_at")
        candidates.append(
            {
                "score": score,
                "sourceTitle": "Arbeitnow Job Board",
                "sourceUri": "https://www.arbeitnow.com/jobs",
                "opening": {
                    "id": f"arbeit_{j.get('slug')}",
                    "company": str(j.get("company_name") or "").strip(),
                    "role": str(j.get("title") or "").strip(),
                    "portal": "Arbeitnow",
                    "location": loc,
                    "jobUrl": str(j.get("url") or ""),
                    "postedHint": format_posted_date(created_at * 1000 if isinstance(created_at, (int, float)) else None),
                    "summary": f"{clean_desc[:217].strip()}..." if len(clean_desc) > 220 else clean_desc,
                    "jobDescription": (
                        clean_desc
                        if len(clean_desc) >= 60
                        else f"{j.get('title', '')} at {j.get('company_name', '')} ({loc})."
                    ),
                },
            }
        )

    candidates.sort(key=lambda c: c["score"], reverse=True)
    return candidates[: (8 if location_tokens else 4)]


def scrape_live_public_portals(
    *,
    query: str,
    location: str = "",
    portals: list[str],
    resume_context: dict[str, Any] | None = None,
    max_results: int = 8,
) -> dict[str, Any]:
    """Query live public ATS & job board APIs concurrently using ThreadPoolExecutor."""
    query_tokens = tokenize(query)
    location_keywords = parse_location_filters(location)
    resume_tokens = (
        tokenize(" ".join((resume_context.get("skills") or [])[:8])) if resume_context else []
    )
    limit = max(4, min(12, max_results))

    wants_broad = any(p in portals for p in ("LinkedIn", "Indeed", "Wellfound", "Naukri"))

    raw_candidates: list[dict[str, Any]] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
        futures: list[concurrent.futures.Future[list[dict[str, Any]]]] = []
        if "Greenhouse" in portals or wants_broad:
            for slug, company in GREENHOUSE_BOARDS:
                futures.append(
                    pool.submit(
                        _scrape_single_greenhouse_board,
                        slug,
                        company,
                        query_tokens,
                        location_keywords,
                        resume_tokens,
                    )
                )
        if "Ashby" in portals or wants_broad:
            for slug, company in ASHBY_BOARDS:
                futures.append(
                    pool.submit(
                        _scrape_single_ashby_board,
                        slug,
                        company,
                        query_tokens,
                        location_keywords,
                        resume_tokens,
                    )
                )
        if "Lever" in portals or wants_broad:
            for slug, company in LEVER_BOARDS:
                futures.append(
                    pool.submit(
                        _scrape_single_lever_board,
                        slug,
                        company,
                        query_tokens,
                        location_keywords,
                        resume_tokens,
                    )
                )
        if wants_broad:
            futures.append(
                pool.submit(
                    _scrape_public_aggregator_feeds,
                    query,
                    query_tokens,
                    location_keywords,
                    resume_tokens,
                )
            )

        for fut in concurrent.futures.as_completed(futures):
            try:
                raw_candidates.extend(fut.result())
            except Exception:
                continue

    if location_keywords:
        loc_matched = [
            c for c in raw_candidates if matches_location_filter(c["opening"]["location"], location_keywords)
        ]
        all_candidates = loc_matched if loc_matched else raw_candidates
    else:
        all_candidates = raw_candidates

    all_candidates.sort(key=lambda c: c["score"], reverse=True)

    selected: list[dict[str, Any]] = []
    seen_keys: set[str] = set()
    company_count: dict[str, int] = {}
    portal_count: dict[str, int] = {}

    for cand in all_candidates:
        op = cand["opening"]
        key = f"{op['company'].lower()}::{op['role'].lower()}"
        if key in seen_keys:
            continue
        c_cnt = company_count.get(op["company"], 0)
        if c_cnt >= 1 and len(selected) < limit - 2:
            continue
        p_cnt = portal_count.get(op["portal"], 0)
        if p_cnt >= 3 and len(selected) < limit - 1:
            continue
        seen_keys.add(key)
        company_count[op["company"]] = c_cnt + 1
        portal_count[op["portal"]] = p_cnt + 1
        selected.append(cand)
        if len(selected) >= limit:
            break

    if len(selected) < limit:
        for cand in all_candidates:
            op = cand["opening"]
            key = f"{op['company'].lower()}::{op['role'].lower()}"
            if key in seen_keys:
                continue
            seen_keys.add(key)
            selected.append(cand)
            if len(selected) >= limit:
                break

    sources: dict[str, dict[str, str]] = {}
    for cand in selected:
        uri = cand["sourceUri"]
        if uri not in sources:
            sources[uri] = {"title": cand["sourceTitle"], "uri": uri}

    return {
        "jobs": [c["opening"] for c in selected],
        "groundingSources": list(sources.values()),
    }


def select_base_resume_deterministic(query: str, resumes: list[dict[str, Any]]) -> dict[str, Any]:
    tokens = tokenize(query)
    ranked = []
    for r in resumes:
        haystack = " ".join(
            [
                str(r.get("name", "")),
                str(r.get("targetTrack", "")),
                str(r.get("headline", "")),
                " ".join(r.get("tags") or []),
                " ".join(r.get("skills") or []),
                str(r.get("summary", "")),
            ]
        ).lower()
        hits = sum(1 for tok in tokens if tok in haystack)
        rel = (
            min(96, max(40, int(round(45 + (hits / len(tokens)) * 50))))
            if tokens
            else 75
        )
        ranked.append(
            {
                "resumeId": r["id"],
                "resumeName": r.get("name", ""),
                "targetTrack": r.get("targetTrack", ""),
                "relevanceScore": rel,
                "reason": (
                    f"Matched {hits} keyword(s) across {r.get('targetTrack', '')} skills and track tags."
                    if hits > 0
                    else f"Evaluated against {r.get('targetTrack', '')} profile."
                ),
            }
        )
    ranked.sort(key=lambda x: x["relevanceScore"], reverse=True)
    best = next((r for r in resumes if r["id"] == ranked[0]["resumeId"]), resumes[0])
    return {
        "selectedResumeId": best["id"],
        "selectedResumeName": best.get("name", ""),
        "targetTrack": best.get("targetTrack", ""),
        "selectionRationale": f'Selected "{best.get("name", "")}" ({best.get("targetTrack", "")}) based on skill and track overlap with "{query}".',
        "rankedCandidates": ranked,
    }


def match_best_preferred_role(
    opening_title: str,
    opening_summary: str,
    preferred_roles: list[str],
) -> str:
    if not preferred_roles:
        return ""
    if len(preferred_roles) == 1:
        return preferred_roles[0]
    title_l = (opening_title or "").lower()
    body_l = f"{opening_title} {opening_summary}".lower()

    best_role = preferred_roles[0]
    best_score = -1
    for pref in preferred_roles:
        tokens = tokenize(pref)
        score = 10 if pref.lower() in title_l else 0
        for tok in tokens:
            if tok in title_l:
                score += 3
            elif tok in body_l:
                score += 1
        if score > best_score:
            best_score = score
            best_role = pref
    return best_role


def scrape_full_job_description_for_opening(opening: dict[str, str]) -> dict[str, Any]:
    """Scrape full live JD content for a searched opening URL (Greenhouse API or live HTML)."""
    url = (opening.get("jobUrl") or "").strip()
    fallback = opening.get("fallbackDescription") or ""
    if not re.match(r"^https?://", url, flags=re.IGNORECASE):
        return {
            "summary": fallback[:260],
            "jobDescription": fallback,
            "scrapedFullJd": False,
        }

    try:
        parsed = urllib.parse.urlparse(url)
        host = (parsed.hostname or "").lower()

        # Fast path: Greenhouse JSON API
        if host in ("boards.greenhouse.io", "job-boards.greenhouse.io"):
            m = re.match(r"^/([a-zA-Z0-9_-]+)/jobs/(\d+)", parsed.path)
            if m:
                api_url = f"https://boards-api.greenhouse.io/v1/boards/{urllib.parse.quote(m.group(1), safe='')}/jobs/{urllib.parse.quote(m.group(2), safe='')}"
                data = _fetch_json(api_url, 4.5)
                if isinstance(data, dict) and data.get("content"):
                    cleaned = strip_html(str(data["content"]))[:4500]
                    if len(cleaned) >= 120:
                        return {
                            "summary": cleaned[:260] + ("..." if len(cleaned) > 260 else ""),
                            "jobDescription": cleaned,
                            "scrapedFullJd": True,
                        }

        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": "Mozilla/5.0 (compatible; CadencePythonPortalScraper/2.0)",
                "Accept": "text/html,application/xhtml+xml",
            },
            method="GET",
        )
        with urllib.request.urlopen(req, timeout=4.5) as resp:
            if 200 <= resp.status < 300:
                html = resp.read().decode("utf-8", errors="replace")
                text = strip_html(html)[:4500]
                if len(text) >= 220:
                    return {
                        "summary": text[:260] + ("..." if len(text) > 260 else ""),
                        "jobDescription": text,
                        "scrapedFullJd": True,
                    }
    except Exception:
        pass

    return {
        "summary": fallback[:260],
        "jobDescription": fallback,
        "scrapedFullJd": len(fallback) >= 220,
    }
