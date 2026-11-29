import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import type { BaseResumeProfile, TailoredResumeResult } from '../src/types.ts';

function sanitizePdfText(text: string): string {
  return text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2022/g, '-')
    .replace(/\u00A0/g, ' ')
    .replace(/[^\x20-\x7E]/g, '');
}

function wrapText(text: string, font: PDFFont, fontSize: number, maxWidth: number): string[] {
  const clean = sanitizePdfText(text).trim();
  if (!clean) return [];
  const words = clean.split(/\s+/);
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    const width = font.widthOfTextAtSize(candidate, fontSize);
    if (width <= maxWidth) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

export function buildSafePdfFilename(fullName: string, company: string, role: string): string {
  const slug = (value: string) =>
    value
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 32) || 'Candidate';
  return `${slug(fullName)}_${slug(company)}_${slug(role)}.pdf`;
}

export async function generateTailoredResumePdf(
  baseResume: BaseResumeProfile,
  tailored: TailoredResumeResult,
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const PAGE_WIDTH = 612; // US Letter
  const PAGE_HEIGHT = 792;
  const MARGIN_X = 48;
  const MARGIN_TOP = 48;
  const MARGIN_BOTTOM = 48;
  const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_X * 2;

  const inkDark = rgb(0.11, 0.1, 0.09);
  const inkMuted = rgb(0.35, 0.33, 0.31);
  const accentPine = rgb(0.12, 0.3, 0.23);
  const ruleColor = rgb(0.86, 0.85, 0.82);

  let page: PDFPage = pdfDoc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  let cursorY = PAGE_HEIGHT - MARGIN_TOP;

  const ensureSpace = (needed: number) => {
    if (cursorY - needed < MARGIN_BOTTOM) {
      page = pdfDoc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
      cursorY = PAGE_HEIGHT - MARGIN_TOP;
    }
  };

  const drawSectionHeading = (title: string) => {
    ensureSpace(28);
    cursorY -= 8;
    page.drawText(sanitizePdfText(title.toUpperCase()), {
      x: MARGIN_X,
      y: cursorY,
      size: 9.5,
      font: fontBold,
      color: accentPine,
    });
    cursorY -= 5;
    page.drawLine({
      start: { x: MARGIN_X, y: cursorY },
      end: { x: PAGE_WIDTH - MARGIN_X, y: cursorY },
      thickness: 0.75,
      color: ruleColor,
    });
    cursorY -= 12;
  };

  // Header
  page.drawText(sanitizePdfText(baseResume.fullName || 'Candidate'), {
    x: MARGIN_X,
    y: cursorY,
    size: 20,
    font: fontBold,
    color: inkDark,
  });
  cursorY -= 16;

  if (baseResume.headline) {
    page.drawText(sanitizePdfText(baseResume.headline), {
      x: MARGIN_X,
      y: cursorY,
      size: 10.5,
      font: fontRegular,
      color: accentPine,
    });
    cursorY -= 14;
  }

  const contactItems = [
    baseResume.location,
    baseResume.email,
    baseResume.phone,
    baseResume.linkedinUrl?.replace(/^https?:\/\//, ''),
    baseResume.githubUrl?.replace(/^https?:\/\//, ''),
  ].filter(Boolean);

  const contactLines = wrapText(contactItems.join('  |  '), fontRegular, 8.8, CONTENT_WIDTH);
  for (const line of contactLines) {
    page.drawText(line, {
      x: MARGIN_X,
      y: cursorY,
      size: 8.8,
      font: fontRegular,
      color: inkMuted,
    });
    cursorY -= 12;
  }

  // Professional Summary
  drawSectionHeading('Professional Summary');
  const summaryLines = wrapText(
    tailored.tailoredSummary || baseResume.summary,
    fontRegular,
    9.8,
    CONTENT_WIDTH,
  );
  for (const line of summaryLines) {
    ensureSpace(14);
    page.drawText(line, {
      x: MARGIN_X,
      y: cursorY,
      size: 9.8,
      font: fontRegular,
      color: inkDark,
    });
    cursorY -= 13.5;
  }

  // Skills
  const mergedSkills = Array.from(
    new Set([
      ...(tailored.emphasizedSkills || []),
      ...(baseResume.skills || []),
    ]),
  ).filter(Boolean);

  if (mergedSkills.length > 0) {
    drawSectionHeading('Technical Skills');
    const skillLines = wrapText(mergedSkills.join(', '), fontRegular, 9.5, CONTENT_WIDTH);
    for (const line of skillLines) {
      ensureSpace(14);
      page.drawText(line, {
        x: MARGIN_X,
        y: cursorY,
        size: 9.5,
        font: fontRegular,
        color: inkDark,
      });
      cursorY -= 13;
    }
  }

  // Experience
  drawSectionHeading('Experience');
  const expList =
    tailored.tailoredExperience && tailored.tailoredExperience.length > 0
      ? tailored.tailoredExperience
      : baseResume.experience.map((e) => ({
          experienceId: e.id,
          company: e.company,
          role: e.role,
          location: e.location,
          period: e.period,
          bullets: e.bullets.map((b) => ({
            original: b,
            tailored: b,
            keywordsAdded: [],
            rationale: '',
          })),
        }));

  for (const exp of expList) {
    ensureSpace(36);
    const titleLeft = sanitizePdfText(`${exp.role} - ${exp.company}`);
    const rightMeta = sanitizePdfText(
      [exp.location, exp.period].filter(Boolean).join('  |  '),
    );

    page.drawText(titleLeft, {
      x: MARGIN_X,
      y: cursorY,
      size: 10.5,
      font: fontBold,
      color: inkDark,
    });

    const rightWidth = fontRegular.widthOfTextAtSize(rightMeta, 9);
    page.drawText(rightMeta, {
      x: Math.max(MARGIN_X + 220, PAGE_WIDTH - MARGIN_X - rightWidth),
      y: cursorY,
      size: 9,
      font: fontRegular,
      color: inkMuted,
    });
    cursorY -= 14;

    for (const bulletObj of exp.bullets) {
      const bulletText = bulletObj.tailored || bulletObj.original;
      const lines = wrapText(bulletText, fontRegular, 9.5, CONTENT_WIDTH - 14);
      lines.forEach((line, idx) => {
        ensureSpace(13.5);
        if (idx === 0) {
          page.drawText('-', {
            x: MARGIN_X + 2,
            y: cursorY,
            size: 9.5,
            font: fontBold,
            color: accentPine,
          });
        }
        page.drawText(line, {
          x: MARGIN_X + 12,
          y: cursorY,
          size: 9.5,
          font: fontRegular,
          color: inkDark,
        });
        cursorY -= 13;
      });
      cursorY -= 2;
    }
    cursorY -= 6;
  }

  // Education
  if (baseResume.education && baseResume.education.length > 0) {
    drawSectionHeading('Education');
    for (const edu of baseResume.education) {
      ensureSpace(26);
      page.drawText(sanitizePdfText(`${edu.institution} - ${edu.degree}`), {
        x: MARGIN_X,
        y: cursorY,
        size: 10,
        font: fontBold,
        color: inkDark,
      });
      const periodText = sanitizePdfText(edu.period || '');
      const periodWidth = fontRegular.widthOfTextAtSize(periodText, 9);
      page.drawText(periodText, {
        x: PAGE_WIDTH - MARGIN_X - periodWidth,
        y: cursorY,
        size: 9,
        font: fontRegular,
        color: inkMuted,
      });
      cursorY -= 13;

      if (edu.details) {
        const detailLines = wrapText(edu.details, fontRegular, 9, CONTENT_WIDTH);
        for (const line of detailLines) {
          ensureSpace(13);
          page.drawText(line, {
            x: MARGIN_X,
            y: cursorY,
            size: 9,
            font: fontRegular,
            color: inkMuted,
          });
          cursorY -= 12;
        }
      }
      cursorY -= 4;
    }
  }

  return pdfDoc.save();
}
