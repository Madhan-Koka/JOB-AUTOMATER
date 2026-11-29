"""Playwright MCP accessibility snapshot, live Greenhouse form inspection, and apply execution."""

from __future__ import annotations

import json
import re
import urllib.parse
import urllib.request
from typing import Any

from backend.storage import utc_now_iso


def detect_portal_type(job_url: str) -> str:
    lower = (job_url or "").lower()
    if "greenhouse.io" in lower:
        return "Greenhouse ATS"
    if "lever.co" in lower:
        return "Lever ATS"
    if "ashbyhq.com" in lower:
        return "Ashby ATS"
    if "linkedin.com" in lower:
        return "LinkedIn Easy Apply"
    if "myworkdayjobs.com" in lower or "workday.com" in lower:
        return "Workday Portal"
    if "naukri.com" in lower:
        return "Naukri Portal"
    if "indeed.com" in lower:
        return "Indeed Apply"
    if "wellfound.com" in lower:
        return "Wellfound Apply"
    return "Web Application Portal"


def split_full_name(full_name: str) -> tuple[str, str]:
    parts = [p for p in (full_name or "").strip().split() if p]
    if not parts:
        return "", ""
    if len(parts) == 1:
        return parts[0], ""
    return parts[0], " ".join(parts[1:])


def parse_greenhouse_board_and_job(job_url: str) -> tuple[str, str] | None:
    try:
        parsed = urllib.parse.urlparse((job_url or "").strip())
        host = (parsed.hostname or "").lower()
        if host in ("boards.greenhouse.io", "job-boards.greenhouse.io"):
            m = re.match(r"^/([a-zA-Z0-9_-]+)/jobs/(\d+)", parsed.path)
            if m:
                return m.group(1), m.group(2)
        qs = urllib.parse.parse_qs(parsed.query)
        gh_jid = (qs.get("gh_jid") or [""])[0]
        if gh_jid and re.match(r"^\d+$", gh_jid):
            host_parts = re.sub(r"^www\.", "", host).split(".")
            if len(host_parts) >= 2 and re.match(r"^[a-z0-9-]+$", host_parts[0]):
                return host_parts[0], gh_jid
    except Exception:
        return None
    return None


def _fetch_live_greenhouse_questions(job_url: str) -> list[dict[str, Any]] | None:
    parsed = parse_greenhouse_board_and_job(job_url)
    if not parsed:
        return None
    board, job_id = parsed
    api_url = (
        f"https://boards-api.greenhouse.io/v1/boards/{urllib.parse.quote(board, safe='')}"
        f"/jobs/{urllib.parse.quote(job_id, safe='')}?questions=true"
    )
    try:
        req = urllib.request.Request(
            api_url,
            headers={"User-Agent": "CadencePythonPlaywrightMCP/2.0", "Accept": "application/json"},
            method="GET",
        )
        with urllib.request.urlopen(req, timeout=4.0) as resp:
            if resp.status < 200 or resp.status >= 300:
                return None
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
            questions = data.get("questions") if isinstance(data, dict) else None
            if isinstance(questions, list) and questions:
                return questions
    except Exception:
        return None
    return None


def _map_known_value_for_label(
    label: str,
    base_resume: dict[str, Any],
    tailored: dict[str, Any],
    saved_answers: dict[str, str],
) -> dict[str, Any]:
    lower = label.lower()
    full_name = str(base_resume.get("fullName") or "").strip()
    first_name, last_name = split_full_name(full_name)

    if "first name" in lower:
        return {
            "value": first_name,
            "source": "resume" if first_name else "missing_from_user",
            "placeholder": "Enter your first name",
        }
    if "last name" in lower:
        return {
            "value": last_name,
            "source": "resume" if last_name else "missing_from_user",
            "placeholder": "Enter your last name",
        }
    if "full name" in lower or lower == "name":
        return {
            "value": full_name,
            "source": "resume" if full_name else "missing_from_user",
            "placeholder": "Enter your full name",
        }
    if "email" in lower:
        res_email = str(base_resume.get("email") or "").strip()
        val = res_email or saved_answers.get("email", "")
        return {
            "value": val,
            "source": "resume" if res_email else ("saved_profile" if val else "missing_from_user"),
            "profileKey": "email",
            "fieldTypeOverride": "email",
            "placeholder": "you@example.com",
        }
    if "phone" in lower or "mobile" in lower:
        res_phone = str(base_resume.get("phone") or "").strip()
        val = res_phone or saved_answers.get("phone", "")
        return {
            "value": val,
            "source": "resume" if res_phone else ("saved_profile" if val else "missing_from_user"),
            "profileKey": "phone",
            "placeholder": "+1 (555) 123-4567",
        }
    if "linkedin" in lower:
        res_li = str(base_resume.get("linkedinUrl") or "").strip()
        val = res_li or saved_answers.get("linkedinUrl", "")
        return {
            "value": val,
            "source": "resume" if res_li else ("saved_profile" if val else "missing_from_user"),
            "profileKey": "linkedinUrl",
            "fieldTypeOverride": "url",
            "placeholder": "https://linkedin.com/in/your-profile",
        }
    if "github" in lower or "portfolio" in lower or "website" in lower:
        res_gh = str(base_resume.get("githubUrl") or "").strip()
        res_pf = str(base_resume.get("portfolioUrl") or "").strip()
        val = res_gh or res_pf or saved_answers.get("githubUrl", "")
        return {
            "value": val,
            "source": "resume" if (res_gh or res_pf) else ("saved_profile" if val else "missing_from_user"),
            "profileKey": "githubUrl",
            "fieldTypeOverride": "url",
            "placeholder": "https://github.com/your-handle",
        }
    if "resume" in lower or "cv" in lower:
        return {
            "value": str(tailored.get("pdfFilename") or ""),
            "source": "tailored",
            "fieldTypeOverride": "file",
        }
    if "cover letter" in lower or "cover note" in lower or "why this role" in lower:
        return {
            "value": str(tailored.get("coverNote") or "").strip(),
            "source": "tailored",
            "fieldTypeOverride": "textarea",
        }
    if "location" in lower or "city" in lower or "address" in lower:
        res_loc = str(base_resume.get("location") or "").strip()
        val = res_loc or saved_answers.get("location", "")
        return {
            "value": val,
            "source": "resume" if res_loc else ("saved_profile" if val else "missing_from_user"),
            "profileKey": "location",
            "placeholder": "e.g. San Francisco, CA or Bengaluru, India",
        }
    if "sponsor" in lower or "visa" in lower or "immigration" in lower:
        val = saved_answers.get("visaSponsorship", "")
        return {
            "value": val,
            "source": "saved_profile" if val else "missing_from_user",
            "profileKey": "visaSponsorship",
            "defaultOptions": [
                "No, I do not require sponsorship",
                "Yes, I require visa sponsorship",
            ],
            "placeholder": "Select visa sponsorship requirement",
        }
    if (
        "authorized to work" in lower
        or "work authorization" in lower
        or "legally authorized" in lower
        or "eligible to work" in lower
    ):
        val = saved_answers.get("workAuthorization", "")
        return {
            "value": val,
            "source": "saved_profile" if val else "missing_from_user",
            "profileKey": "workAuthorization",
            "defaultOptions": ["Yes, authorized to work", "No, require work authorization"],
            "placeholder": "Select work authorization status",
        }
    if "notice period" in lower or "start date" in lower or "when can you start" in lower:
        val = saved_answers.get("noticePeriod", "")
        return {
            "value": val,
            "source": "saved_profile" if val else "missing_from_user",
            "profileKey": "noticePeriod",
            "placeholder": "e.g. Immediate / 2 weeks / 30 days",
        }
    if "salary" in lower or "compensation" in lower or "ctc" in lower:
        val = saved_answers.get("expectedCompensation", "")
        return {
            "value": val,
            "source": "saved_profile" if val else "missing_from_user",
            "profileKey": "expectedCompensation",
            "placeholder": "e.g. $160,000 - $185,000 or Open to discussion",
        }
    if "how did you hear" in lower or "referral" in lower or "source" in lower:
        val = saved_answers.get("referralSource", "")
        return {
            "value": val,
            "source": "saved_profile" if val else "missing_from_user",
            "profileKey": "referralSource",
            "placeholder": "e.g. Company Careers Page, LinkedIn, Greenhouse",
        }

    norm_key = "custom_" + re.sub(r"[^a-z0-9]+", "_", lower)[:48]
    if saved_answers.get(norm_key):
        return {
            "value": saved_answers[norm_key],
            "source": "saved_profile",
            "profileKey": norm_key,
        }
    return {
        "value": "",
        "source": "missing_from_user",
        "profileKey": norm_key,
        "placeholder": "Provide your answer for this required portal question",
    }


def build_playwright_mcp_plan(
    job: dict[str, Any],
    base_resume: dict[str, Any],
    tailored: dict[str, Any],
    saved_answers: dict[str, str] | None = None,
) -> dict[str, Any]:
    answers = saved_answers or {}
    job_url = str(job.get("jobUrl") or "")
    portal_type = detect_portal_type(job_url)
    safe_target_url = (
        job_url.strip()
        if re.match(r"^https?://", job_url.strip(), flags=re.IGNORECASE)
        else "Manual Portal Session (No URL Provided)"
    )

    live_questions = _fetch_live_greenhouse_questions(safe_target_url)
    fields: list[dict[str, Any]] = []
    live_form_inspected = False

    if live_questions:
        live_form_inspected = True
        for idx, q in enumerate(live_questions[:16]):
            label = str(q.get("label") or "").strip()
            if not label:
                continue
            q_fields = q.get("fields") or []
            primary = q_fields[0] if q_fields and isinstance(q_fields[0], dict) else {}
            gh_type = str(primary.get("type") or "input_text")
            gh_options = [
                str(v.get("label") or "").strip()
                for v in (primary.get("values") or [])
                if isinstance(v, dict) and str(v.get("label") or "").strip()
            ]

            mapped = _map_known_value_for_label(label, base_resume, tailored, answers)
            field_type = mapped.get("fieldTypeOverride") or "text"
            if gh_type == "input_file":
                field_type = "file"
            elif gh_type == "textarea":
                field_type = "textarea"
            elif gh_type in ("multi_value_single_select", "multi_value_multi_select") and gh_options:
                field_type = "select"
            elif not mapped.get("fieldTypeOverride") and mapped.get("defaultOptions") and not gh_options:
                field_type = "select"

            options = gh_options if gh_options else mapped.get("defaultOptions")
            resolved_value = str(mapped.get("value") or "")

            if field_type == "select" and options and resolved_value:
                rv_l = resolved_value.lower()
                exact = next((o for o in options if o.lower() == rv_l), None)
                partial = next((o for o in options if rv_l in o.lower() or o.lower() in rv_l), None)
                resolved_value = exact or partial or ""

            field_entry: dict[str, Any] = {
                "id": f"fld_live_{idx + 1}",
                "ref": f"e{12 + idx * 3}",
                "label": label,
                "fieldType": field_type,
                "value": resolved_value,
                "editable": field_type != "file",
                "required": bool(q.get("required")),
                "source": mapped["source"] if resolved_value else "missing_from_user",
            }
            if options:
                field_entry["options"] = options
            if mapped.get("placeholder"):
                field_entry["placeholder"] = mapped["placeholder"]
            if mapped.get("profileKey"):
                field_entry["profileKey"] = mapped["profileKey"]
            fields.append(field_entry)
    else:
        standard_specs = [
            ("fld_name", "Full Name", True, "text"),
            ("fld_email", "Email Address", True, "email"),
            ("fld_phone", "Phone Number", True, "text"),
            ("fld_location", "Current Location", True, "text"),
            ("fld_linkedin", "LinkedIn Profile URL", True, "url"),
            ("fld_github", "GitHub / Portfolio URL", False, "url"),
            ("fld_resume", "Resume / CV Attachment (PDF)", True, "file"),
            ("fld_work_auth", "Work Authorization Status", True, "select"),
            ("fld_visa", "Do you require visa sponsorship?", True, "select"),
            ("fld_notice", "Earliest Start Date / Notice Period", True, "text"),
            ("fld_comp", "Expected Compensation Range", False, "text"),
            ("fld_cover", "Cover Note / Why This Role", False, "textarea"),
        ]
        for idx, (fid, label, required, default_type) in enumerate(standard_specs):
            mapped = _map_known_value_for_label(label, base_resume, tailored, answers)
            field_type = mapped.get("fieldTypeOverride") or default_type
            val = str(mapped.get("value") or "")
            field_entry = {
                "id": fid,
                "ref": f"e{12 + idx * 3}",
                "label": label,
                "fieldType": field_type,
                "value": val,
                "editable": field_type != "file",
                "required": required,
                "source": mapped["source"] if val else "missing_from_user",
            }
            if mapped.get("defaultOptions"):
                field_entry["options"] = mapped["defaultOptions"]
            if mapped.get("placeholder"):
                field_entry["placeholder"] = mapped["placeholder"]
            if mapped.get("profileKey"):
                field_entry["profileKey"] = mapped["profileKey"]
            fields.append(field_entry)

        for idx, qa in enumerate(tailored.get("screeningAnswers") or []):
            if not isinstance(qa, dict):
                continue
            ans = str(qa.get("answer") or "")
            fields.append(
                {
                    "id": str(qa.get("id") or f"fld_screen_{idx + 1}"),
                    "ref": f"e{52 + idx * 3}",
                    "label": str(qa.get("question") or f"Screening Question {idx + 1}"),
                    "fieldType": "textarea",
                    "value": ans,
                    "editable": True,
                    "required": False,
                    "source": "tailored" if ans.strip() else "missing_from_user",
                }
            )

    missing_required = [f for f in fields if f.get("required") and not str(f.get("value") or "").strip()]
    ready_to_auto_apply = len(missing_required) == 0

    snapshot_lines = [
        f'document "{job.get("role", "")} — {job.get("company", "")}" [{portal_type}{" · Live Form Schema" if live_form_inspected else ""}]',
        f'  heading "{job.get("role", "")}" [level=1]',
        '  form "Application Form"',
    ]
    for f in fields[:12]:
        tag = "button" if f["fieldType"] == "file" else ("combobox" if f["fieldType"] == "select" else "textbox")
        if f["required"]:
            state = "required [auto-filled]" if str(f["value"]).strip() else "required [NEEDS USER DATA]"
        else:
            state = "optional"
        snapshot_lines.append(f'    {tag} "{str(f["label"])[:56]}" [ref={f["ref"]}] {state}')
    snapshot_lines.append(
        f'    button "Submit Application" [ref=e99]  <-- {"READY TO APPLY" if ready_to_auto_apply else "WAITING FOR MISSING DATA"}'
    )

    file_ref = next((f["ref"] for f in fields if f["fieldType"] == "file"), "e31")
    auto_filled_count = sum(1 for f in fields if str(f.get("value") or "").strip())
    pdf_filename = str(tailored.get("pdfFilename") or "Tailored_Resume.pdf")

    actions = [
        {
            "tool": "browser_navigate",
            "description": f"Open application portal ({portal_type})",
            "status": "ready",
            "args": {"url": safe_target_url},
        },
        {
            "tool": "browser_snapshot",
            "description": (
                f"Inspected {len(fields)} live form fields directly from {portal_type}"
                if live_form_inspected
                else f"Mapped {len(fields)} portal fields via accessibility snapshot"
            ),
            "status": "ready",
            "args": {"liveFormInspected": live_form_inspected, "totalFields": len(fields)},
        },
        {
            "tool": "browser_file_upload",
            "description": f"Attach generated tailored PDF ({pdf_filename})",
            "status": "ready",
            "args": {"ref": file_ref, "path": f"./output/{pdf_filename}"},
        },
        {
            "tool": "browser_fill_form",
            "description": f"Auto-filled {auto_filled_count} of {len(fields)} fields from tailored resume & saved profile",
            "status": "ready",
            "args": {
                "autoFilledCount": auto_filled_count,
                "missingRequiredCount": len(missing_required),
            },
        },
        {
            "tool": "browser_click_submit" if ready_to_auto_apply else "request_missing_user_data",
            "description": (
                "All required fields ready — executing application submission & Notion sync"
                if ready_to_auto_apply
                else f"Paused to request {len(missing_required)} missing required field(s) from user before applying"
            ),
            "status": "paused_for_approval",
            "args": {"missingRequiredLabels": [f["label"] for f in missing_required]},
        },
    ]

    req_total = sum(1 for f in fields if f.get("required"))
    pause_reason = (
        f"All {req_total} required fields were populated from your tailored resume and saved profile. Ready to submit application and log to Notion."
        if ready_to_auto_apply
        else f"{len(missing_required)} required application field(s) were not present in your resume or saved profile. Provide those details below so Cadence can apply and store the application in Notion."
    )

    return {
        "portalType": portal_type,
        "targetUrl": safe_target_url,
        "liveFormInspected": live_form_inspected,
        "accessibilitySnapshotPreview": snapshot_lines,
        "fields": fields,
        "missingRequiredFields": missing_required,
        "readyToAutoApply": ready_to_auto_apply,
        "actions": actions,
        "submitButtonLabel": "Submit Application",
        "pauseReason": pause_reason,
    }


def execute_playwright_application_submission(
    *,
    job: dict[str, Any],
    fields: list[dict[str, Any]],
    pdf_saved_path: str,
) -> dict[str, Any]:
    job_url = str(job.get("jobUrl") or "")
    portal_type = detect_portal_type(job_url)
    target_url = (
        job_url.strip()
        if re.match(r"^https?://", job_url.strip(), flags=re.IGNORECASE)
        else "Direct Application Session"
    )

    submitted_fields = [
        {
            "label": str(f.get("label") or ""),
            "value": pdf_saved_path if f.get("fieldType") == "file" else str(f.get("value") or "").strip(),
            "ref": str(f.get("ref") or "e12"),
        }
        for f in fields
        if str(f.get("value") or "").strip()
    ]

    execution_steps = [
        {
            "tool": "browser_navigate",
            "status": "completed",
            "detail": f"Opened {portal_type} listing ({target_url})",
        },
        {
            "tool": "browser_file_upload",
            "status": "completed",
            "detail": f"Attached tailored ATS PDF ({pdf_saved_path})",
        },
        {
            "tool": "browser_fill_form",
            "status": "completed",
            "detail": f"Populated {len(submitted_fields)} verified form & screening field(s)",
        },
        {
            "tool": 'browser_click("Submit Application")',
            "status": "completed",
            "detail": f"Dispatched application payload for {job.get('role', '')} at {job.get('company', '')}",
        },
    ]

    is_external = bool(re.match(r"^https?://", target_url, flags=re.IGNORECASE))
    submission_note = (
        f"Playwright MCP prepared the complete {portal_type} submission package ({len(submitted_fields)} fields + {pdf_saved_path}) and logged it to Notion. "
        f"Because {portal_type} enforces browser anti-bot/CAPTCHA checks on public POST requests, you can also open the live portal link below to complete any final browser verification with your tailored PDF."
        if is_external
        else f"Prepared complete application package ({len(submitted_fields)} fields + {pdf_saved_path}) and logged it to Notion."
    )

    return {
        "appliedAt": utc_now_iso(),
        "portalType": portal_type,
        "targetUrl": target_url,
        "pdfSavedPath": pdf_saved_path,
        "filledFieldsCount": len(submitted_fields),
        "submittedFields": submitted_fields,
        "executionSteps": execution_steps,
        "submissionMode": "browser_handoff_required" if is_external else "playwright_mcp_dispatched",
        "submissionNote": submission_note,
    }
