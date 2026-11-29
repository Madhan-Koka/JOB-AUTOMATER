"""Unit, MCP JSON-RPC, and HTTP integration tests for the Cadence Python backend."""

from __future__ import annotations

import json
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

from backend.app import CadenceRequestHandler
from backend.mcp_server import handle_jsonrpc_message
from backend.notion_mcp import extract_notion_id
from backend.pdf_generator import build_safe_pdf_filename, generate_tailored_resume_pdf
from backend.playwright_mcp import (
    build_playwright_mcp_plan,
    detect_portal_type,
    execute_playwright_application_submission,
    parse_greenhouse_board_and_job,
)
from backend.portal_scraper import (
    match_best_preferred_role,
    matches_location_filter,
    parse_location_filters,
    select_base_resume_deterministic,
)
from backend.validation import ValidationError, validate_base_resume, validate_job_input


class CadenceUnitTests(unittest.TestCase):
    def test_extract_notion_id_from_url_and_uuid(self) -> None:
        raw_url = "https://www.notion.so/workspace/Job-Tracking-eaad0daaccae4e9885e6e19a0bbae7ae?v=123"
        self.assertEqual(extract_notion_id(raw_url), "eaad0daa-ccae-4e98-85e6-e19a0bbae7ae")
        self.assertEqual(
            extract_notion_id("eaad0daa-ccae-4e98-85e6-e19a0bbae7ae"),
            "eaad0daa-ccae-4e98-85e6-e19a0bbae7ae",
        )
        self.assertIsNone(extract_notion_id("not-an-id"))

    def test_location_filter_aliases(self) -> None:
        sf_terms = parse_location_filters("San Francisco")
        self.assertTrue(matches_location_filter("SF / Bay Area (Hybrid)", sf_terms))
        self.assertFalse(matches_location_filter("London, UK", sf_terms))

        in_terms = parse_location_filters("Bengaluru")
        self.assertTrue(matches_location_filter("Bangalore, India", in_terms))
        self.assertEqual(parse_location_filters("Any"), [])

    def test_preferred_role_matching(self) -> None:
        roles = ["Data Engineer", "Frontend Engineer", "Product Designer"]
        matched = match_best_preferred_role(
            "Senior Frontend Engineer (React)", "Build web UI interfaces", roles
        )
        self.assertEqual(matched, "Frontend Engineer")

    def test_deterministic_resume_selector(self) -> None:
        library = [
            {
                "id": "r1",
                "name": "Data Platform",
                "targetTrack": "Data Engineering",
                "headline": "Data Engineer",
                "tags": ["Python", "Spark", "SQL"],
                "skills": ["Python", "SQL", "Airflow", "dbt"],
                "summary": "Data pipelines and analytics warehousing.",
            },
            {
                "id": "r2",
                "name": "UI Systems",
                "targetTrack": "Frontend",
                "headline": "Frontend Engineer",
                "tags": ["React", "CSS"],
                "skills": ["React", "Accessibility", "Design Systems"],
                "summary": "Frontend architecture and responsive design systems.",
            },
        ]
        sel = select_base_resume_deterministic("Senior Python Data Engineer SQL Airflow", library)
        self.assertEqual(sel["selectedResumeId"], "r1")

    def test_greenhouse_url_parsing_and_portal_detection(self) -> None:
        self.assertEqual(
            parse_greenhouse_board_and_job("https://boards.greenhouse.io/stripe/jobs/7123456"),
            ("stripe", "7123456"),
        )
        self.assertEqual(detect_portal_type("https://jobs.lever.co/spotify/abc"), "Lever ATS")
        self.assertEqual(detect_portal_type("https://jobs.ashbyhq.com/notion/123"), "Ashby ATS")

    def test_playwright_plan_flags_missing_required_fields_and_executes(self) -> None:
        resume = {
            "id": "r_test",
            "name": "Python Profile",
            "fullName": "Jane Doe",
            "email": "jane@example.com",
            "phone": "",
            "location": "Remote",
            "linkedinUrl": "",
            "githubUrl": "https://github.com/janedoe",
        }
        tailored = {
            "pdfFilename": "Jane_Doe_Acme_SWE.pdf",
            "coverNote": "Excited to contribute to the backend platform team.",
            "screeningAnswers": [],
        }
        job = {
            "company": "Acme Corp",
            "role": "Backend Engineer",
            "jobUrl": "https://jobs.lever.co/acme/123",
            "location": "Remote",
            "jobDescription": "Python backend engineering role building distributed APIs.",
        }
        plan = build_playwright_mcp_plan(job, resume, tailored, saved_answers={})
        self.assertFalse(plan["readyToAutoApply"])
        self.assertGreater(len(plan["missingRequiredFields"]), 0)

        exec_res = execute_playwright_application_submission(
            job=job,
            fields=plan["fields"],
            pdf_saved_path="./output/Jane_Doe_Acme_SWE.pdf",
        )
        self.assertEqual(exec_res["portalType"], "Lever ATS")
        self.assertEqual(exec_res["pdfSavedPath"], "./output/Jane_Doe_Acme_SWE.pdf")

    def test_pure_python_pdf_generation(self) -> None:
        resume = {
            "fullName": "Jane Doe",
            "headline": "Backend Software Engineer",
            "email": "jane@example.com",
            "phone": "+1 555 010 2020",
            "location": "Remote",
            "summary": "Python backend engineer building reliable distributed APIs.",
            "skills": ["Python", "PostgreSQL", "Docker"],
            "experience": [
                {
                    "id": "exp_1",
                    "company": "Acme Corp",
                    "role": "Backend Engineer",
                    "location": "Remote",
                    "period": "2022 - Present",
                    "bullets": ["Designed high-throughput Python APIs handling 10k RPS."],
                }
            ],
            "education": [
                {
                    "id": "edu_1",
                    "institution": "State University",
                    "degree": "B.S. Computer Science",
                    "period": "2022",
                }
            ],
        }
        tailored = {
            "tailoredSummary": "Python engineer experienced with distributed APIs and cloud backends.",
            "emphasizedSkills": ["Python", "PostgreSQL"],
            "tailoredExperience": [],
        }
        pdf_bytes = generate_tailored_resume_pdf(resume, tailored)
        self.assertTrue(pdf_bytes.startswith(b"%PDF-1.4"))
        self.assertIn(b"%%EOF", pdf_bytes[-32:])
        self.assertGreater(len(pdf_bytes), 500)
        self.assertEqual(
            build_safe_pdf_filename("Jane Doe", "Acme Corp", "Senior Python Engineer"),
            "Jane_Doe_Acme_Corp_Senior_Python_Engineer.pdf",
        )

    def test_validation_rejects_short_jd_and_empty_profile(self) -> None:
        with self.assertRaises(ValidationError):
            validate_base_resume({"name": "", "fullName": ""})
        with self.assertRaises(ValidationError):
            validate_job_input({"company": "Acme", "role": "SWE", "jobDescription": "too short"})


class CadenceMcpProtocolTests(unittest.TestCase):
    def test_mcp_initialize_and_tools_list(self) -> None:
        init_resp = handle_jsonrpc_message({"jsonrpc": "2.0", "id": 1, "method": "initialize"})
        self.assertIsNotNone(init_resp)
        assert init_resp is not None
        self.assertEqual(init_resp["result"]["serverInfo"]["name"], "cadence-python-mcp")

        list_resp = handle_jsonrpc_message({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        self.assertIsNotNone(list_resp)
        assert list_resp is not None
        tool_names = [t["name"] for t in list_resp["result"]["tools"]]
        self.assertIn("search_preferred_roles", tool_names)
        self.assertIn("scrape_job_opening", tool_names)
        self.assertIn("notion_log_application", tool_names)

    def test_mcp_tool_call_list_resumes(self) -> None:
        resp = handle_jsonrpc_message(
            {
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {"name": "list_resume_profiles", "arguments": {}},
            }
        )
        self.assertIsNotNone(resp)
        assert resp is not None
        self.assertFalse(resp["result"]["isError"])
        payload = json.loads(resp["result"]["content"][0]["text"])
        self.assertIn("resumes", payload)


class CadenceHttpServerTests(unittest.TestCase):
    server: ThreadingHTTPServer
    thread: threading.Thread
    base_url: str

    @classmethod
    def setUpClass(cls) -> None:
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), CadenceRequestHandler)
        port = cls.server.server_address[1]
        cls.base_url = f"http://127.0.0.1:{port}"
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()

    def test_health_and_mcp_tools_endpoints(self) -> None:
        with urllib.request.urlopen(f"{self.base_url}/api/health", timeout=5) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            self.assertTrue(data["ok"])
            self.assertEqual(data["runtime"], "python")

        with urllib.request.urlopen(f"{self.base_url}/api/mcp/tools", timeout=5) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            self.assertGreaterEqual(len(data["tools"]), 4)

    def test_python_kit_and_resume_crud_roundtrip(self) -> None:
        with urllib.request.urlopen(f"{self.base_url}/api/python-kit", timeout=5) as resp:
            kit = json.loads(resp.read().decode("utf-8"))
            self.assertGreaterEqual(len(kit["files"]), 4)

        create_req = urllib.request.Request(
            f"{self.base_url}/api/resumes",
            data=json.dumps(
                {
                    "name": "Temp Unit Test Profile",
                    "fullName": "Unit Tester",
                    "preferredRoles": ["Python Developer"],
                    "skills": ["Python"],
                    "experience": [],
                    "education": [],
                }
            ).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(create_req, timeout=5) as resp:
            self.assertEqual(resp.status, 201)
            created = json.loads(resp.read().decode("utf-8"))["resume"]

        try:
            self.assertEqual(created["preferredRoles"], ["Python Developer"])
        finally:
            del_req = urllib.request.Request(
                f"{self.base_url}/api/resumes/{created['id']}", method="DELETE"
            )
            with urllib.request.urlopen(del_req, timeout=5) as resp:
                self.assertEqual(resp.status, 200)


if __name__ == "__main__":
    unittest.main()
