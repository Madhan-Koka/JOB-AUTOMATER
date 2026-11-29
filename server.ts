import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type {
  ApplicationStatus,
  BaseResumeProfile,
  JobPortalId,
  PlaywrightFormField,
  PortalScrapeResult,
  RoleSearchResult,
  ScrapedJobOpening,
  SearchedRoleOpening,
  TraceStep,
} from './src/types.ts';
import {
  extractJobPostingFromUrl,
  parseResumePdfToProfile,
  scoreJobMatch,
  scrapeJobsAcrossPortals,
  selectBestBaseResume,
  tailorResumeATS,
} from './server/gemini.ts';
import {
  createJobTrackerDatabaseInPage,
  discoverNotionDatabases,
  getApplicationBodyMarkdown,
  getNotionStatus,
  getRegisteredMcpTools,
  listApplications,
  notionCreateApplicationPage,
  notionSearchDuplicate,
  notionUpdateApplicationStatus,
  setActiveNotionDatabaseId,
} from './server/notionMcp.ts';
import { buildSafePdfFilename, generateTailoredResumePdf } from './server/pdfGenerator.ts';
import {
  buildPlaywrightMcpPlan,
  executePlaywrightApplicationSubmission,
} from './server/playwrightMcp.ts';
import {
  matchBestPreferredRole,
  matchesLocationFilter,
  parseLocationFilters,
  scrapeFullJobDescriptionForOpening,
  scrapeLivePublicPortals,
  selectBaseResumeDeterministic,
} from './server/portalScraper.ts';
import { generatePythonStarterKit } from './server/pythonKit.ts';
import {
  loadCandidateAnswers,
  loadResumes,
  saveCandidateAnswers,
  saveResumes,
  saveTailoredPdfToDisk,
} from './server/storage.ts';

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(express.json({ limit: '15mb' }));

const experienceSchema = z.object({
  id: z.string().min(1),
  company: z.string(),
  role: z.string(),
  location: z.string().default(''),
  period: z.string().default(''),
  bullets: z.array(z.string()),
});

const educationSchema = z.object({
  id: z.string().min(1),
  institution: z.string(),
  degree: z.string(),
  period: z.string().default(''),
  details: z.string().optional(),
});

const baseResumeSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1, 'Profile name is required').max(120),
  targetTrack: z.string().max(120).default(''),
  preferredRoles: z.array(z.string().trim().min(1).max(120)).default([]),
  tags: z.array(z.string()).default([]),
  updatedAt: z.string().optional(),
  fullName: z.string().min(1, 'Full name is required').max(120),
  headline: z.string().max(160).default(''),
  email: z.string().max(160).default(''),
  phone: z.string().max(60).default(''),
  location: z.string().max(120).default(''),
  linkedinUrl: z.string().max(300).default(''),
  githubUrl: z.string().max(300).default(''),
  portfolioUrl: z.string().max(300).optional(),
  summary: z.string().default(''),
  skills: z.array(z.string()).default([]),
  experience: z.array(experienceSchema).default([]),
  education: z.array(educationSchema).default([]),
});

const jobInputSchema = z.object({
  company: z.string().min(1, 'Company name is required').max(150),
  role: z.string().min(1, 'Role title is required').max(180),
  jobUrl: z.string().max(500).optional().default(''),
  location: z.string().max(150).optional().default(''),
  jobDescription: z.string().min(30, 'Job description must be at least 30 characters').max(25000),
  minMatchThreshold: z.number().min(0).max(100).optional().default(65),
});

function formatError(err: unknown): string {
  if (err instanceof z.ZodError) {
    return err.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');
  }
  if (err instanceof Error) return err.message;
  return 'Unexpected server error';
}

// Health & System Info
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, hasGeminiKey: Boolean(process.env.GEMINI_API_KEY?.trim()) });
});

app.get('/api/notion/status', async (_req, res) => {
  try {
    const status = await getNotionStatus();
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: formatError(err) });
  }
});

app.get('/api/notion/databases', async (_req, res) => {
  try {
    const databases = await discoverNotionDatabases();
    res.json({ databases });
  } catch (err) {
    res.status(500).json({ error: formatError(err) });
  }
});

app.post('/api/notion/database', async (req, res) => {
  try {
    const { databaseIdOrUrl } = z
      .object({
        databaseIdOrUrl: z.string().max(500).nullable(),
      })
      .parse(req.body);
    const status = await setActiveNotionDatabaseId(databaseIdOrUrl);
    res.json(status);
  } catch (err) {
    res.status(400).json({ error: formatError(err) });
  }
});

app.post('/api/notion/bootstrap-database', async (req, res) => {
  try {
    const { pageId } = z
      .object({
        pageId: z.string().min(8).max(500),
      })
      .parse(req.body);
    const status = await createJobTrackerDatabaseInPage(pageId);
    res.status(201).json(status);
  } catch (err) {
    res.status(400).json({ error: formatError(err) });
  }
});

app.get('/api/mcp/tools', (_req, res) => {
  res.json({ tools: getRegisteredMcpTools() });
});

app.get('/api/python-kit', (_req, res) => {
  const resumes = loadResumes();
  res.json({ files: generatePythonStarterKit(resumes) });
});

// Resume Library CRUD
app.get('/api/resumes', (_req, res) => {
  res.json({ resumes: loadResumes() });
});

app.post('/api/resumes', (req, res) => {
  try {
    const parsed = baseResumeSchema.parse(req.body);
    const resumes = loadResumes();
    const profile: BaseResumeProfile = {
      ...parsed,
      id: parsed.id || `res_${Date.now()}`,
      updatedAt: new Date().toISOString(),
    };
    saveResumes([profile, ...resumes]);
    res.status(201).json({ resume: profile, resumes: [profile, ...resumes] });
  } catch (err) {
    res.status(400).json({ error: formatError(err) });
  }
});

app.put('/api/resumes/:id', (req, res) => {
  try {
    const id = req.params.id;
    const parsed = baseResumeSchema.parse({ ...req.body, id });
    const resumes = loadResumes();
    const idx = resumes.findIndex((r) => r.id === id);
    if (idx === -1) {
      res.status(404).json({ error: 'Resume profile not found.' });
      return;
    }
    const updated: BaseResumeProfile = {
      ...parsed,
      id,
      updatedAt: new Date().toISOString(),
    };
    resumes[idx] = updated;
    saveResumes(resumes);
    res.json({ resume: updated, resumes });
  } catch (err) {
    res.status(400).json({ error: formatError(err) });
  }
});

app.delete('/api/resumes/:id', (req, res) => {
  const id = req.params.id;
  const resumes = loadResumes();
  const filtered = resumes.filter((r) => r.id !== id);
  if (filtered.length === resumes.length) {
    res.status(404).json({ error: 'Resume profile not found.' });
    return;
  }
  saveResumes(filtered);
  res.json({ resumes: filtered });
});

app.post('/api/resumes/import-pdf', async (req, res) => {
  try {
    const schema = z.object({
      filename: z.string().min(1).max(160),
      contentBase64: z.string().min(20),
    });
    const { filename, contentBase64 } = schema.parse(req.body);

    const buffer = Buffer.from(contentBase64, 'base64');
    if (buffer.byteLength > 5 * 1024 * 1024) {
      res.status(400).json({ error: 'PDF file exceeds 5MB limit.' });
      return;
    }
    const headerSlice = buffer.subarray(0, 1024).toString('latin1');
    if (!headerSlice.includes('%PDF-')) {
      res.status(400).json({ error: 'Uploaded file is not a valid PDF document.' });
      return;
    }

    const parsedProfile = await parseResumePdfToProfile(contentBase64, filename);
    const resumes = loadResumes();
    const next = [parsedProfile, ...resumes];
    saveResumes(next);
    res.status(201).json({ resume: parsedProfile, resumes: next });
  } catch (err) {
    res.status(400).json({ error: formatError(err) });
  }
});

// Job URL Extraction
app.post('/api/jobs/extract-url', async (req, res) => {
  try {
    const { url } = z.object({ url: z.string().min(8).max(500) }).parse(req.body);
    const extracted = await extractJobPostingFromUrl(url);
    res.json(extracted);
  } catch (err) {
    res.status(400).json({ error: formatError(err) });
  }
});

const ALL_PORTALS: [JobPortalId, ...JobPortalId[]] = [
  'LinkedIn',
  'Greenhouse',
  'Lever',
  'Ashby',
  'Naukri',
  'Indeed',
  'Wellfound',
];

function normalizeMatchKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

const searchPreviewCache = new Map<string, { summary: string; jobDescription: string }>();

function cacheSearchPreview(id: string, summary: string, jobDescription: string): void {
  if (searchPreviewCache.size > 200) {
    const firstKey = searchPreviewCache.keys().next().value;
    if (firstKey) searchPreviewCache.delete(firstKey);
  }
  searchPreviewCache.set(id, { summary, jobDescription });
}

// Step 3A: Search Preferred Roles across portals FIRST (returns lightweight search results before scraping)
app.post('/api/pipeline/search-roles', async (req, res) => {
  try {
    const schema = z.object({
      preferredRoles: z
        .array(z.string().trim().min(2).max(120))
        .min(1, 'Enter at least one preferred role to search for.')
        .max(6),
      location: z.string().max(150).optional().default(''),
      portals: z
        .array(z.enum(ALL_PORTALS))
        .min(1, 'Select at least one job portal')
        .default(['LinkedIn', 'Greenhouse', 'Lever', 'Ashby', 'Naukri', 'Indeed', 'Wellfound']),
      minMatchThreshold: z.number().min(0).max(100).optional().default(65),
      forcedResumeId: z.string().optional(),
    });
    const { preferredRoles, location, portals, minMatchThreshold, forcedResumeId } = schema.parse(
      req.body,
    );

    const resumes = loadResumes();
    if (resumes.length === 0) {
      res.status(400).json({
        error:
          'No resume profile found. Import your PDF resume or create and save a new profile before searching for jobs.',
      });
      return;
    }

    const cleanedRoles = Array.from(new Set(preferredRoles.map((r) => r.trim()).filter(Boolean)));
    const combinedQuery = cleanedRoles.join(' ');
    const trace: TraceStep[] = [];

    // Step 1: Notion Deduplication Snapshot
    const t1 = Date.now();
    const tracked = await listApplications();
    const d1 = Date.now() - t1;

    trace.push({
      id: 'step_dedup',
      stepNumber: 1,
      title: 'Deduplication Check',
      server: 'Notion MCP',
      toolName: 'notion-search',
      status: 'completed',
      durationMs: d1,
      timestamp: new Date().toISOString(),
      summary: `Indexed ${tracked.applications.length} tracked application(s) from ${tracked.mode === 'notion_live' ? 'Notion Job Applications' : 'Local Staging'} for duplicate filtering.`,
      inputPayload: { preferredRoles: cleanedRoles, store: tracked.mode },
      outputPayload: {
        indexedApplications: tracked.applications.length,
        source: tracked.mode,
      },
    });

    // Step 2: Select Base Resume from user's library
    const t2 = Date.now();
    const forced = forcedResumeId ? resumes.find((r) => r.id === forcedResumeId) : undefined;
    let selection;
    if (forced || resumes.length === 1) {
      const picked = forced ?? resumes[0];
      selection = {
        selectedResumeId: picked.id,
        selectedResumeName: picked.name,
        targetTrack: picked.targetTrack,
        selectionRationale: forced
          ? `Using your selected resume "${picked.name}" (${picked.fullName}) to search for ${cleanedRoles.join(', ')}.`
          : `Using your resume "${picked.name}" (${picked.fullName}).`,
        rankedCandidates: resumes.map((r) => ({
          resumeId: r.id,
          resumeName: r.name,
          targetTrack: r.targetTrack,
          relevanceScore: r.id === picked.id ? 100 : 50,
          reason:
            r.id === picked.id
              ? 'Active resume profile selected for preferred role search.'
              : 'Alternative profile in your Resume Library.',
        })),
      };
    } else {
      try {
        selection = await selectBestBaseResume(
          {
            company: 'Preferred Role Search',
            role: combinedQuery,
            jobUrl: '',
            location,
            jobDescription: `Preferred roles requested by candidate: ${cleanedRoles.join(', ')}. Location preference: ${location || 'Any'}.`,
            minMatchThreshold,
          },
          resumes,
        );
      } catch {
        selection = selectBaseResumeDeterministic(combinedQuery, resumes);
      }
    }
    const d2 = Date.now() - t2;
    const chosenResume = resumes.find((r) => r.id === selection.selectedResumeId) ?? resumes[0];

    trace.push({
      id: 'step_resume_select',
      stepNumber: 2,
      title: 'Resume Library Selection',
      server: 'Gemini 4 Flash',
      toolName: 'select-base-resume',
      status: 'completed',
      durationMs: d2,
      timestamp: new Date().toISOString(),
      summary: `Using your profile "${chosenResume.name}" (${chosenResume.fullName}) to search for: ${cleanedRoles.join(', ')}.`,
      inputPayload: {
        preferredRoles: cleanedRoles,
        libraryCount: resumes.length,
        forcedResumeId: forcedResumeId || null,
      },
      outputPayload: {
        selectedResumeId: selection.selectedResumeId,
        selectedResumeName: selection.selectedResumeName,
        rankedCandidates: selection.rankedCandidates,
      },
    });

    // Step 3A: Search across portals for each preferred role FIRST (before scraping full job details)
    const t3 = Date.now();
    const rolesToQuery = cleanedRoles.slice(0, 4);
    const perRoleTasks = rolesToQuery.map((roleQuery) =>
      scrapeLivePublicPortals({
        query: roleQuery,
        location,
        portals,
        resumeContext: chosenResume,
        maxResults: Math.max(4, Math.ceil(10 / rolesToQuery.length)),
      }).then((resObj) => ({ roleQuery, ...resObj })),
    );

    const [perRoleSettled, geminiSearchResult] = await Promise.all([
      Promise.allSettled(perRoleTasks),
      scrapeJobsAcrossPortals({
        query: cleanedRoles.join(' OR '),
        location: location || 'Any',
        portals,
        resumeContext: chosenResume,
        maxResults: 6,
      })
        .then((val) => ({ ok: true as const, value: val }))
        .catch(() => ({ ok: false as const })),
    ]);
    const d3 = Date.now() - t3;

    const mergedRaw: Array<{
      opening: Omit<ScrapedJobOpening, 'alreadyInNotion' | 'existingNotionStatus'>;
      matchedPreferredRole: string;
    }> = [];
    const seenKeys = new Set<string>();
    const sourceMap = new Map<string, { title: string; uri: string }>();

    if (geminiSearchResult.ok) {
      for (const jobItem of geminiSearchResult.value.jobs) {
        const key = `${normalizeMatchKey(jobItem.company)}::${normalizeMatchKey(jobItem.role)}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        mergedRaw.push({
          opening: jobItem,
          matchedPreferredRole: matchBestPreferredRole(
            jobItem.role,
            jobItem.summary,
            cleanedRoles,
          ),
        });
      }
      for (const src of geminiSearchResult.value.groundingSources) {
        if (!sourceMap.has(src.uri)) sourceMap.set(src.uri, src);
      }
    }

    for (const settled of perRoleSettled) {
      if (settled.status !== 'fulfilled') continue;
      for (const jobItem of settled.value.jobs) {
        const key = `${normalizeMatchKey(jobItem.company)}::${normalizeMatchKey(jobItem.role)}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        mergedRaw.push({
          opening: jobItem,
          matchedPreferredRole: matchBestPreferredRole(
            jobItem.role,
            jobItem.summary,
            cleanedRoles,
          ) || settled.value.roleQuery,
        });
        if (mergedRaw.length >= 14) break;
      }
      for (const src of settled.value.groundingSources) {
        if (!sourceMap.has(src.uri)) sourceMap.set(src.uri, src);
      }
    }

    const locationKeywords = parseLocationFilters(location);
    const locationFiltered =
      locationKeywords.length > 0
        ? mergedRaw.filter((item) => matchesLocationFilter(item.opening.location, locationKeywords))
        : mergedRaw;
    const finalItems =
      locationFiltered.length > 0 ? locationFiltered.slice(0, 12) : mergedRaw.slice(0, 12);

    const openings: SearchedRoleOpening[] = finalItems.map(({ opening, matchedPreferredRole }) => {
      const compKey = normalizeMatchKey(opening.company);
      const roleKey = normalizeMatchKey(opening.role);
      const existing = tracked.applications.find((app) => {
        const appComp = normalizeMatchKey(app.company);
        const appRole = normalizeMatchKey(app.role);
        return (
          Boolean(compKey) &&
          Boolean(appComp) &&
          (appComp.includes(compKey) || compKey.includes(appComp)) &&
          Boolean(roleKey) &&
          Boolean(appRole) &&
          (appRole.includes(roleKey) || roleKey.includes(appRole))
        );
      });

      cacheSearchPreview(opening.id, opening.summary, opening.jobDescription);

      return {
        id: opening.id,
        company: opening.company,
        role: opening.role,
        portal: opening.portal,
        location: opening.location,
        jobUrl: opening.jobUrl,
        matchedPreferredRole,
        postedHint: opening.postedHint,
        previewSnippet:
          opening.summary.length > 180 ? `${opening.summary.slice(0, 177)}...` : opening.summary,
        alreadyInNotion: Boolean(existing),
        existingNotionStatus: existing?.status,
      };
    });

    const searchResult: RoleSearchResult = {
      preferredRoles: cleanedRoles,
      location: location || 'Any',
      portalsSearched: portals,
      openings,
      groundingSources: Array.from(sourceMap.values()),
    };

    const duplicateCount = openings.filter((o) => o.alreadyInNotion).length;

    trace.push({
      id: 'step_portal_scrape',
      stepNumber: 3,
      title: 'Preferred Role Search & Portal Scraping',
      server: 'Playwright MCP + Search',
      toolName: 'search-preferred-roles',
      status: 'awaiting_decision',
      durationMs: d3,
      timestamp: new Date().toISOString(),
      summary: `Searched ${cleanedRoles.length} preferred role(s) across ${portals.length} portal(s) and found ${openings.length} opening(s) (${duplicateCount} already in Notion). Select openings to scrape full details.`,
      inputPayload: {
        preferredRoles: cleanedRoles,
        location: location || 'Any',
        portals,
      },
      outputPayload: {
        phase: 'search_results_ready',
        openingsFound: openings.length,
        duplicatesFlagged: duplicateCount,
      },
    });

    res.json({
      stage: 'role_search_ready',
      selection,
      selectedResume: chosenResume,
      searchResult,
      trace,
    });
  } catch (err) {
    res.status(500).json({ error: formatError(err) });
  }
});

// Step 3B: Scrape full job details ONLY for the openings discovered in Step 3A Search
app.post('/api/pipeline/scrape-openings', async (req, res) => {
  try {
    const openingSchema = z.object({
      id: z.string().min(1),
      company: z.string().min(1),
      role: z.string().min(1),
      portal: z.string().min(1),
      location: z.string().default(''),
      jobUrl: z.string().default(''),
      matchedPreferredRole: z.string().default(''),
      postedHint: z.string().optional(),
      previewSnippet: z.string().default(''),
      alreadyInNotion: z.boolean().default(false),
      existingNotionStatus: z.string().optional(),
    });

    const schema = z.object({
      preferredRoles: z.array(z.string()).default([]),
      location: z.string().default('Any'),
      portalsSearched: z.array(z.enum(ALL_PORTALS)).default([...ALL_PORTALS]),
      openings: z.array(openingSchema).min(1, 'Select at least one searched opening to scrape.').max(12),
      groundingSources: z
        .array(z.object({ title: z.string(), uri: z.string() }))
        .default([]),
    });

    const data = schema.parse(req.body);
    const resumes = loadResumes();
    if (resumes.length === 0) {
      res.status(400).json({
        error: 'No resume profile found. Import your PDF resume or create a profile first.',
      });
      return;
    }

    const t3b = Date.now();
    const scrapedJobs: ScrapedJobOpening[] = await Promise.all(
      data.openings.map(async (item) => {
        const cached = searchPreviewCache.get(item.id);
        const fallbackDescription =
          cached?.jobDescription ||
          item.previewSnippet ||
          `${item.role} at ${item.company} (${item.location}).`;

        const liveScraped = await scrapeFullJobDescriptionForOpening({
          company: item.company,
          role: item.role,
          location: item.location,
          jobUrl: item.jobUrl,
          fallbackDescription,
        });

        return {
          id: item.id,
          company: item.company,
          role: item.role,
          portal: item.portal,
          location: item.location,
          jobUrl: item.jobUrl,
          summary: liveScraped.summary || cached?.summary || item.previewSnippet,
          jobDescription: liveScraped.jobDescription,
          matchedPreferredRole: item.matchedPreferredRole,
          scrapedFullJd: liveScraped.scrapedFullJd,
          postedHint: item.postedHint,
          alreadyInNotion: item.alreadyInNotion,
          existingNotionStatus: item.existingNotionStatus,
        };
      }),
    );
    const d3b = Date.now() - t3b;

    const fullCount = scrapedJobs.filter((j) => j.scrapedFullJd).length;
    const scrapeResult: PortalScrapeResult = {
      query: data.preferredRoles.join(', '),
      preferredRoles: data.preferredRoles,
      location: data.location,
      portalsSearched: data.portalsSearched,
      jobs: scrapedJobs,
      groundingSources: data.groundingSources,
    };

    const step: TraceStep = {
      id: 'step_portal_scrape',
      stepNumber: 3,
      title: 'Preferred Role Search & Portal Scraping',
      server: 'Playwright MCP + Search',
      toolName: 'search-preferred-roles + scrape-openings',
      status: 'awaiting_decision',
      durationMs: d3b,
      timestamp: new Date().toISOString(),
      summary: `Scraped full job data for ${scrapedJobs.length} searched opening(s) (${fullCount} full live JD extracted). Choose an opening to score ATS fit.`,
      inputPayload: {
        preferredRoles: data.preferredRoles,
        selectedOpeningsCount: data.openings.length,
      },
      outputPayload: {
        phase: 'scraped_openings_ready',
        scrapedOpenings: scrapedJobs.length,
        fullJdScrapedCount: fullCount,
      },
    };

    res.json({
      stage: 'portal_results_ready',
      scrapeResult,
      step,
    });
  } catch (err) {
    res.status(500).json({ error: formatError(err) });
  }
});

// Pipeline Multi-Portal Scrape: Steps 1 (Notion Deduplication Snapshot) -> 2 (Resume Library Pick) -> 3 (Multi-Portal Job Scraping)
app.post('/api/pipeline/scrape-portals', async (req, res) => {
  try {
    const schema = z.object({
      query: z.string().min(2, 'Enter a target job role or keywords').max(200),
      location: z.string().max(150).optional().default(''),
      portals: z
        .array(z.enum(ALL_PORTALS))
        .min(1, 'Select at least one job portal')
        .default(['LinkedIn', 'Greenhouse', 'Lever', 'Ashby', 'Naukri', 'Indeed', 'Wellfound']),
      minMatchThreshold: z.number().min(0).max(100).optional().default(65),
      forcedResumeId: z.string().optional(),
    });
    const { query, location, portals, minMatchThreshold, forcedResumeId } = schema.parse(req.body);
    const resumes = loadResumes();
    if (resumes.length === 0) {
      res.status(400).json({
        error:
          'No resume profile found. Import your PDF resume or create and save a new profile first.',
      });
      return;
    }
    const trace: TraceStep[] = [];

    // Step 1: Load existing Notion / Local Staging applications for batch deduplication
    const t1 = Date.now();
    const tracked = await listApplications();
    const d1 = Date.now() - t1;

    trace.push({
      id: 'step_dedup',
      stepNumber: 1,
      title: 'Deduplication Check',
      server: 'Notion MCP',
      toolName: 'notion-search',
      status: 'completed',
      durationMs: d1,
      timestamp: new Date().toISOString(),
      summary: `Indexed ${tracked.applications.length} tracked application(s) from ${tracked.mode === 'notion_live' ? 'Notion Job Applications' : 'Local Staging'} for cross-portal duplicate filtering.`,
      inputPayload: { query, store: tracked.mode },
      outputPayload: {
        indexedApplications: tracked.applications.length,
        source: tracked.mode,
      },
    });

    // Step 2: Select most relevant base resume for the target search query
    const t2 = Date.now();
    const forced = forcedResumeId ? resumes.find((r) => r.id === forcedResumeId) : undefined;
    let selection;
    if (forced || resumes.length === 1) {
      const picked = forced ?? resumes[0];
      selection = {
        selectedResumeId: picked.id,
        selectedResumeName: picked.name,
        targetTrack: picked.targetTrack,
        selectionRationale: forced
          ? `Manually selected "${picked.name}" for multi-portal job search.`
          : `Selected "${picked.name}" (only profile in Resume Library).`,
        rankedCandidates: resumes.map((r) => ({
          resumeId: r.id,
          resumeName: r.name,
          targetTrack: r.targetTrack,
          relevanceScore: r.id === picked.id ? 95 : 50,
          reason:
            r.id === picked.id
              ? 'Active base resume profile selected for portal discovery.'
              : 'Alternative profile in Resume Library.',
        })),
      };
    } else {
      try {
        selection = await selectBestBaseResume(
          {
            company: 'Multi-Portal Search',
            role: query,
            jobUrl: '',
            location,
            jobDescription: `Target role search across ${portals.join(', ')}: ${query}. Location preference: ${location || 'Any'}.`,
            minMatchThreshold,
          },
          resumes,
        );
      } catch {
        selection = selectBaseResumeDeterministic(query, resumes);
      }
    }
    const d2 = Date.now() - t2;
    const chosenResume =
      resumes.find((r) => r.id === selection.selectedResumeId) ?? resumes[0];

    trace.push({
      id: 'step_resume_select',
      stepNumber: 2,
      title: 'Resume Library Selection',
      server: 'Gemini 4 Flash',
      toolName: 'select-base-resume',
      status: 'completed',
      durationMs: d2,
      timestamp: new Date().toISOString(),
      summary: `Selected "${chosenResume.name}" (${chosenResume.targetTrack}) as target profile for portal discovery.`,
      inputPayload: {
        query,
        libraryCount: resumes.length,
        forcedResumeId: forcedResumeId || null,
      },
      outputPayload: {
        selectedResumeId: selection.selectedResumeId,
        selectedResumeName: selection.selectedResumeName,
        rankedCandidates: selection.rankedCandidates,
      },
    });

    // Step 3: Hybrid Multi-Portal Job Scraping (Live Direct ATS/Portal APIs + Gemini Google Search Grounding)
    const t3 = Date.now();
    const [directResult, geminiSearchResult] = await Promise.allSettled([
      scrapeLivePublicPortals({
        query,
        location,
        portals,
        resumeContext: chosenResume,
        maxResults: 8,
      }),
      scrapeJobsAcrossPortals({
        query,
        location,
        portals,
        resumeContext: chosenResume,
        maxResults: 6,
      }),
    ]);
    const d3 = Date.now() - t3;

    const mergedJobsRaw: Array<Omit<ScrapedJobOpening, 'alreadyInNotion' | 'existingNotionStatus'>> =
      [];
    const mergedKeys = new Set<string>();
    const sourceMap = new Map<string, { title: string; uri: string }>();

    // Prefer Gemini Search Grounded listings first when available (covers LinkedIn, Naukri, Indeed, Wellfound)
    if (geminiSearchResult.status === 'fulfilled') {
      for (const jobItem of geminiSearchResult.value.jobs) {
        const key = `${normalizeMatchKey(jobItem.company)}::${normalizeMatchKey(jobItem.role)}`;
        if (mergedKeys.has(key)) continue;
        mergedKeys.add(key);
        mergedJobsRaw.push(jobItem);
      }
      for (const src of geminiSearchResult.value.groundingSources) {
        if (!sourceMap.has(src.uri)) sourceMap.set(src.uri, src);
      }
    }

    // Merge Direct Live ATS & Public Portal Scrapes (Greenhouse, Ashby, Lever, Remotive, Arbeitnow)
    if (directResult.status === 'fulfilled') {
      for (const jobItem of directResult.value.jobs) {
        const key = `${normalizeMatchKey(jobItem.company)}::${normalizeMatchKey(jobItem.role)}`;
        if (mergedKeys.has(key)) continue;
        mergedKeys.add(key);
        mergedJobsRaw.push(jobItem);
        if (mergedJobsRaw.length >= 10) break;
      }
      for (const src of directResult.value.groundingSources) {
        if (!sourceMap.has(src.uri)) sourceMap.set(src.uri, src);
      }
    }

    if (mergedJobsRaw.length === 0 && geminiSearchResult.status === 'rejected') {
      throw geminiSearchResult.reason;
    }

    // Apply location filter across merged openings when location-matching results exist
    const locationKeywords = parseLocationFilters(location);
    const locationFiltered =
      locationKeywords.length > 0
        ? mergedJobsRaw.filter((j) => matchesLocationFilter(j.location, locationKeywords))
        : mergedJobsRaw;
    const finalMergedJobs =
      locationFiltered.length > 0 ? locationFiltered.slice(0, 10) : mergedJobsRaw.slice(0, 10);

    const rawScrape = {
      jobs: finalMergedJobs,
      groundingSources: Array.from(sourceMap.values()),
    };

    const annotatedJobs: ScrapedJobOpening[] = rawScrape.jobs.map((opening) => {
      const compKey = normalizeMatchKey(opening.company);
      const roleKey = normalizeMatchKey(opening.role);
      const existing = tracked.applications.find((app) => {
        const appComp = normalizeMatchKey(app.company);
        const appRole = normalizeMatchKey(app.role);
        const compMatch =
          Boolean(compKey) &&
          Boolean(appComp) &&
          (appComp.includes(compKey) || compKey.includes(appComp));
        const roleMatch =
          Boolean(roleKey) &&
          Boolean(appRole) &&
          (appRole.includes(roleKey) || roleKey.includes(appRole));
        return compMatch && roleMatch;
      });

      return {
        ...opening,
        alreadyInNotion: Boolean(existing),
        existingNotionStatus: existing?.status,
      };
    });

    const uniquePortalsHit = Array.from(new Set(annotatedJobs.map((j) => j.portal)));
    const duplicateCount = annotatedJobs.filter((j) => j.alreadyInNotion).length;

    const scrapeResult: PortalScrapeResult = {
      query,
      location,
      portalsSearched: portals,
      jobs: annotatedJobs,
      groundingSources: rawScrape.groundingSources,
    };

    trace.push({
      id: 'step_portal_scrape',
      stepNumber: 3,
      title: 'Multi-Portal Job Scraping',
      server: 'Playwright MCP + Search',
      toolName: 'scrape-job-portals',
      status: 'awaiting_decision',
      durationMs: d3,
      timestamp: new Date().toISOString(),
      summary: `Scraped ${annotatedJobs.length} live opening(s) across ${uniquePortalsHit.length || portals.length} portal(s) (${duplicateCount} already tracked in Notion). Select an opening to score & apply.`,
      inputPayload: {
        query,
        location,
        portals,
      },
      outputPayload: {
        totalOpenings: annotatedJobs.length,
        portalsHit: uniquePortalsHit,
        duplicatesFlagged: duplicateCount,
        groundingSourcesCount: rawScrape.groundingSources.length,
      },
    });

    res.json({
      stage: 'portal_results_ready',
      selection,
      selectedResume: chosenResume,
      scrapeResult,
      trace,
    });
  } catch (err) {
    res.status(500).json({ error: formatError(err) });
  }
});

// Pipeline Phase A: Steps 1 (Deduplication) -> 2 (Resume Library Auto-Select) -> 3 (Portal Source) -> 4 (Job Match Scoring Gate)
app.post('/api/pipeline/evaluate', async (req, res) => {
  try {
    const bodySchema = z.object({
      job: jobInputSchema,
      overrideDuplicate: z.boolean().optional().default(false),
      forcedResumeId: z.string().optional(),
      sourcePortal: z.string().max(80).optional(),
    });
    const { job, overrideDuplicate, forcedResumeId, sourcePortal } = bodySchema.parse(req.body);
    const resumes = loadResumes();
    if (resumes.length === 0) {
      res.status(400).json({
        error:
          'No resume profile found. Import your PDF resume or create and save a new profile before evaluating a role.',
      });
      return;
    }
    const trace: TraceStep[] = [];

    // Step 1: Notion MCP Deduplication Check
    const t1 = Date.now();
    const dedup = await notionSearchDuplicate(job.company, job.role);
    const d1 = Date.now() - t1;

    trace.push({
      id: 'step_dedup',
      stepNumber: 1,
      title: 'Deduplication Check',
      server: 'Notion MCP',
      toolName: 'notion-search',
      status: dedup.isDuplicate && !overrideDuplicate ? 'duplicate_found' : 'completed',
      durationMs: d1,
      timestamp: new Date().toISOString(),
      summary: dedup.isDuplicate
        ? `Found ${dedup.matches.length} matching application(s) for ${job.company} — ${job.role}.`
        : `No prior application found in ${dedup.source === 'notion_live' ? 'Notion Job Applications' : 'Local Staging'}.`,
      inputPayload: { company: job.company, role: job.role, store: dedup.source },
      outputPayload: { isDuplicate: dedup.isDuplicate, matches: dedup.matches },
    });

    if (dedup.isDuplicate && !overrideDuplicate) {
      res.json({
        stage: 'duplicate_blocked',
        dedup,
        trace,
      });
      return;
    }

    // Step 2: Resume Library Selection
    const t2 = Date.now();
    const forced = forcedResumeId ? resumes.find((r) => r.id === forcedResumeId) : undefined;
    let selection;
    if (forced || resumes.length === 1) {
      const picked = forced ?? resumes[0];
      selection = {
        selectedResumeId: picked.id,
        selectedResumeName: picked.name,
        targetTrack: picked.targetTrack,
        selectionRationale: forced
          ? `Using your selected resume "${picked.name}" (${picked.fullName}) from Resume Library.`
          : `Using "${picked.name}" (only profile in Resume Library).`,
        rankedCandidates: resumes.map((r) => ({
          resumeId: r.id,
          resumeName: r.name,
          targetTrack: r.targetTrack,
          relevanceScore: r.id === picked.id ? 100 : 50,
          reason:
            r.id === picked.id
              ? 'Explicitly selected by user for live pipeline evaluation.'
              : 'Alternative profile in Resume Library.',
        })),
      };
    } else {
      try {
        selection = await selectBestBaseResume(job, resumes);
      } catch {
        selection = selectBaseResumeDeterministic(`${job.role} ${job.jobDescription.slice(0, 400)}`, resumes);
      }
    }
    const d2 = Date.now() - t2;

    const chosenResume =
      resumes.find((r) => r.id === selection.selectedResumeId) ?? resumes[0];

    trace.push({
      id: 'step_resume_select',
      stepNumber: 2,
      title: 'Resume Library Selection',
      server: 'Gemini 4 Flash',
      toolName: 'select-base-resume',
      status: 'completed',
      durationMs: d2,
      timestamp: new Date().toISOString(),
      summary: `Selected "${chosenResume.name}" (${chosenResume.targetTrack}) out of ${resumes.length} JSON resumes.`,
      inputPayload: {
        role: job.role,
        company: job.company,
        libraryCount: resumes.length,
        forcedResumeId: forcedResumeId || null,
      },
      outputPayload: {
        selectedResumeId: selection.selectedResumeId,
        selectedResumeName: selection.selectedResumeName,
        rankedCandidates: selection.rankedCandidates,
      },
    });

    // Step 3: Multi-Portal Job Scraping (direct URL/JD passthrough or selected scraped opening)
    trace.push({
      id: 'step_portal_scrape',
      stepNumber: 3,
      title: 'Multi-Portal Job Scraping',
      server: 'Playwright MCP + Search',
      toolName: 'scrape-job-portals',
      status: 'completed',
      durationMs: 18,
      timestamp: new Date().toISOString(),
      summary: sourcePortal
        ? `Selected live opening from ${sourcePortal}: ${job.role} at ${job.company}.`
        : `Using directly provided Job URL / JD for ${job.company} (${job.role}).`,
      inputPayload: {
        mode: sourcePortal ? 'selected_from_portal_scrape' : 'direct_jd_input',
        portal: sourcePortal || 'Direct Input',
        jobUrl: job.jobUrl || null,
      },
      outputPayload: {
        company: job.company,
        role: job.role,
        descriptionChars: job.jobDescription.length,
      },
    });

    // Step 4: Job Match Scoring (0-100 + Gap Skills) Gate
    const t4 = Date.now();
    const matchScore = await scoreJobMatch(job, chosenResume);
    const d4 = Date.now() - t4;

    trace.push({
      id: 'step_match_score',
      stepNumber: 4,
      title: 'Job Match Scoring & Gap Analysis',
      server: 'Gemini 4 Flash',
      toolName: 'score-job-match',
      status: 'awaiting_decision',
      durationMs: d4,
      timestamp: new Date().toISOString(),
      summary: `Scored ${matchScore.matchScore}% (threshold ${matchScore.threshold}%) with ${matchScore.gapSkills.length} gap skill(s). Ready for Proceed / Skip decision.`,
      inputPayload: {
        baseResumeId: chosenResume.id,
        threshold: matchScore.threshold,
      },
      outputPayload: {
        matchScore: matchScore.matchScore,
        recommendation: matchScore.recommendation,
        meetsThreshold: matchScore.meetsThreshold,
        gapSkills: matchScore.gapSkills,
      },
    });

    res.json({
      stage: 'awaiting_match_decision',
      dedup,
      selection,
      selectedResume: chosenResume,
      matchScore,
      trace,
    });
  } catch (err) {
    res.status(500).json({ error: formatError(err) });
  }
});

// Pipeline Phase B: Steps 4 (ATS Tailoring + PDF Build) -> 5 (Playwright MCP Plan & Hard Pause)
app.post('/api/pipeline/tailor', async (req, res) => {
  try {
    const schema = z.object({
      job: jobInputSchema,
      selectedResumeId: z.string().min(1),
      matchScore: z.object({
        matchScore: z.number(),
        threshold: z.number(),
        meetsThreshold: z.boolean(),
        recommendation: z.enum(['proceed', 'borderline', 'skip']),
        executiveSummary: z.string(),
        matchedStrengths: z.array(z.string()),
        gapSkills: z.array(
          z.object({
            skill: z.string(),
            priority: z.enum(['required', 'preferred']),
            note: z.string(),
          }),
        ),
      }),
    });
    const { job, selectedResumeId, matchScore } = schema.parse(req.body);
    const resumes = loadResumes();
    const baseResume = resumes.find((r) => r.id === selectedResumeId);
    if (!baseResume) {
      res.status(404).json({ error: 'Selected base resume was not found in the Resume Library.' });
      return;
    }

    const t5 = Date.now();
    const tailored = await tailorResumeATS(job, baseResume, matchScore);
    const pdfBytes = await generateTailoredResumePdf(baseResume, tailored);
    const pdfSavedPath = saveTailoredPdfToDisk(tailored.pdfFilename, pdfBytes);
    const d5 = Date.now() - t5;

    const t6 = Date.now();
    const savedAnswers = loadCandidateAnswers();
    const playwrightPlan = await buildPlaywrightMcpPlan(job, baseResume, tailored, savedAnswers);
    const d6 = Math.max(12, Date.now() - t6);

    const missingCount = playwrightPlan.missingRequiredFields.length;
    const requiredTotal = playwrightPlan.fields.filter((f) => f.required).length;

    const newSteps: TraceStep[] = [
      {
        id: 'step_ats_tailor',
        stepNumber: 5,
        title: 'ATS Tailoring & PDF Preparation',
        server: 'Gemini 4 Flash (Deep)',
        toolName: 'tailor-resume-ats + build-pdf',
        status: 'completed',
        durationMs: d5,
        timestamp: new Date().toISOString(),
        summary: `Tailored ${tailored.tailoredExperience.reduce((acc, e) => acc + e.bullets.length, 0)} bullets from "${baseResume.name}" and saved ${pdfSavedPath}.`,
        inputPayload: {
          model: 'gemini-4-hydrogen',
          thinkingLevel: 'HIGH',
          baseResumeId: baseResume.id,
          antiHallucinationGuard: true,
        },
        outputPayload: {
          matchedKeywords: tailored.matchedKeywords,
          pdfFilename: tailored.pdfFilename,
          pdfSavedPath,
          screeningQuestionCount: tailored.screeningAnswers.length,
        },
      },
      {
        id: 'step_playwright_gate',
        stepNumber: 6,
        title: 'Application Form Check & Submission',
        server: 'Playwright MCP',
        toolName: 'browser_snapshot + browser_fill_form',
        status: missingCount > 0 ? 'awaiting_decision' : 'paused_for_approval',
        durationMs: d6,
        timestamp: new Date().toISOString(),
        summary:
          missingCount > 0
            ? `Inspected ${playwrightPlan.fields.length} ${playwrightPlan.portalType} field(s). Missing ${missingCount} required detail(s) — requesting user input before applying & storing in Notion.`
            : `All ${requiredTotal} required ${playwrightPlan.portalType} field(s) auto-filled from your tailored resume & saved profile. Ready to apply and store in Notion.`,
        inputPayload: {
          portalType: playwrightPlan.portalType,
          targetUrl: playwrightPlan.targetUrl,
          pdfAttachment: pdfSavedPath,
          liveFormInspected: playwrightPlan.liveFormInspected,
        },
        outputPayload: {
          readyToAutoApply: playwrightPlan.readyToAutoApply,
          missingRequiredFields: playwrightPlan.missingRequiredFields.map((f) => f.label),
          actions: playwrightPlan.actions,
        },
      },
    ];

    res.json({
      tailored,
      playwrightPlan,
      steps: newSteps,
    });
  } catch (err) {
    res.status(500).json({ error: formatError(err) });
  }
});

// Pipeline Phase C (Automated Apply + Notion Sync): Steps 6 (Playwright Apply) -> 7 (Notion MCP Store)
app.post('/api/pipeline/apply-and-log', async (req, res) => {
  try {
    const fieldSchema = z.object({
      id: z.string().min(1),
      ref: z.string().default('e12'),
      label: z.string().min(1),
      fieldType: z.enum(['text', 'email', 'url', 'textarea', 'file', 'select']),
      value: z.string().default(''),
      editable: z.boolean().default(true),
      required: z.boolean().default(false),
      options: z.array(z.string()).optional(),
      source: z.enum(['resume', 'tailored', 'saved_profile', 'missing_from_user']).default('resume'),
      placeholder: z.string().optional(),
      profileKey: z.string().optional(),
    });

    const schema = z.object({
      job: jobInputSchema,
      selectedResumeId: z.string().min(1),
      matchScore: z.number().min(0).max(100),
      gapSkills: z.array(z.string()).default([]),
      tailored: z.object({
        baseResumeId: z.string(),
        baseResumeName: z.string(),
        originalSummary: z.string().default(''),
        tailoredSummary: z.string(),
        matchedKeywords: z.array(z.string()).default([]),
        emphasizedSkills: z.array(z.string()).default([]),
        tailoredExperience: z.array(
          z.object({
            experienceId: z.string(),
            company: z.string(),
            role: z.string(),
            location: z.string().default(''),
            period: z.string(),
            bullets: z.array(
              z.object({
                original: z.string(),
                tailored: z.string(),
                keywordsAdded: z.array(z.string()).default([]),
                rationale: z.string().default(''),
              }),
            ),
          }),
        ),
        coverNote: z.string().default(''),
        screeningAnswers: z
          .array(
            z.object({
              id: z.string(),
              question: z.string(),
              answer: z.string(),
            }),
          )
          .default([]),
        pdfFilename: z.string().min(1),
      }),
      fields: z.array(fieldSchema).min(1),
      rememberAnswers: z.boolean().optional().default(true),
      finalStatus: z.enum(['Applied', 'Draft']).optional().default('Applied'),
    });

    const data = schema.parse(req.body);
    const resumes = loadResumes();
    const resumeIdx = resumes.findIndex((r) => r.id === data.selectedResumeId);
    if (resumeIdx === -1) {
      res.status(404).json({ error: 'Selected base resume was not found in the Resume Library.' });
      return;
    }

    const baseResume = resumes[resumeIdx];
    const fields = data.fields as PlaywrightFormField[];

    if (data.finalStatus === 'Applied') {
      const missingRequired = fields.filter((f) => f.required && !f.value.trim());
      if (missingRequired.length > 0) {
        res.status(400).json({
          error: `Please provide all required application details before applying: ${missingRequired.map((m) => m.label).join(', ')}`,
          missingFields: missingRequired.map((m) => m.label),
        });
        return;
      }
    }

    // Persist reusable candidate answers & backfill any missing contact fields on the selected resume
    if (data.rememberAnswers) {
      const answerUpdates: Record<string, string> = {};
      for (const f of fields) {
        if (f.fieldType === 'file') continue;
        const val = f.value.trim();
        if (f.profileKey && val) {
          answerUpdates[f.profileKey] = val;
        }
      }
      if (Object.keys(answerUpdates).length > 0) {
        saveCandidateAnswers(answerUpdates);
      }

      let resumeChanged = false;
      const updatedResume: BaseResumeProfile = { ...baseResume };
      if (!updatedResume.email.trim() && answerUpdates.email) {
        updatedResume.email = answerUpdates.email;
        resumeChanged = true;
      }
      if (!updatedResume.phone.trim() && answerUpdates.phone) {
        updatedResume.phone = answerUpdates.phone;
        resumeChanged = true;
      }
      if (!updatedResume.location.trim() && answerUpdates.location) {
        updatedResume.location = answerUpdates.location;
        resumeChanged = true;
      }
      if (!updatedResume.linkedinUrl.trim() && answerUpdates.linkedinUrl) {
        updatedResume.linkedinUrl = answerUpdates.linkedinUrl;
        resumeChanged = true;
      }
      if (!updatedResume.githubUrl.trim() && answerUpdates.githubUrl) {
        updatedResume.githubUrl = answerUpdates.githubUrl;
        resumeChanged = true;
      }
      if (resumeChanged) {
        updatedResume.updatedAt = new Date().toISOString();
        resumes[resumeIdx] = updatedResume;
        saveResumes(resumes);
      }
    }

    // Step 6: Generate final tailored PDF to disk & execute Playwright MCP application package
    const t6 = Date.now();
    const activeResume = resumes[resumeIdx];
    const safeFilename =
      data.tailored.pdfFilename ||
      buildSafePdfFilename(activeResume.fullName, data.job.company, data.job.role);
    const pdfBytes = await generateTailoredResumePdf(activeResume, data.tailored);
    const pdfSavedPath = saveTailoredPdfToDisk(safeFilename, pdfBytes);

    const execution = executePlaywrightApplicationSubmission({
      job: data.job,
      fields,
      pdfSavedPath,
    });
    const d6 = Math.max(15, Date.now() - t6);

    const step6: TraceStep = {
      id: 'step_playwright_gate',
      stepNumber: 6,
      title: 'Application Form Check & Submission',
      server: 'Playwright MCP',
      toolName: 'browser_fill_form + browser_click_submit',
      status: 'completed',
      durationMs: d6,
      timestamp: execution.appliedAt,
      summary: `Submitted ${execution.filledFieldsCount} verified field(s) & attached ${execution.pdfSavedPath} for ${execution.portalType}.`,
      inputPayload: {
        portalType: execution.portalType,
        targetUrl: execution.targetUrl,
        pdfSavedPath: execution.pdfSavedPath,
      },
      outputPayload: {
        filledFieldsCount: execution.filledFieldsCount,
        submissionMode: execution.submissionMode,
        executionSteps: execution.executionSteps,
      },
    };

    // Step 7: Automatically store the completed application & tailored content in Notion
    const allTailoredBullets = data.tailored.tailoredExperience.flatMap((exp) =>
      exp.bullets.map((b) => `[${exp.company}] ${b.tailored}`),
    );

    const bodySections = [
      '## Application Overview',
      `- Base Resume Used: ${data.tailored.baseResumeName || activeResume.name}`,
      `- Match Score: ${Math.round(data.matchScore)}%`,
      `- Portal: ${execution.portalType}`,
      `- Generated PDF: ${execution.pdfSavedPath}`,
      `- Applied At: ${execution.appliedAt}`,
      '',
      '## Submitted Application & Screening Answers',
      ...execution.submittedFields.map((sf) => `- ${sf.label}: ${sf.value}`),
      '',
      '## Gap Skills Identified',
      ...(data.gapSkills.length > 0 ? data.gapSkills.map((g) => `- ${g}`) : ['- None flagged']),
      '',
      '## Tailored Summary',
      data.tailored.tailoredSummary || 'N/A',
      '',
      '## Tailored Experience Bullets',
      ...(allTailoredBullets.length > 0
        ? allTailoredBullets.map((b) => `- ${b}`)
        : ['- No bullets recorded']),
      '',
      '## Cover Note',
      data.tailored.coverNote || 'N/A',
    ];
    const pageBodyMarkdown = bodySections.join('\n');

    const t7 = Date.now();
    const record = await notionCreateApplicationPage({
      role: data.job.role,
      company: data.job.company,
      baseResumeName: data.tailored.baseResumeName || activeResume.name,
      status: data.finalStatus as ApplicationStatus,
      matchScore: data.matchScore,
      jobUrl: data.job.jobUrl,
      pdfPath: execution.pdfSavedPath,
      gapSkills: data.gapSkills,
      tailoredSummary: data.tailored.tailoredSummary,
      pageBodyMarkdown,
    });
    const d7 = Date.now() - t7;

    const step7: TraceStep = {
      id: 'step_notion_log',
      stepNumber: 7,
      title: 'Automated Notion Logging',
      server: 'Notion MCP',
      toolName: 'notion-create-pages',
      status: 'completed',
      durationMs: d7,
      timestamp: new Date().toISOString(),
      summary:
        record.source === 'notion_live'
          ? `Stored application in live Notion database (${record.id}) with submitted answers & tailored resume bullets.`
          : `Saved to Local Staging (${record.id}). Configure NOTION_TOKEN & NOTION_DATABASE_ID in Settings > Secrets for live Notion sync.`,
      inputPayload: {
        role: data.job.role,
        company: data.job.company,
        status: data.finalStatus,
        matchScore: data.matchScore,
        pdfPath: execution.pdfSavedPath,
      },
      outputPayload: {
        pageId: record.id,
        source: record.source,
        notionUrl: record.notionUrl || null,
      },
    };

    res.status(201).json({
      execution,
      application: record,
      steps: [step6, step7],
    });
  } catch (err) {
    res.status(500).json({ error: formatError(err) });
  }
});

// Generate Real Downloadable Tailored PDF
app.post('/api/pipeline/pdf', async (req, res) => {
  try {
    const schema = z.object({
      baseResumeId: z.string().min(1),
      company: z.string().min(1),
      role: z.string().min(1),
      tailored: z.any(),
    });
    const { baseResumeId, company, role, tailored } = schema.parse(req.body);
    const resumes = loadResumes();
    const baseResume = resumes.find((r) => r.id === baseResumeId);
    if (!baseResume) {
      res.status(404).json({ error: 'Base resume not found.' });
      return;
    }

    const pdfBytes = await generateTailoredResumePdf(baseResume, tailored);
    const safeFilename = buildSafePdfFilename(baseResume.fullName, company, role);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
    res.send(Buffer.from(pdfBytes));
  } catch (err) {
    res.status(500).json({ error: formatError(err) });
  }
});

// Pipeline Phase C: Step 6 (Automated Notion Logging via Notion MCP)
app.post('/api/pipeline/approve-log', async (req, res) => {
  try {
    const schema = z.object({
      role: z.string().min(1),
      company: z.string().min(1),
      baseResumeName: z.string().min(1),
      status: z
        .enum(['Applied', 'Draft', 'Interviewing', 'Offer', 'Rejected', 'Skipped'])
        .default('Applied'),
      matchScore: z.number().min(0).max(100),
      jobUrl: z.string().default(''),
      pdfPath: z.string().default(''),
      gapSkills: z.array(z.string()).default([]),
      tailoredSummary: z.string().default(''),
      tailoredBullets: z.array(z.string()).default([]),
      coverNote: z.string().default(''),
    });
    const data = schema.parse(req.body);

    const bodySections = [
      '## Application Overview',
      `- Base Resume Used: ${data.baseResumeName}`,
      `- Match Score: ${Math.round(data.matchScore)}%`,
      `- Generated PDF: ${data.pdfPath || 'N/A'}`,
      '',
      '## Gap Skills Identified',
      ...(data.gapSkills.length > 0 ? data.gapSkills.map((g) => `- ${g}`) : ['- None flagged']),
      '',
      '## Tailored Summary',
      data.tailoredSummary || 'N/A',
      '',
      '## Tailored Experience Bullets',
      ...(data.tailoredBullets.length > 0
        ? data.tailoredBullets.map((b) => `- ${b}`)
        : ['- No bullets recorded']),
      '',
      '## Cover Note',
      data.coverNote || 'N/A',
    ];
    const pageBodyMarkdown = bodySections.join('\n');

    const t6 = Date.now();
    const record = await notionCreateApplicationPage({
      role: data.role,
      company: data.company,
      baseResumeName: data.baseResumeName,
      status: data.status as ApplicationStatus,
      matchScore: data.matchScore,
      jobUrl: data.jobUrl,
      pdfPath: data.pdfPath,
      gapSkills: data.gapSkills,
      tailoredSummary: data.tailoredSummary,
      pageBodyMarkdown,
    });
    const d6 = Date.now() - t6;

    const step: TraceStep = {
      id: 'step_notion_log',
      stepNumber: 7,
      title: 'Automated Notion Logging',
      server: 'Notion MCP',
      toolName: 'notion-create-pages',
      status: 'completed',
      durationMs: d6,
      timestamp: new Date().toISOString(),
      summary:
        record.source === 'notion_live'
          ? `Created Notion page (${record.id}) with structured properties and tailored markdown body.`
          : `Saved to Local Staging (${record.id}). Configure NOTION_TOKEN & NOTION_DATABASE_ID in Settings > Secrets for live Notion sync.`,
      inputPayload: {
        role: data.role,
        company: data.company,
        status: data.status,
        matchScore: data.matchScore,
        pdfPath: data.pdfPath,
      },
      outputPayload: {
        pageId: record.id,
        source: record.source,
        notionUrl: record.notionUrl || null,
      },
    };

    res.status(201).json({ application: record, step });
  } catch (err) {
    res.status(500).json({ error: formatError(err) });
  }
});

// Job Tracker Routes
app.get('/api/applications', async (_req, res) => {
  try {
    const result = await listApplications();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: formatError(err) });
  }
});

app.get('/api/applications/:id/body', async (req, res) => {
  try {
    const markdown = await getApplicationBodyMarkdown(req.params.id);
    res.json({ pageBodyMarkdown: markdown });
  } catch (err) {
    res.status(500).json({ error: formatError(err) });
  }
});

app.patch('/api/applications/:id/status', async (req, res) => {
  try {
    const { status } = z
      .object({
        status: z.enum(['Applied', 'Draft', 'Interviewing', 'Offer', 'Rejected', 'Skipped']),
      })
      .parse(req.body);
    const updated = await notionUpdateApplicationStatus(req.params.id, status);
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: formatError(err) });
  }
});

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.resolve(distDir, 'index.html'));
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Cadence Multi-MCP Studio running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
