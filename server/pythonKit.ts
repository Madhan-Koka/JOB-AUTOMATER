import type { BaseResumeProfile, PythonKitFile } from '../src/types.ts';

export function generatePythonStarterKit(resumes: BaseResumeProfile[]): PythonKitFile[] {
  const agentPy = `"""
Cadence — Gemini + Multi-MCP Job Application Agent
Orchestrates Google Gemini (google-genai), Official Notion MCP (@notionhq/notion-mcp-server),
and Playwright MCP (@playwright/mcp) with a JSON Resume Library and Job Match Scoring gate.
"""

import asyncio
import json
import os
from pathlib import Path
from typing import Literal
from pydantic import BaseModel, Field
from google import genai
from google.genai import types
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

client = genai.Client(api_key=os.environ["GEMINI_API_KEY"])


class ResumeSelection(BaseModel):
    selected_resume_id: str
    rationale: str


class GapSkill(BaseModel):
    skill: str
    priority: Literal["required", "preferred"]
    note: str


class JobMatchScore(BaseModel):
    match_score: int = Field(ge=0, le=100)
    recommendation: Literal["proceed", "borderline", "skip"]
    matched_strengths: list[str]
    gap_skills: list[GapSkill]


class TailoredResumeOutput(BaseModel):
    tailored_summary: str
    tailored_bullets: list[str]
    cover_note: str


def load_resume_library(path: str = "resumes_library.json") -> list[dict]:
    return json.loads(Path(path).read_text(encoding="utf-8"))


def select_best_base_resume(job_title: str, job_description: str, library: list[dict]) -> dict:
    """Step 2: Gemini 4 Flash selects the closest base resume from the JSON library."""
    catalog = [
        {
            "id": r["id"],
            "name": r["name"],
            "targetTrack": r.get("targetTrack", ""),
            "skills": r.get("skills", []),
            "summary": r.get("summary", ""),
        }
        for r in library
    ]
    response = client.models.generate_content(
        model="gemini-4-hydrogen",
        contents=(
            f"Job Title: {job_title}\\n"
            f"Job Description:\\n{job_description}\\n\\n"
            f"Resume Library:\\n{json.dumps(catalog, indent=2)}\\n\\n"
            "Select the single most relevant base resume ID for this role."
        ),
        config=types.GenerateContentConfig(
            response_mime_type="application/json",
            response_schema=ResumeSelection,
        ),
    )
    selection = ResumeSelection.model_validate_json(response.text)
    print(f"[Resume Library] Selected: {selection.selected_resume_id} — {selection.rationale}")
    return next((r for r in library if r["id"] == selection.selected_resume_id), library[0])


def scrape_jobs_across_portals(query: str, location: str, portals: list[str]) -> str:
    """Step 3: Discover live job openings across multiple portals using Gemini Google Search grounding."""
    portal_list = ", ".join(portals)
    response = client.models.generate_content(
        model="gemini-4-hydrogen",
        contents=(
            f"Find active job openings for '{query}' in '{location}' across these portals: {portal_list}. "
            "List company, role title, portal, location, direct posting URL, and key requirements."
        ),
        config=types.GenerateContentConfig(
            tools=[types.Tool(google_search=types.GoogleSearch())],
        ),
    )
    return response.text or ""


def score_job_match(job_title: str, job_description: str, base_resume: dict) -> JobMatchScore:
    """Step 4: Gemini 4 Flash computes 0-100 match score and Gap Skills before tailoring."""
    response = client.models.generate_content(
        model="gemini-4-hydrogen",
        contents=(
            f"Evaluate candidate fit strictly against the base resume JSON.\\n"
            f"Job Title: {job_title}\\nJob Description:\\n{job_description}\\n\\n"
            f"Base Resume JSON:\\n{json.dumps(base_resume, indent=2)}"
        ),
        config=types.GenerateContentConfig(
            response_mime_type="application/json",
            response_schema=JobMatchScore,
        ),
    )
    return JobMatchScore.model_validate_json(response.text)


def tailor_resume_ats(job_title: str, job_description: str, base_resume: dict) -> TailoredResumeOutput:
    """Step 5: Gemini 4 Flash (Deep) rewrites summary & bullets with strict anti-hallucination rules."""
    response = client.models.generate_content(
        model="gemini-4-hydrogen",
        contents=(
            "Rewrite the professional summary and experience bullets to align with exact JD keywords. "
            "NEVER invent companies, roles, metrics, or skills not present in the base resume JSON.\\n\\n"
            f"Role: {job_title}\\nJD:\\n{job_description}\\n\\n"
            f"Base Resume:\\n{json.dumps(base_resume, indent=2)}"
        ),
        config=types.GenerateContentConfig(
            response_mime_type="application/json",
            response_schema=TailoredResumeOutput,
        ),
    )
    return TailoredResumeOutput.model_validate_json(response.text)


async def run_job_agent(company: str, role: str, job_url: str, job_description: str, min_score: int = 65):
    notion_headers = json.dumps({
        "Authorization": f"Bearer {os.environ['NOTION_TOKEN']}",
        "Notion-Version": "2025-09-03",
    })
    notion_server = StdioServerParameters(
        command="npx",
        args=["-y", "@notionhq/notion-mcp-server"],
        env={"OPENAPI_MCP_HEADERS": notion_headers},
    )

    library = load_resume_library()
    base_resume = select_best_base_resume(role, job_description, library)
    match = score_job_match(role, job_description, base_resume)

    print(f"[Job Match Score] {match.match_score}% ({match.recommendation})")
    print(f"[Gap Skills] {[g.skill for g in match.gap_skills]}")

    if match.match_score < min_score:
        choice = input(f"Score {match.match_score}% is below threshold ({min_score}%). Proceed anyway? [y/N]: ")
        if choice.strip().lower() != "y":
            print("Skipped role cleanly.")
            return

    tailored = tailor_resume_ats(role, job_description, base_resume)
    pdf_path = f"./output/{company.replace(' ', '_')}_{role.replace(' ', '_')}.pdf"

    # Human-in-the-Loop Gate before final submission & Notion logging
    print("\\n--- HUMAN-IN-THE-LOOP APPROVAL GATE ---")
    print("Tailored Summary:", tailored.tailored_summary)
    approve = input("Approve application and log to Notion via Notion MCP? [y/N]: ")
    if approve.strip().lower() != "y":
        print("Paused/discarded before submission.")
        return

    async with stdio_client(notion_server) as (read, write):
        async with ClientSession(read, write) as mcp_session:
            await mcp_session.initialize()

            response = await client.aio.models.generate_content(
                model="gemini-4-hydrogen",
                contents=f"""
                1. Search my Notion 'Job Applications' database to verify no duplicate exists for: {company} - {role}.
                2. If it does NOT exist, create a new page with:
                   - Role: {role}
                   - Company: {company}
                   - Base Resume: {base_resume['name']}
                   - Status: Applied
                   - Match Score: {match.match_score}
                   - Job URL: {job_url}
                   - PDF Path: {pdf_path}
                3. Inside the Notion page body markdown, write the Gap Skills, Tailored Summary, Tailored Bullets, and Cover Note:
                   Gap Skills: {[g.skill for g in match.gap_skills]}
                   Summary: {tailored.tailored_summary}
                   Bullets: {tailored.tailored_bullets}
                   Cover Note: {tailored.cover_note}
                """,
                config=types.GenerateContentConfig(
                    tools=[mcp_session],
                ),
            )
            print(response.text)


if __name__ == "__main__":
    asyncio.run(
        run_job_agent(
            company="Acme AI",
            role="Senior AI Systems Engineer",
            job_url="https://boards.greenhouse.io/acmeai/jobs/12345",
            job_description="Seeking a backend & AI engineer experienced with Python, Gemini, and MCP servers.",
        )
    )
`;

  const mcpConfigJson = JSON.stringify(
    {
      mcpServers: {
        notion: {
          command: 'npx',
          args: ['-y', '@notionhq/notion-mcp-server'],
          env: {
            NOTION_TOKEN: '${NOTION_TOKEN}',
            OPENAPI_MCP_HEADERS:
              '{"Authorization": "Bearer ${NOTION_TOKEN}", "Notion-Version": "2025-09-03"}',
          },
        },
        playwright: {
          command: 'npx',
          args: ['-y', '@playwright/mcp@latest'],
        },
      },
    },
    null,
    2,
  );

  const requirementsTxt = [
    'google-genai>=1.15.0',
    'mcp>=1.8.0',
    'pydantic>=2.10.0',
    'pymupdf>=1.25.0',
    'weasyprint>=63.0',
    'python-dotenv>=1.0.1',
  ].join('\n');

  const readmeMd = `# Cadence — Multi-MCP Job Application Agent (Gemini + Notion MCP + Playwright MCP)

An end-to-end AI job application orchestrator powered by **Google Gemini** (\`google-genai\`), a **JSON Resume Library**, an upfront **Job Match Scoring** decision gate, **Official Notion MCP**, and **Playwright MCP**.

## Architecture

\`\`\`text
Role Search / URL ──► [1. Notion MCP: notion-search] (Deduplication Check)
                             │
                             ▼
                      [2. Gemini 4 Flash]         ──► Scans resumes_library.json & picks best base resume
                             │
                             ▼
                      [3. Playwright + Search]    ──► Scrapes live job openings across LinkedIn, Greenhouse, Lever, Ashby, Naukri, Indeed, Wellfound
                             │ (User selects opening)
                             ▼
                      [4. Gemini 4 Flash]         ──► Job Match Scoring (0–100%) + Gap Skills Gate
                             │ (User approves if >= threshold)
                             ▼
                      [5. Gemini 4 Flash (Deep)]  ──► Anti-Hallucination ATS Tailoring + PDF Build
                             │
                             ▼
                      [6. Playwright MCP]         ──► Accessibility Snapshot + Form Fill + HARD PAUSE
                             │ (Manual Review & Approval)
                             ▼
                      [7. Notion MCP]             ──► notion-create-pages (Row + Tailored Body Markdown)
\`\`\`

## Quick Start

1. Create a scoped Notion internal integration (\`ntn_...\`) under **Settings → Connections → Develop or manage integrations**.
2. Share **only** your single \`Job Applications\` database with that integration (never grant workspace-wide access).
3. Export environment variables:
   \`\`\`bash
   export GEMINI_API_KEY="your-gemini-key"
   export NOTION_TOKEN="ntn_your_scoped_token"
   export NOTION_DATABASE_ID="your-32-char-database-id"
   \`\`\`
4. Install Python dependencies and run:
   \`\`\`bash
   pip install -r requirements.txt
   python agent.py
   \`\`\`
`;

  return [
    {
      filename: 'agent.py',
      language: 'python',
      description: 'Main Python Multi-MCP orchestrator with Resume Library auto-selection and Match Scoring gate.',
      content: agentPy,
    },
    {
      filename: 'mcp_config.json',
      language: 'json',
      description: 'Standardized MCP client config for @notionhq/notion-mcp-server and @playwright/mcp.',
      content: mcpConfigJson,
    },
    {
      filename: 'resumes_library.json',
      language: 'json',
      description: 'Live export of your current JSON Resume Library profiles.',
      content: JSON.stringify(resumes, null, 2),
    },
    {
      filename: 'requirements.txt',
      language: 'text',
      description: 'Python SDK dependencies (google-genai, mcp, pydantic, pymupdf, weasyprint).',
      content: requirementsTxt,
    },
    {
      filename: 'README.md',
      language: 'markdown',
      description: 'GitHub-ready documentation highlighting Multi-MCP orchestration and Notion permission scoping.',
      content: readmeMd,
    },
  ];
}
