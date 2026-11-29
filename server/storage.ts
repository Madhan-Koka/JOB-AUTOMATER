import fs from 'node:fs';
import path from 'node:path';
import type { ApplicationRecord, BaseResumeProfile } from '../src/types.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const RESUMES_FILE = path.resolve(DATA_DIR, 'resumes.json');
const STAGING_APPS_FILE = path.resolve(DATA_DIR, 'staging-applications.json');
const NOTION_CONFIG_FILE = path.resolve(DATA_DIR, 'notion-config.json');

function assertInsideDataDir(targetPath: string): void {
  const resolved = path.resolve(targetPath);
  if (!resolved.startsWith(DATA_DIR + path.sep)) {
    throw new Error('Invalid storage path outside data directory.');
  }
}

function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

export function loadResumes(): BaseResumeProfile[] {
  ensureDataDir();
  assertInsideDataDir(RESUMES_FILE);
  if (!fs.existsSync(RESUMES_FILE)) {
    fs.writeFileSync(RESUMES_FILE, '[]\n', 'utf-8');
    return [];
  }
  try {
    const raw = fs.readFileSync(RESUMES_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed as BaseResumeProfile[];
    }
  } catch {
    // Return empty array if file is unreadable
  }
  return [];
}

export function saveResumes(resumes: BaseResumeProfile[]): void {
  ensureDataDir();
  assertInsideDataDir(RESUMES_FILE);
  fs.writeFileSync(RESUMES_FILE, JSON.stringify(resumes, null, 2), 'utf-8');
}

export function loadStagingApplications(): ApplicationRecord[] {
  ensureDataDir();
  assertInsideDataDir(STAGING_APPS_FILE);
  if (!fs.existsSync(STAGING_APPS_FILE)) {
    fs.writeFileSync(STAGING_APPS_FILE, '[]\n', 'utf-8');
    return [];
  }
  try {
    const raw = fs.readFileSync(STAGING_APPS_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed as ApplicationRecord[];
    }
  } catch {
    // Return empty array if file is unreadable
  }
  return [];
}

export function saveStagingApplications(apps: ApplicationRecord[]): void {
  ensureDataDir();
  assertInsideDataDir(STAGING_APPS_FILE);
  fs.writeFileSync(STAGING_APPS_FILE, JSON.stringify(apps, null, 2), 'utf-8');
}

export function loadNotionDatabaseOverride(): string | null {
  ensureDataDir();
  assertInsideDataDir(NOTION_CONFIG_FILE);
  if (!fs.existsSync(NOTION_CONFIG_FILE)) return null;
  try {
    const raw = fs.readFileSync(NOTION_CONFIG_FILE, 'utf-8');
    const parsed = JSON.parse(raw) as { databaseId?: string };
    return typeof parsed.databaseId === 'string' && parsed.databaseId.trim()
      ? parsed.databaseId.trim()
      : null;
  } catch {
    return null;
  }
}

export function saveNotionDatabaseOverride(databaseId: string | null): void {
  ensureDataDir();
  assertInsideDataDir(NOTION_CONFIG_FILE);
  if (!databaseId || !databaseId.trim()) {
    if (fs.existsSync(NOTION_CONFIG_FILE)) {
      fs.unlinkSync(NOTION_CONFIG_FILE);
    }
    return;
  }
  fs.writeFileSync(
    NOTION_CONFIG_FILE,
    JSON.stringify({ databaseId: databaseId.trim(), updatedAt: new Date().toISOString() }, null, 2),
    'utf-8',
  );
}

const CANDIDATE_ANSWERS_FILE = path.resolve(DATA_DIR, 'candidate-answers.json');
const OUTPUT_DIR = path.resolve(process.cwd(), 'output');

export function loadCandidateAnswers(): Record<string, string> {
  ensureDataDir();
  assertInsideDataDir(CANDIDATE_ANSWERS_FILE);
  if (!fs.existsSync(CANDIDATE_ANSWERS_FILE)) return {};
  try {
    const raw = fs.readFileSync(CANDIDATE_ANSWERS_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const cleaned: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string' && v.trim()) {
          cleaned[k] = v.trim();
        }
      }
      return cleaned;
    }
  } catch {
    // ignore malformed file
  }
  return {};
}

export function saveCandidateAnswers(updates: Record<string, string>): Record<string, string> {
  ensureDataDir();
  assertInsideDataDir(CANDIDATE_ANSWERS_FILE);
  const current = loadCandidateAnswers();
  const next: Record<string, string> = { ...current };
  for (const [key, value] of Object.entries(updates)) {
    const safeKey = key.trim().slice(0, 80);
    const safeVal = value.trim().slice(0, 1000);
    if (safeKey && safeVal) {
      next[safeKey] = safeVal;
    }
  }
  fs.writeFileSync(CANDIDATE_ANSWERS_FILE, JSON.stringify(next, null, 2), 'utf-8');
  return next;
}

export function saveTailoredPdfToDisk(safeFilename: string, pdfBytes: Uint8Array): string {
  if (!fs.existsSync(OUTPUT_DIR)) {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  }
  const baseName = path.basename(safeFilename).replace(/[^a-zA-Z0-9._-]/g, '_');
  const finalName = baseName.toLowerCase().endsWith('.pdf') ? baseName : `${baseName}.pdf`;
  const fullPath = path.resolve(OUTPUT_DIR, finalName);
  if (!fullPath.startsWith(OUTPUT_DIR + path.sep)) {
    throw new Error('Invalid output PDF path.');
  }
  fs.writeFileSync(fullPath, Buffer.from(pdfBytes));
  return `./output/${finalName}`;
}

