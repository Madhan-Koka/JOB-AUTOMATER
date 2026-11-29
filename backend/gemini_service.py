"""Native Python Gemini REST API client and SSRF-safe job URL extractor."""

from __future__ import annotations

import ipaddress
import json
import os
import random
import re
import socket
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from backend.pdf_generator import build_safe_pdf_filename
from backend.storage import utc_now_iso

GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models"

PORTAL_DOMAIN_HINTS: dict[str, str] = {
    "LinkedIn": "linkedin.com/jobs",
    "Greenhouse": "boards.greenhouse.io or job-boards.greenhouse.io",
    "Lever": "jobs.lever.co",
    "Ashby": "jobs.ashbyhq.com",
    "Naukri": "naukri.com",
    "Indeed": "indeed.com",
    "Wellfound": "wellfound.com/jobs",
}


def _get_gemini_api_key() -> str:
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        raise ValueError(
            "GEMINI_API_KEY is not configured. Add your Gemini API key in Settings > Secrets."
        )
    return api_key


def _parse_readable_gemini_error(status: int | None, raw_body: str) -> tuple[int | None, str, bool]:
    message = raw_body or "Gemini request failed."
    code = status
    try:
        outer = json.loads(raw_body)
        err_obj = outer.get("error") if isinstance(outer, dict) else None
        if isinstance(err_obj, dict):
            if isinstance(err_obj.get("code"), int):
                code = err_obj["code"]
            if isinstance(err_obj.get("message"), str) and err_obj["message"].strip():
                message = err_obj["message"].strip()
    except (json.JSONDecodeError, TypeError):
        if "503" in raw_body or "UNAVAILABLE" in raw_body:
            code = 503
        elif "429" in raw_body or "RESOURCE_EXHAUSTED" in raw_body:
            code = 429
        elif "403" in raw_body or "PERMISSION_DENIED" in raw_body:
            code = 403
        elif "404" in raw_body or "NOT_FOUND" in raw_body:
            code = 404

    if code == 503:
        return (
            code,
            "Gemini is temporarily experiencing high demand (503). Please retry in a few seconds.",
            True,
        )
    if code == 429:
        return (
            code,
            "Gemini API rate limit reached (429). Please wait a moment or check your API quota in Settings > Secrets.",
            True,
        )
    if code == 403 or "API_KEY_INVALID" in raw_body:
        return (
            code,
            "Gemini API key authentication failed. Check your API key in Settings > Secrets.",
            False,
        )
    return code, message, code in (500, 502, 504)


def _extract_text_from_response(data: dict[str, Any]) -> str:
    candidates = data.get("candidates")
    if not isinstance(candidates, list) or not candidates:
        return ""
    content = candidates[0].get("content") if isinstance(candidates[0], dict) else None
    parts = content.get("parts") if isinstance(content, dict) else None
    if not isinstance(parts, list):
        return ""
    texts: list[str] = []
    for part in parts:
        if isinstance(part, dict) and isinstance(part.get("text"), str) and not part.get("thought"):
            texts.append(part["text"])
    return "".join(texts).strip()


def _generate_content_resilient(
    *,
    contents: list[dict[str, Any]],
    system_instruction: str | None = None,
    response_mime_type: str | None = None,
    response_schema: dict[str, Any] | None = None,
    tools: list[dict[str, Any]] | None = None,
    deep: bool = False,
    timeout_s: float = 60.0,
) -> dict[str, Any]:
    api_key = _get_gemini_api_key()
    attempts = [
        ("gemini-4-hydrogen", "HIGH" if deep else "LOW"),
        ("gemini-4-hydrogen", "HIGH" if deep else "LOW"),
        ("gemini-3.1-flash-lite", "MEDIUM" if deep else "MINIMAL"),
    ]

    last_message = "Gemini request failed."
    idx = 0
    while idx < len(attempts):
        model_name, thinking_level = attempts[idx]
        url = f"{GEMINI_API_BASE}/{urllib.parse.quote(model_name, safe='')}:generateContent"

        body: dict[str, Any] = {"contents": contents}
        if system_instruction:
            body["systemInstruction"] = {"parts": [{"text": system_instruction}]}

        gen_cfg: dict[str, Any] = {"thinkingConfig": {"thinkingLevel": thinking_level}}
        if response_mime_type:
            gen_cfg["responseMimeType"] = response_mime_type
        if response_schema:
            gen_cfg["responseSchema"] = response_schema
        body["generationConfig"] = gen_cfg

        if tools:
            body["tools"] = tools

        req = urllib.request.Request(
            url,
            data=json.dumps(body).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                "User-Agent": "aistudio-build",
                "x-goog-api-key": api_key,
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout_s) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                return json.loads(raw)
        except urllib.error.HTTPError as exc:
            raw_err = exc.read().decode("utf-8", errors="replace")
            code, msg, retryable = _parse_readable_gemini_error(exc.code, raw_err)
            last_message = msg
            if not retryable or idx == len(attempts) - 1:
                raise RuntimeError(last_message) from exc
            if code == 429 and idx + 1 < len(attempts) and attempts[idx + 1][0] == model_name:
                idx += 1
            delay = (1.2 + random.random() * 0.4) if code == 429 else (0.6 * (idx + 1) + random.random() * 0.2)
            time.sleep(delay)
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            last_message = f"Network error calling Gemini API: {exc}"
            if idx == len(attempts) - 1:
                raise RuntimeError(last_message) from exc
            time.sleep(0.7 * (idx + 1))
        idx += 1

    raise RuntimeError(last_message)


def _is_private_or_blocked_ip(ip_str: str) -> bool:
    try:
        addr = ipaddress.ip_address(ip_str)
    except ValueError:
        return True
    if addr.is_private or addr.is_loopback or addr.is_link_local or addr.is_multicast or addr.is_reserved or addr.is_unspecified:
        return True
    if isinstance(addr, ipaddress.IPv4Address):
        # Carrier-grade NAT 100.64.0.0/10
        if addr in ipaddress.ip_network("100.64.0.0/10"):
            return True
    return False


def validate_outbound_url(raw_url: str) -> str:
    """Validate http/https URL and verify DNS does not resolve to private or loopback IPs."""
    trimmed = (raw_url or "").strip()
    parsed = urllib.parse.urlparse(trimmed)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError("Please provide a valid http:// or https:// job posting URL.")

    host = parsed.hostname.lower()
    if (
        host == "localhost"
        or host.endswith(".local")
        or host.endswith(".internal")
        or host == "metadata.google.internal"
    ):
        raise ValueError("Local or internal hostnames are not allowed.")

    try:
        ipaddress.ip_address(host)
        if _is_private_or_blocked_ip(host):
            raise ValueError("Private or loopback IP addresses are not allowed.")
        return trimmed
    except ValueError as ip_err:
        if "not allowed" in str(ip_err):
            raise

    try:
        infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80))
    except OSError as exc:
        raise ValueError("Could not resolve job URL hostname.") from exc

    if not infos:
        raise ValueError("Could not resolve job URL hostname.")
    for info in infos:
        ip_addr = info[4][0]
        if _is_private_or_blocked_ip(ip_addr):
            raise ValueError("Job URL resolved to a restricted network address.")

    return trimmed


def _strip_html_to_text(html: str) -> str:
    text = re.sub(r"<script[\s\S]*?</script>", " ", html, flags=re.IGNORECASE)
    text = re.sub(r"<style[\s\S]*?</style>", " ", text, flags=re.IGNORECASE)
    text = re.sub(r"<noscript[\s\S]*?</noscript>", " ", text, flags=re.IGNORECASE)
    text = re.sub(r"<[^>]+>", " ", text)
    text = (
        text.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", '"')
        .replace("&#39;", "'")
    )
    return re.sub(r"\s+", " ", text).strip()


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def extract_job_posting_from_url(raw_url: str) -> dict[str, str]:
    current_url = validate_outbound_url(raw_url)
    opener = urllib.request.build_opener(_NoRedirectHandler())
    page_text = ""

    try:
        html = ""
        for hop in range(4):
            req = urllib.request.Request(
                current_url,
                headers={
                    "User-Agent": "Mozilla/5.0 (compatible; CadenceJobExtractor/1.0; +https://cadence.local)",
                    "Accept": "text/html,application/xhtml+xml,text/plain",
                },
                method="GET",
            )
            try:
                with opener.open(req, timeout=10) as resp:
                    html = resp.read().decode("utf-8", errors="replace")
                    break
            except urllib.error.HTTPError as http_err:
                if 300 <= http_err.code < 400 and http_err.headers.get("Location"):
                    if hop == 3:
                        raise ValueError("Job posting URL exceeded maximum redirect hops.") from http_err
                    next_url = urllib.parse.urljoin(current_url, http_err.headers["Location"])
                    current_url = validate_outbound_url(next_url)
                    continue
                raise ValueError(
                    f"Job board returned HTTP {http_err.code}. Paste the JD text directly."
                ) from http_err
        page_text = _strip_html_to_text(html)[:18000]
    except Exception as exc:
        raise ValueError(
            f"{exc} Some job portals block automated fetches; you can paste the Job Description directly below."
        ) from exc

    if len(page_text) < 120:
        raise ValueError(
            "Fetched page had minimal readable text (likely login-walled or JS-rendered). Paste the Job Description directly."
        )

    res = _generate_content_resilient(
        contents=[
            {
                "role": "user",
                "parts": [
                    {
                        "text": (
                            f"Extract structured job posting details from this web page text fetched from {current_url}.\n\n"
                            f"Page Text:\n{page_text}"
                        )
                    }
                ],
            }
        ],
        system_instruction=(
            "Extract the company name, exact job title/role, location, and clean full job description "
            "(responsibilities, requirements, preferred skills) without navigation or cookie banner noise."
        ),
        response_mime_type="application/json",
        response_schema={
            "type": "OBJECT",
            "properties": {
                "company": {"type": "STRING"},
                "role": {"type": "STRING"},
                "location": {"type": "STRING"},
                "jobDescription": {"type": "STRING"},
            },
            "required": ["company", "role", "location", "jobDescription"],
        },
    )

    parsed = json.loads(_extract_text_from_response(res) or "{}")
    return {
        "company": str(parsed.get("company") or "").strip(),
        "role": str(parsed.get("role") or "").strip(),
        "location": str(parsed.get("location") or "").strip(),
        "jobDescription": str(parsed.get("jobDescription") or "").strip() or page_text[:4000],
    }


def select_best_base_resume(job: dict[str, Any], resumes: list[dict[str, Any]]) -> dict[str, Any]:
    if not resumes:
        raise ValueError("Your Resume Library is empty. Add at least one base resume first.")

    catalog = [
        {
            "id": r.get("id", ""),
            "name": r.get("name", ""),
            "targetTrack": r.get("targetTrack", ""),
            "tags": r.get("tags", []),
            "headline": r.get("headline", ""),
            "summary": r.get("summary", ""),
            "skills": r.get("skills", []),
            "recentRoles": [
                f"{e.get('role', '')} at {e.get('company', '')}" for e in (r.get("experience") or [])
            ],
        }
        for r in resumes
    ]

    res = _generate_content_resilient(
        contents=[
            {
                "role": "user",
                "parts": [
                    {
                        "text": (
                            f"Job Role: {job.get('role', '')}\n"
                            f"Company: {job.get('company', '')}\n"
                            f"Job Description:\n{job.get('jobDescription', '')}\n\n"
                            f"Candidate Resume Library (JSON):\n{json.dumps(catalog, indent=2)}"
                        )
                    }
                ],
            }
        ],
        system_instruction=(
            "You are a technical career strategist. Analyze the job title and requirements against every base resume in the library. "
            "Rank ALL resumes from most relevant to least relevant with a 0-100 relevanceScore and pick the single best starting resume ID for ATS tailoring."
        ),
        response_mime_type="application/json",
        response_schema={
            "type": "OBJECT",
            "properties": {
                "selectedResumeId": {"type": "STRING"},
                "selectionRationale": {"type": "STRING"},
                "rankedCandidates": {
                    "type": "ARRAY",
                    "items": {
                        "type": "OBJECT",
                        "properties": {
                            "resumeId": {"type": "STRING"},
                            "relevanceScore": {"type": "INTEGER"},
                            "reason": {"type": "STRING"},
                        },
                        "required": ["resumeId", "relevanceScore", "reason"],
                    },
                },
            },
            "required": ["selectedResumeId", "selectionRationale", "rankedCandidates"],
        },
    )

    parsed = json.loads(_extract_text_from_response(res) or "{}")
    selected_id = parsed.get("selectedResumeId")
    chosen = next((r for r in resumes if r.get("id") == selected_id), resumes[0])
    ranked_map = {
        c.get("resumeId"): c
        for c in (parsed.get("rankedCandidates") or [])
        if isinstance(c, dict)
    }

    ranked_candidates = []
    for r in resumes:
        item = ranked_map.get(r["id"]) or {}
        raw_score = item.get("relevanceScore", 50)
        score = max(0, min(100, int(round(raw_score if isinstance(raw_score, (int, float)) else 50))))
        ranked_candidates.append(
            {
                "resumeId": r["id"],
                "resumeName": r.get("name", ""),
                "targetTrack": r.get("targetTrack", ""),
                "relevanceScore": score,
                "reason": item.get("reason") or "Evaluated against job title and stack requirements.",
            }
        )
    ranked_candidates.sort(key=lambda x: x["relevanceScore"], reverse=True)

    return {
        "selectedResumeId": chosen["id"],
        "selectedResumeName": chosen.get("name", ""),
        "targetTrack": chosen.get("targetTrack", ""),
        "selectionRationale": (
            parsed.get("selectionRationale")
            or f'Selected "{chosen.get("name", "")}" as the strongest match for {job.get("role", "")}.'
        ),
        "rankedCandidates": ranked_candidates,
    }


def score_job_match(job: dict[str, Any], base_resume: dict[str, Any]) -> dict[str, Any]:
    raw_threshold = job.get("minMatchThreshold", 65)
    threshold = max(0, min(100, int(round(raw_threshold if isinstance(raw_threshold, (int, float)) else 65))))

    res = _generate_content_resilient(
        contents=[
            {
                "role": "user",
                "parts": [
                    {
                        "text": (
                            "Evaluate how well this candidate's base resume matches the target job BEFORE any tailoring occurs.\n\n"
                            f"Target Role: {job.get('role', '')} at {job.get('company', '')}\n"
                            f"Minimum Proceed Threshold: {threshold}%\n\n"
                            f"Job Description:\n{job.get('jobDescription', '')}\n\n"
                            f"Selected Base Resume (JSON):\n{json.dumps(base_resume, indent=2)}"
                        )
                    }
                ],
            }
        ],
        system_instruction=(
            "You are a rigorous ATS & hiring evaluator. Compute an honest, well-calibrated matchScore (0-100) based strictly on evidence present in the base resume JSON. "
            "Identify concrete matchedStrengths and specific gapSkills (missing technologies, domain depth, or seniority requirements), classifying each gap skill as 'required' or 'preferred' with a brief note. "
            "Recommend 'proceed' if clearly strong, 'borderline' if near threshold with bridgeable gaps, or 'skip' if core required qualifications are missing."
        ),
        response_mime_type="application/json",
        response_schema={
            "type": "OBJECT",
            "properties": {
                "matchScore": {"type": "INTEGER"},
                "recommendation": {"type": "STRING", "enum": ["proceed", "borderline", "skip"]},
                "executiveSummary": {"type": "STRING"},
                "matchedStrengths": {"type": "ARRAY", "items": {"type": "STRING"}},
                "gapSkills": {
                    "type": "ARRAY",
                    "items": {
                        "type": "OBJECT",
                        "properties": {
                            "skill": {"type": "STRING"},
                            "priority": {"type": "STRING", "enum": ["required", "preferred"]},
                            "note": {"type": "STRING"},
                        },
                        "required": ["skill", "priority", "note"],
                    },
                },
            },
            "required": [
                "matchScore",
                "recommendation",
                "executiveSummary",
                "matchedStrengths",
                "gapSkills",
            ],
        },
    )

    parsed = json.loads(_extract_text_from_response(res) or "{}")
    raw_score = parsed.get("matchScore", 0)
    match_score = max(0, min(100, int(round(raw_score if isinstance(raw_score, (int, float)) else 0))))
    rec = parsed.get("recommendation")
    if rec not in ("proceed", "borderline", "skip"):
        rec = "proceed" if match_score >= threshold else "skip"

    return {
        "matchScore": match_score,
        "threshold": threshold,
        "meetsThreshold": match_score >= threshold,
        "recommendation": rec,
        "executiveSummary": parsed.get("executiveSummary") or "Evaluated base resume against job requirements.",
        "matchedStrengths": parsed.get("matchedStrengths") or [],
        "gapSkills": parsed.get("gapSkills") or [],
    }


def tailor_resume_ats(
    job: dict[str, Any],
    base_resume: dict[str, Any],
    match_result: dict[str, Any],
) -> dict[str, Any]:
    gap_list = ", ".join(
        str(g.get("skill", "")) for g in (match_result.get("gapSkills") or []) if isinstance(g, dict)
    )
    strengths_list = ", ".join(str(s) for s in (match_result.get("matchedStrengths") or []))

    res = _generate_content_resilient(
        deep=True,
        contents=[
            {
                "role": "user",
                "parts": [
                    {
                        "text": (
                            "Tailor this selected base resume for the target job using exact JD phrasing where factually supported.\n\n"
                            f"Target Company: {job.get('company', '')}\n"
                            f"Target Role: {job.get('role', '')}\n"
                            f"Job Description:\n{job.get('jobDescription', '')}\n\n"
                            f"Prior Match Evaluation:\n"
                            f"Score: {match_result.get('matchScore', 0)}%\n"
                            f"Matched Strengths: {strengths_list}\n"
                            f"Gap Skills (DO NOT FABRICATE THESE): {gap_list}\n\n"
                            f"Selected Base Resume JSON (GROUND TRUTH):\n{json.dumps(base_resume, indent=2)}"
                        )
                    }
                ],
            }
        ],
        system_instruction=(
            "You are an expert ATS resume editor. STRICT ANTI-HALLUCINATION RULE: Never invent companies, job titles, dates, degrees, metrics, or skills "
            "that are not truthfully supported by the Base Resume JSON. Never claim experience with Gap Skills that the candidate does not possess. "
            "Instead, reframe real accomplishments and mirror exact JD terminology where truthfully aligned. "
            "Return every experience entry with paired original and tailored bullets, a concise high-signal cover note (under 140 words), "
            "and 2 realistic portal screening questions with honest answers grounded in the base resume."
        ),
        response_mime_type="application/json",
        response_schema={
            "type": "OBJECT",
            "properties": {
                "tailoredSummary": {"type": "STRING"},
                "matchedKeywords": {"type": "ARRAY", "items": {"type": "STRING"}},
                "emphasizedSkills": {"type": "ARRAY", "items": {"type": "STRING"}},
                "tailoredExperience": {
                    "type": "ARRAY",
                    "items": {
                        "type": "OBJECT",
                        "properties": {
                            "experienceId": {"type": "STRING"},
                            "company": {"type": "STRING"},
                            "role": {"type": "STRING"},
                            "location": {"type": "STRING"},
                            "period": {"type": "STRING"},
                            "bullets": {
                                "type": "ARRAY",
                                "items": {
                                    "type": "OBJECT",
                                    "properties": {
                                        "original": {"type": "STRING"},
                                        "tailored": {"type": "STRING"},
                                        "keywordsAdded": {"type": "ARRAY", "items": {"type": "STRING"}},
                                        "rationale": {"type": "STRING"},
                                    },
                                    "required": ["original", "tailored", "keywordsAdded", "rationale"],
                                },
                            },
                        },
                        "required": ["experienceId", "company", "role", "location", "period", "bullets"],
                    },
                },
                "coverNote": {"type": "STRING"},
                "screeningAnswers": {
                    "type": "ARRAY",
                    "items": {
                        "type": "OBJECT",
                        "properties": {
                            "id": {"type": "STRING"},
                            "question": {"type": "STRING"},
                            "answer": {"type": "STRING"},
                        },
                        "required": ["id", "question", "answer"],
                    },
                },
            },
            "required": [
                "tailoredSummary",
                "matchedKeywords",
                "emphasizedSkills",
                "tailoredExperience",
                "coverNote",
                "screeningAnswers",
            ],
        },
        timeout_s=90.0,
    )

    parsed = json.loads(_extract_text_from_response(res) or "{}")
    return {
        "baseResumeId": base_resume["id"],
        "baseResumeName": base_resume.get("name", ""),
        "originalSummary": base_resume.get("summary", ""),
        "tailoredSummary": parsed.get("tailoredSummary") or base_resume.get("summary", ""),
        "matchedKeywords": parsed.get("matchedKeywords") or [],
        "emphasizedSkills": parsed.get("emphasizedSkills") or (base_resume.get("skills") or [])[:8],
        "tailoredExperience": parsed.get("tailoredExperience") or [],
        "coverNote": parsed.get("coverNote") or "",
        "screeningAnswers": parsed.get("screeningAnswers") or [],
        "pdfFilename": build_safe_pdf_filename(
            base_resume.get("fullName", ""),
            job.get("company", ""),
            job.get("role", ""),
        ),
    }


def parse_resume_pdf_to_profile(pdf_base64: str, filename: str) -> dict[str, Any]:
    res = _generate_content_resilient(
        contents=[
            {
                "role": "user",
                "parts": [
                    {
                        "inlineData": {
                            "mimeType": "application/pdf",
                            "data": pdf_base64,
                        }
                    },
                    {
                        "text": (
                            f'Parse this uploaded resume PDF ("{filename}") into a structured JSON Base Resume profile '
                            "for the Resume Library. Preserve all factual bullets, dates, companies, and skills accurately without inventing details."
                        )
                    },
                ],
            }
        ],
        response_mime_type="application/json",
        response_schema={
            "type": "OBJECT",
            "properties": {
                "name": {"type": "STRING", "description": "Short descriptive profile label derived from this resume"},
                "targetTrack": {"type": "STRING", "description": "Primary career track for this resume"},
                "tags": {"type": "ARRAY", "items": {"type": "STRING"}},
                "fullName": {"type": "STRING"},
                "headline": {"type": "STRING"},
                "email": {"type": "STRING"},
                "phone": {"type": "STRING"},
                "location": {"type": "STRING"},
                "linkedinUrl": {"type": "STRING"},
                "githubUrl": {"type": "STRING"},
                "portfolioUrl": {"type": "STRING"},
                "summary": {"type": "STRING"},
                "skills": {"type": "ARRAY", "items": {"type": "STRING"}},
                "experience": {
                    "type": "ARRAY",
                    "items": {
                        "type": "OBJECT",
                        "properties": {
                            "company": {"type": "STRING"},
                            "role": {"type": "STRING"},
                            "location": {"type": "STRING"},
                            "period": {"type": "STRING"},
                            "bullets": {"type": "ARRAY", "items": {"type": "STRING"}},
                        },
                        "required": ["company", "role", "location", "period", "bullets"],
                    },
                },
                "education": {
                    "type": "ARRAY",
                    "items": {
                        "type": "OBJECT",
                        "properties": {
                            "institution": {"type": "STRING"},
                            "degree": {"type": "STRING"},
                            "period": {"type": "STRING"},
                            "details": {"type": "STRING"},
                        },
                        "required": ["institution", "degree", "period"],
                    },
                },
            },
            "required": [
                "name",
                "targetTrack",
                "tags",
                "fullName",
                "headline",
                "email",
                "summary",
                "skills",
                "experience",
                "education",
            ],
        },
        timeout_s=75.0,
    )

    parsed = json.loads(_extract_text_from_response(res) or "{}")
    now_iso = utc_now_iso()
    ts_ms = int(time.time() * 1000)

    exp_out = []
    for idx, e in enumerate(parsed.get("experience") or []):
        if not isinstance(e, dict):
            continue
        exp_out.append(
            {
                "id": f"exp_{ts_ms}_{idx}",
                "company": str(e.get("company") or ""),
                "role": str(e.get("role") or ""),
                "location": str(e.get("location") or ""),
                "period": str(e.get("period") or ""),
                "bullets": [str(b) for b in (e.get("bullets") or []) if b],
            }
        )

    edu_out = []
    for idx, e in enumerate(parsed.get("education") or []):
        if not isinstance(e, dict):
            continue
        edu_out.append(
            {
                "id": f"edu_{ts_ms}_{idx}",
                "institution": str(e.get("institution") or ""),
                "degree": str(e.get("degree") or ""),
                "period": str(e.get("period") or ""),
                "details": str(e.get("details") or ""),
            }
        )

    default_name = re.sub(r"\.pdf$", "", filename, flags=re.IGNORECASE).strip() or "Imported Resume"
    return {
        "id": f"res_{ts_ms}",
        "name": str(parsed.get("name") or "").strip() or default_name,
        "targetTrack": str(parsed.get("targetTrack") or "").strip(),
        "preferredRoles": [],
        "tags": [str(t) for t in (parsed.get("tags") or []) if t][:8],
        "updatedAt": now_iso,
        "fullName": str(parsed.get("fullName") or "").strip(),
        "headline": str(parsed.get("headline") or "").strip(),
        "email": str(parsed.get("email") or "").strip(),
        "phone": str(parsed.get("phone") or "").strip(),
        "location": str(parsed.get("location") or "").strip(),
        "linkedinUrl": str(parsed.get("linkedinUrl") or "").strip(),
        "githubUrl": str(parsed.get("githubUrl") or "").strip(),
        "portfolioUrl": str(parsed.get("portfolioUrl") or "").strip(),
        "summary": str(parsed.get("summary") or "").strip(),
        "skills": [str(s) for s in (parsed.get("skills") or []) if s],
        "experience": exp_out,
        "education": edu_out,
    }


def _sanitize_http_url(raw: str | None) -> str:
    if not raw:
        return ""
    trimmed = raw.strip()
    parsed = urllib.parse.urlparse(trimmed)
    if parsed.scheme in ("http", "https") and parsed.netloc:
        return trimmed
    return ""


def _infer_portal_from_url(url: str, fallback: str, allowed: list[str]) -> str:
    lower = url.lower()
    if "greenhouse.io" in lower:
        return "Greenhouse"
    if "lever.co" in lower:
        return "Lever"
    if "ashbyhq.com" in lower:
        return "Ashby"
    if "linkedin.com" in lower:
        return "LinkedIn"
    if "naukri.com" in lower:
        return "Naukri"
    if "indeed.com" in lower:
        return "Indeed"
    if "wellfound.com" in lower or "angel.co" in lower:
        return "Wellfound"
    for p in allowed:
        if fallback and p.lower() == fallback.lower():
            return p
    return fallback or (allowed[0] if allowed else "Job Portal")


def scrape_jobs_across_portals(
    *,
    query: str,
    location: str = "",
    portals: list[str] | None = None,
    resume_context: dict[str, Any] | None = None,
    max_results: int = 8,
) -> dict[str, Any]:
    active_portals = portals if portals else ["LinkedIn", "Greenhouse", "Lever", "Ashby", "Indeed"]
    limit = max(3, min(12, max_results))
    location_text = location.strip() or "Remote or major tech hubs"

    portal_list_text = "\n".join(
        f"- {p} ({PORTAL_DOMAIN_HINTS.get(p, p)})" for p in active_portals
    )
    candidate_hint = ""
    if resume_context:
        skills_str = ", ".join((resume_context.get("skills") or [])[:12])
        candidate_hint = (
            f"\nCandidate Selected Base Resume Context:\n"
            f"Track: {resume_context.get('targetTrack', '')}\n"
            f"Top Skills: {skills_str}\n"
        )

    search_prompt = f"""Search for real, currently open or recently listed job postings matching:
Role / Keywords: "{query.strip()}"
Location Preference: "{location_text}"
{candidate_hint}
Prioritize findings across these job portals:
{portal_list_text}

Find up to {limit} distinct real job openings spread across multiple portals.
Return ONLY a valid JSON object matching this exact schema (no markdown commentary outside the JSON):
{{
  "jobs": [
    {{
      "company": "Exact Company Name",
      "role": "Exact Job Title",
      "portal": "LinkedIn | Greenhouse | Lever | Ashby | Naukri | Indeed | Wellfound",
      "location": "Remote or City/Hybrid",
      "jobUrl": "Direct real http/https posting URL from search results (or empty string if unavailable)",
      "postedHint": "Active listing or recency hint",
      "summary": "Crisp 1-2 sentence overview of the role",
      "jobDescription": "Detailed 180+ character description of responsibilities, required skills, and tech stack from the listing"
    }}
  ]
}}

Rules:
- Only report real companies and real job openings surfaced by Google Search.
- Never invent fake companies or placeholder URLs like example.com."""

    search_res = _generate_content_resilient(
        contents=[{"role": "user", "parts": [{"text": search_prompt}]}],
        system_instruction=(
            "You are a multi-portal job discovery agent using Google Search grounding. "
            "Gather real, specific job listings across the requested job portals and output ONLY valid JSON matching the requested schema."
        ),
        tools=[{"google_search": {}}],
        timeout_s=50.0,
    )

    raw_text = _extract_text_from_response(search_res)
    candidates = search_res.get("candidates") or []
    grounding_meta = (
        candidates[0].get("groundingMetadata", {}) if candidates and isinstance(candidates[0], dict) else {}
    )
    raw_chunks = grounding_meta.get("groundingChunks") or []

    seen_uris: set[str] = set()
    grounding_sources: list[dict[str, str]] = []
    for chunk in raw_chunks:
        web = chunk.get("web") if isinstance(chunk, dict) else None
        if not isinstance(web, dict):
            continue
        uri = _sanitize_http_url(web.get("uri"))
        title = str(web.get("title") or "").strip() or uri
        if uri and uri not in seen_uris:
            seen_uris.add(uri)
            grounding_sources.append({"title": title, "uri": uri})

    parsed: dict[str, Any] | None = None
    if raw_text:
        fenced = re.search(r"```(?:json)?\s*([\s\S]*?)```", raw_text, flags=re.IGNORECASE)
        candidate_str = (fenced.group(1) if fenced else raw_text).strip()
        first = candidate_str.find("{")
        last = candidate_str.rfind("}")
        if first != -1 and last > first:
            try:
                maybe = json.loads(candidate_str[first : last + 1])
                if isinstance(maybe, dict) and isinstance(maybe.get("jobs"), list):
                    parsed = maybe
            except json.JSONDecodeError:
                parsed = None

    if parsed is None:
        structure_prompt = f"""Convert the following live multi-portal job search findings and verified grounding URLs into a clean, deduplicated JSON array of up to {limit} job openings.

Search Query: "{query.strip()}"
Location Preference: "{location_text}"
Requested Portals: {", ".join(active_portals)}

Grounded Search Findings:
{raw_text or "No narrative text returned; extract from grounding sources below."}

Verified Grounding Source URLs:
{json.dumps(grounding_sources[:20], indent=2)}

Rules:
- Only include real job openings grounded in the search findings and grounding sources above.
- Never invent fake companies or placeholder URLs like example.com.
- Match each opening to its actual URL from the search findings or verified grounding sources.
- Ensure each jobDescription is comprehensive (at least 180 characters)."""

        structured_res = _generate_content_resilient(
            contents=[{"role": "user", "parts": [{"text": structure_prompt}]}],
            system_instruction="You are a strict JSON job-listing normalizer. Output only verified job openings derived from the provided search findings.",
            response_mime_type="application/json",
            response_schema={
                "type": "OBJECT",
                "properties": {
                    "jobs": {
                        "type": "ARRAY",
                        "items": {
                            "type": "OBJECT",
                            "properties": {
                                "company": {"type": "STRING"},
                                "role": {"type": "STRING"},
                                "portal": {"type": "STRING"},
                                "location": {"type": "STRING"},
                                "jobUrl": {"type": "STRING"},
                                "summary": {"type": "STRING"},
                                "jobDescription": {"type": "STRING"},
                                "postedHint": {"type": "STRING"},
                            },
                            "required": [
                                "company",
                                "role",
                                "portal",
                                "location",
                                "jobUrl",
                                "summary",
                                "jobDescription",
                            ],
                        },
                    }
                },
                "required": ["jobs"],
            },
        )
        parsed = json.loads(_extract_text_from_response(structured_res) or "{}")

    dedup_keys: set[str] = set()
    jobs: list[dict[str, Any]] = []
    ts_ms = int(time.time() * 1000)

    for idx, item in enumerate(parsed.get("jobs") or []):
        if not isinstance(item, dict):
            continue
        company = str(item.get("company") or "").strip()
        role = str(item.get("role") or "").strip()
        if not company or not role:
            continue
        key = f"{company.lower()}::{role.lower()}"
        if key in dedup_keys:
            continue
        dedup_keys.add(key)

        safe_url = _sanitize_http_url(item.get("jobUrl"))
        portal = _infer_portal_from_url(safe_url, str(item.get("portal") or "").strip(), active_portals)
        loc = str(item.get("location") or "").strip() or location_text
        summary = str(item.get("summary") or "").strip() or f"{role} at {company} ({portal})."
        jd = str(item.get("jobDescription") or "").strip()
        job_desc = jd if len(jd) >= 60 else f"{role} at {company} ({loc}). {summary}"

        jobs.append(
            {
                "id": f"job_{ts_ms}_{idx}",
                "company": company,
                "role": role,
                "portal": portal,
                "location": loc,
                "jobUrl": safe_url,
                "summary": summary,
                "jobDescription": job_desc,
                "postedHint": str(item.get("postedHint") or "").strip() or "Active listing",
            }
        )
        if len(jobs) >= limit:
            break

    return {"jobs": jobs, "groundingSources": grounding_sources}
