"""Pure-Python ATS-compliant single-column PDF 1.4 resume generator (zero external dependencies)."""

from __future__ import annotations

import re
import zlib
from typing import Any

PAGE_WIDTH = 612.0   # US Letter width in points
PAGE_HEIGHT = 792.0  # US Letter height in points
MARGIN_X = 48.0
MARGIN_TOP = 48.0
MARGIN_BOTTOM = 48.0
CONTENT_WIDTH = PAGE_WIDTH - MARGIN_X * 2.0

# RGB colors (0.0 - 1.0)
INK_DARK = (0.11, 0.10, 0.09)
INK_MUTED = (0.35, 0.33, 0.31)
ACCENT_PINE = (0.12, 0.30, 0.23)
RULE_COLOR = (0.86, 0.85, 0.82)

# Approximate Helvetica character width table (fraction of font size) for accurate line wrapping
_NARROW_CHARS = set("ijlI1.,;:'|!()[]` ")
_WIDE_CHARS = set("mwMW@#%&QOGD")


def sanitize_pdf_text(text: str) -> str:
    if not text:
        return ""
    cleaned = (
        text.replace("\u2018", "'")
        .replace("\u2019", "'")
        .replace("\u201c", '"')
        .replace("\u201d", '"')
        .replace("\u2013", "-")
        .replace("\u2014", "-")
        .replace("\u2022", "-")
        .replace("\u00a0", " ")
    )
    return re.sub(r"[^\x20-\x7E]", "", cleaned)


def _escape_pdf_literal(text: str) -> str:
    return text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def estimate_text_width(text: str, font_size: float, bold: bool = False) -> float:
    scale = 1.05 if bold else 1.0
    total = 0.0
    for ch in text:
        if ch in _NARROW_CHARS:
            total += 0.28
        elif ch in _WIDE_CHARS:
            total += 0.76
        elif ch.isupper():
            total += 0.66
        else:
            total += 0.53
    return total * font_size * scale


def wrap_text(text: str, font_size: float, max_width: float, bold: bool = False) -> list[str]:
    clean = sanitize_pdf_text(text).strip()
    if not clean:
        return []
    words = clean.split()
    lines: list[str] = []
    current = ""
    for word in words:
        candidate = f"{current} {word}" if current else word
        if estimate_text_width(candidate, font_size, bold=bold) <= max_width:
            current = candidate
        else:
            if current:
                lines.append(current)
            current = word
    if current:
        lines.append(current)
    return lines


def build_safe_pdf_filename(full_name: str, company: str, role: str) -> str:
    def slug(value: str) -> str:
        s = re.sub(r"[^a-zA-Z0-9]+", "_", value or "").strip("_")[:32]
        return s or "Candidate"

    return f"{slug(full_name)}_{slug(company)}_{slug(role)}.pdf"


class _PdfCanvas:
    """Minimal multi-page PDF 1.4 writer with standard Helvetica and Helvetica-Bold Type1 fonts."""

    def __init__(self) -> None:
        self.pages: list[list[str]] = [[]]
        self.cursor_y: float = PAGE_HEIGHT - MARGIN_TOP

    @property
    def _ops(self) -> list[str]:
        return self.pages[-1]

    def ensure_space(self, needed: float) -> None:
        if self.cursor_y - needed < MARGIN_BOTTOM:
            self.pages.append([])
            self.cursor_y = PAGE_HEIGHT - MARGIN_TOP

    def draw_text(
        self,
        text: str,
        x: float,
        y: float,
        size: float,
        bold: bool = False,
        color: tuple[float, float, float] = INK_DARK,
    ) -> None:
        safe = _escape_pdf_literal(sanitize_pdf_text(text))
        font_ref = "/F2" if bold else "/F1"
        r, g, b = color
        self._ops.append(
            f"BT {font_ref} {size:.2f} Tf {r:.3f} {g:.3f} {b:.3f} rg 1 0 0 1 {x:.2f} {y:.2f} Tm ({safe}) Tj ET"
        )

    def draw_line(
        self,
        x1: float,
        y1: float,
        x2: float,
        y2: float,
        thickness: float = 0.75,
        color: tuple[float, float, float] = RULE_COLOR,
    ) -> None:
        r, g, b = color
        self._ops.append(
            f"q {r:.3f} {g:.3f} {b:.3f} RG {thickness:.2f} w {x1:.2f} {y1:.2f} m {x2:.2f} {y2:.2f} l S Q"
        )

    def draw_section_heading(self, title: str) -> None:
        self.ensure_space(28.0)
        self.cursor_y -= 8.0
        self.draw_text(title.upper(), MARGIN_X, self.cursor_y, 9.5, bold=True, color=ACCENT_PINE)
        self.cursor_y -= 5.0
        self.draw_line(MARGIN_X, self.cursor_y, PAGE_WIDTH - MARGIN_X, self.cursor_y)
        self.cursor_y -= 12.0

    def to_bytes(self) -> bytes:
        objects: list[bytes] = []

        def add_obj(body: bytes) -> int:
            objects.append(body)
            return len(objects)

        # 1: Catalog, 2: Pages (placeholders updated after page objects are built)
        add_obj(b"")
        add_obj(b"")

        # 3: Helvetica Regular, 4: Helvetica Bold
        f1_id = add_obj(
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
        )
        f2_id = add_obj(
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>"
        )

        page_ids: list[int] = []
        for ops in self.pages:
            stream_raw = "\n".join(ops).encode("latin-1", errors="ignore")
            compressed = zlib.compress(stream_raw)
            content_id = add_obj(
                f"<< /Length {len(compressed)} /Filter /FlateDecode >>\nstream\n".encode("ascii")
                + compressed
                + b"\nendstream"
            )
            page_dict = (
                f"<< /Type /Page /Parent 2 0 R "
                f"/MediaBox [0 0 {PAGE_WIDTH:.0f} {PAGE_HEIGHT:.0f}] "
                f"/Resources << /Font << /F1 {f1_id} 0 R /F2 {f2_id} 0 R >> >> "
                f"/Contents {content_id} 0 R >>"
            ).encode("ascii")
            page_ids.append(add_obj(page_dict))

        kids_str = " ".join(f"{pid} 0 R" for pid in page_ids)
        objects[0] = b"<< /Type /Catalog /Pages 2 0 R >>"
        objects[1] = f"<< /Type /Pages /Kids [{kids_str}] /Count {len(page_ids)} >>".encode("ascii")

        out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
        offsets: list[int] = [0]
        for idx, body in enumerate(objects, start=1):
            offsets.append(len(out))
            out.extend(f"{idx} 0 obj\n".encode("ascii"))
            out.extend(body)
            out.extend(b"\nendobj\n")

        xref_offset = len(out)
        out.extend(f"xref\n0 {len(objects) + 1}\n".encode("ascii"))
        out.extend(b"0000000000 65535 f \n")
        for off in offsets[1:]:
            out.extend(f"{off:010d} 00000 n \n".encode("ascii"))

        out.extend(
            (
                f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\n"
                f"startxref\n{xref_offset}\n%%EOF\n"
            ).encode("ascii")
        )
        return bytes(out)


def generate_tailored_resume_pdf(
    base_resume: dict[str, Any],
    tailored: dict[str, Any],
) -> bytes:
    """Build a crisp single-column ATS-parseable tailored resume PDF."""
    canvas = _PdfCanvas()

    full_name = str(base_resume.get("fullName") or "Candidate")
    canvas.draw_text(full_name, MARGIN_X, canvas.cursor_y, 20.0, bold=True, color=INK_DARK)
    canvas.cursor_y -= 16.0

    headline = str(base_resume.get("headline") or "").strip()
    if headline:
        canvas.draw_text(headline, MARGIN_X, canvas.cursor_y, 10.5, bold=False, color=ACCENT_PINE)
        canvas.cursor_y -= 14.0

    linkedin = re.sub(r"^https?://", "", str(base_resume.get("linkedinUrl") or "").strip())
    github = re.sub(r"^https?://", "", str(base_resume.get("githubUrl") or "").strip())
    contact_items = [
        item
        for item in [
            str(base_resume.get("location") or "").strip(),
            str(base_resume.get("email") or "").strip(),
            str(base_resume.get("phone") or "").strip(),
            linkedin,
            github,
        ]
        if item
    ]
    for line in wrap_text("  |  ".join(contact_items), 8.8, CONTENT_WIDTH):
        canvas.draw_text(line, MARGIN_X, canvas.cursor_y, 8.8, bold=False, color=INK_MUTED)
        canvas.cursor_y -= 12.0

    # Professional Summary
    canvas.draw_section_heading("Professional Summary")
    summary_text = str(tailored.get("tailoredSummary") or base_resume.get("summary") or "")
    for line in wrap_text(summary_text, 9.8, CONTENT_WIDTH):
        canvas.ensure_space(14.0)
        canvas.draw_text(line, MARGIN_X, canvas.cursor_y, 9.8, bold=False, color=INK_DARK)
        canvas.cursor_y -= 13.5

    # Skills
    seen_skills: set[str] = set()
    merged_skills: list[str] = []
    for raw_skill in list(tailored.get("emphasizedSkills") or []) + list(base_resume.get("skills") or []):
        s = str(raw_skill or "").strip()
        if s and s.lower() not in seen_skills:
            seen_skills.add(s.lower())
            merged_skills.append(s)

    if merged_skills:
        canvas.draw_section_heading("Technical Skills")
        for line in wrap_text(", ".join(merged_skills), 9.5, CONTENT_WIDTH):
            canvas.ensure_space(14.0)
            canvas.draw_text(line, MARGIN_X, canvas.cursor_y, 9.5, bold=False, color=INK_DARK)
            canvas.cursor_y -= 13.0

    # Experience
    canvas.draw_section_heading("Experience")
    tailored_exp = tailored.get("tailoredExperience") or []
    if not tailored_exp:
        tailored_exp = [
            {
                "experienceId": e.get("id", ""),
                "company": e.get("company", ""),
                "role": e.get("role", ""),
                "location": e.get("location", ""),
                "period": e.get("period", ""),
                "bullets": [
                    {"original": b, "tailored": b, "keywordsAdded": [], "rationale": ""}
                    for b in (e.get("bullets") or [])
                ],
            }
            for e in (base_resume.get("experience") or [])
        ]

    for exp in tailored_exp:
        canvas.ensure_space(36.0)
        role_txt = str(exp.get("role") or "")
        company_txt = str(exp.get("company") or "")
        title_left = sanitize_pdf_text(f"{role_txt} - {company_txt}")
        right_parts = [
            str(exp.get("location") or "").strip(),
            str(exp.get("period") or "").strip(),
        ]
        right_meta = sanitize_pdf_text("  |  ".join(p for p in right_parts if p))

        canvas.draw_text(title_left, MARGIN_X, canvas.cursor_y, 10.5, bold=True, color=INK_DARK)
        right_w = estimate_text_width(right_meta, 9.0, bold=False)
        right_x = max(MARGIN_X + 220.0, PAGE_WIDTH - MARGIN_X - right_w)
        if right_meta:
            canvas.draw_text(right_meta, right_x, canvas.cursor_y, 9.0, bold=False, color=INK_MUTED)
        canvas.cursor_y -= 14.0

        for bullet_obj in exp.get("bullets") or []:
            if isinstance(bullet_obj, dict):
                bullet_text = str(bullet_obj.get("tailored") or bullet_obj.get("original") or "")
            else:
                bullet_text = str(bullet_obj)
            lines = wrap_text(bullet_text, 9.5, CONTENT_WIDTH - 14.0)
            for idx, line in enumerate(lines):
                canvas.ensure_space(13.5)
                if idx == 0:
                    canvas.draw_text("-", MARGIN_X + 2.0, canvas.cursor_y, 9.5, bold=True, color=ACCENT_PINE)
                canvas.draw_text(line, MARGIN_X + 12.0, canvas.cursor_y, 9.5, bold=False, color=INK_DARK)
                canvas.cursor_y -= 13.0
            canvas.cursor_y -= 2.0
        canvas.cursor_y -= 6.0

    # Education
    education_list = base_resume.get("education") or []
    if education_list:
        canvas.draw_section_heading("Education")
        for edu in education_list:
            canvas.ensure_space(26.0)
            inst = str(edu.get("institution") or "")
            deg = str(edu.get("degree") or "")
            canvas.draw_text(f"{inst} - {deg}", MARGIN_X, canvas.cursor_y, 10.0, bold=True, color=INK_DARK)
            period_txt = sanitize_pdf_text(str(edu.get("period") or ""))
            if period_txt:
                pw = estimate_text_width(period_txt, 9.0, bold=False)
                canvas.draw_text(
                    period_txt,
                    PAGE_WIDTH - MARGIN_X - pw,
                    canvas.cursor_y,
                    9.0,
                    bold=False,
                    color=INK_MUTED,
                )
            canvas.cursor_y -= 13.0

            details = str(edu.get("details") or "").strip()
            if details:
                for line in wrap_text(details, 9.0, CONTENT_WIDTH):
                    canvas.ensure_space(13.0)
                    canvas.draw_text(line, MARGIN_X, canvas.cursor_y, 9.0, bold=False, color=INK_MUTED)
                    canvas.cursor_y -= 12.0
            canvas.cursor_y -= 4.0

    return canvas.to_bytes()
