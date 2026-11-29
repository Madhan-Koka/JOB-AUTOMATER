import dns from 'node:dns/promises';
import net from 'node:net';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type {
  BaseResumeProfile,
  JobInput,
  JobPortalId,
  MatchScoreResult,
  ResumeSelectionResult,
  ScrapedJobOpening,
  TailoredResumeResult,
} from '../src/types.ts';
import { buildSafePdfFilename } from './pdfGenerator.ts';

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Add your Gemini API key in Settings > Secrets.',
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function parseReadableGeminiError(err: unknown): { status?: number; message: string; retryable: boolean } {
  const raw = err instanceof Error ? err.message : String(err);
  let status: number | undefined;
  let message = raw;

  try {
    const outer = JSON.parse(raw) as { error?: { code?: number; message?: string; status?: string } };
    if (outer?.error?.code) status = outer.error.code;
    if (outer?.error?.message) message = outer.error.message;
  } catch {
    if (raw.includes('503') || raw.includes('UNAVAILABLE')) status = 503;
    else if (raw.includes('429') || raw.includes('RESOURCE_EXHAUSTED')) status = 429;
    else if (raw.includes('403') || raw.includes('PERMISSION_DENIED')) status = 403;
    else if (raw.includes('404') || raw.includes('NOT_FOUND')) status = 404;
  }

  if (status === 503) {
    return {
      status,
      message: 'Gemini is temporarily experiencing high demand (503). Please retry in a few seconds.',
      retryable: true,
    };
  }
  if (status === 429) {
    return {
      status,
      message: 'Gemini API rate limit reached (429). Please wait a moment or check your API quota in Settings > Secrets.',
      retryable: true,
    };
  }
  if (status === 403 || raw.includes('API_KEY_INVALID')) {
    return {
      status,
      message: 'Gemini API key authentication failed. Check your API key in Settings > Secrets.',
      retryable: false,
    };
  }

  return { status, message, retryable: status === 500 || status === 502 || status === 504 };
}

async function generateContentResilient(
  ai: GoogleGenAI,
  params: {
    contents: Parameters<GoogleGenAI['models']['generateContent']>[0]['contents'];
    config: NonNullable<Parameters<GoogleGenAI['models']['generateContent']>[0]['config']>;
    deep?: boolean;
  },
) {
  const attempts: Array<{ model: string; thinkingLevel: ThinkingLevel }> = [
    {
      model: 'gemini-4-hydrogen',
      thinkingLevel: params.deep ? ThinkingLevel.HIGH : ThinkingLevel.LOW,
    },
    {
      model: 'gemini-4-hydrogen',
      thinkingLevel: params.deep ? ThinkingLevel.HIGH : ThinkingLevel.LOW,
    },
    {
      model: 'gemini-3.1-flash-lite',
      thinkingLevel: params.deep ? ThinkingLevel.MEDIUM : ThinkingLevel.MINIMAL,
    },
  ];

  let lastParsed: { status?: number; message: string; retryable: boolean } = {
    message: 'Gemini request failed.',
    retryable: false,
  };
  for (let i = 0; i < attempts.length; i += 1) {
    const attempt = attempts[i];
    try {
      return await ai.models.generateContent({
        model: attempt.model,
        contents: params.contents,
        config: {
          ...params.config,
          thinkingConfig: { thinkingLevel: attempt.thinkingLevel },
        },
      });
    } catch (err) {
      lastParsed = parseReadableGeminiError(err);
      if (!lastParsed.retryable || i === attempts.length - 1) {
        throw new Error(lastParsed.message);
      }
      // If a model is rate-limited (429), skip retrying the exact same model immediately and jump to fallback model
      if (lastParsed.status === 429 && attempts[i + 1]?.model === attempt.model) {
        i += 1;
      }
      const delayMs =
        lastParsed.status === 429
          ? 1200 + Math.floor(Math.random() * 400)
          : 600 * (i + 1) + Math.floor(Math.random() * 200);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw new Error(lastParsed.message);
}

function isPrivateOrBlockedIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((p) => Number.isNaN(p))) return true;
    const [a, b] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const normalized = ip.toLowerCase();
    if (
      normalized === '::1' ||
      normalized === '::' ||
      normalized.startsWith('fc') ||
      normalized.startsWith('fd') ||
      normalized.startsWith('fe80') ||
      normalized.startsWith('::ffff:127.') ||
      normalized.startsWith('::ffff:10.') ||
      normalized.startsWith('::ffff:192.168.') ||
      normalized.startsWith('::ffff:169.254.')
    ) {
      return true;
    }
    return false;
  }
  return true;
}

export async function validateOutboundUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Please provide a valid http:// or https:// job posting URL.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are permitted.');
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    throw new Error('Local or internal hostnames are not allowed.');
  }

  if (net.isIP(host)) {
    if (isPrivateOrBlockedIp(host)) {
      throw new Error('Private or loopback IP addresses are not allowed.');
    }
    return parsed;
  }

  const records = await dns.lookup(host, { all: true }).catch(() => []);
  if (records.length === 0) {
    throw new Error('Could not resolve job URL hostname.');
  }
  for (const record of records) {
    if (isPrivateOrBlockedIp(record.address)) {
      throw new Error('Job URL resolved to a restricted network address.');
    }
  }
  return parsed;
}

function stripHtmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function extractJobPostingFromUrl(rawUrl: string): Promise<{
  company: string;
  role: string;
  location: string;
  jobDescription: string;
}> {
  let currentUrl = await validateOutboundUrl(rawUrl);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  let pageText = '';
  try {
    let response: Response | null = null;
    for (let hop = 0; hop <= 3; hop += 1) {
      const res = await fetch(currentUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (compatible; CadenceJobExtractor/1.0; +https://cadence.local)',
          Accept: 'text/html,application/xhtml+xml,text/plain',
        },
      });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        if (hop === 3) {
          throw new Error('Job posting URL exceeded maximum redirect hops.');
        }
        const nextUrl = new URL(res.headers.get('location')!, currentUrl).toString();
        currentUrl = await validateOutboundUrl(nextUrl);
        continue;
      }
      response = res;
      break;
    }

    if (!response || !response.ok) {
      throw new Error(
        `Job board returned HTTP ${response?.status ?? 'error'}. Paste the JD text directly.`,
      );
    }
    const html = await response.text();
    pageText = stripHtmlToText(html).slice(0, 18000);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unable to fetch job page.';
    throw new Error(
      `${message} Some job portals block automated fetches; you can paste the Job Description directly below.`,
    );
  } finally {
    clearTimeout(timeout);
  }

  if (pageText.length < 120) {
    throw new Error(
      'Fetched page had minimal readable text (likely login-walled or JS-rendered). Paste the Job Description directly.',
    );
  }

  const ai = getGeminiClient();
  const res = await generateContentResilient(ai, {
    contents: `Extract structured job posting details from this web page text fetched from ${currentUrl.toString()}.\n\nPage Text:\n${pageText}`,
    config: {
      systemInstruction:
        'Extract the company name, exact job title/role, location, and clean full job description (responsibilities, requirements, preferred skills) without navigation or cookie banner noise.',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          company: { type: Type.STRING },
          role: { type: Type.STRING },
          location: { type: Type.STRING },
          jobDescription: { type: Type.STRING },
        },
        required: ['company', 'role', 'location', 'jobDescription'],
      },
    },
  });

  const parsed = JSON.parse((res.text ?? '{}').trim()) as {
    company?: string;
    role?: string;
    location?: string;
    jobDescription?: string;
  };

  return {
    company: parsed.company?.trim() || '',
    role: parsed.role?.trim() || '',
    location: parsed.location?.trim() || '',
    jobDescription: parsed.jobDescription?.trim() || pageText.slice(0, 4000),
  };
}

export async function selectBestBaseResume(
  job: JobInput,
  resumes: BaseResumeProfile[],
): Promise<ResumeSelectionResult> {
  if (resumes.length === 0) {
    throw new Error('Your Resume Library is empty. Add at least one base resume first.');
  }

  const ai = getGeminiClient();
  const catalog = resumes.map((r) => ({
    id: r.id,
    name: r.name,
    targetTrack: r.targetTrack,
    tags: r.tags,
    headline: r.headline,
    summary: r.summary,
    skills: r.skills,
    recentRoles: r.experience.map((e) => `${e.role} at ${e.company}`),
  }));

  const res = await generateContentResilient(ai, {
    contents: `Job Role: ${job.role}\nCompany: ${job.company}\nJob Description:\n${job.jobDescription}\n\nCandidate Resume Library (JSON):\n${JSON.stringify(catalog, null, 2)}`,
    config: {
      systemInstruction:
        'You are a technical career strategist. Analyze the job title and requirements against every base resume in the library. Rank ALL resumes from most relevant to least relevant with a 0-100 relevanceScore and pick the single best starting resume ID for ATS tailoring.',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          selectedResumeId: { type: Type.STRING },
          selectionRationale: { type: Type.STRING },
          rankedCandidates: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                resumeId: { type: Type.STRING },
                relevanceScore: { type: Type.INTEGER },
                reason: { type: Type.STRING },
              },
              required: ['resumeId', 'relevanceScore', 'reason'],
            },
          },
        },
        required: ['selectedResumeId', 'selectionRationale', 'rankedCandidates'],
      },
    },
  });

  const parsed = JSON.parse((res.text ?? '{}').trim()) as {
    selectedResumeId?: string;
    selectionRationale?: string;
    rankedCandidates?: Array<{ resumeId: string; relevanceScore: number; reason: string }>;
  };

  const chosen = resumes.find((r) => r.id === parsed.selectedResumeId) ?? resumes[0];
  const rankedMap = new Map(
    (parsed.rankedCandidates ?? []).map((c) => [c.resumeId, c]),
  );

  const rankedCandidates = resumes
    .map((r) => {
      const item = rankedMap.get(r.id);
      return {
        resumeId: r.id,
        resumeName: r.name,
        targetTrack: r.targetTrack,
        relevanceScore: Math.max(0, Math.min(100, Math.round(item?.relevanceScore ?? 50))),
        reason: item?.reason || 'Evaluated against job title and stack requirements.',
      };
    })
    .sort((a, b) => b.relevanceScore - a.relevanceScore);

  return {
    selectedResumeId: chosen.id,
    selectedResumeName: chosen.name,
    targetTrack: chosen.targetTrack,
    selectionRationale:
      parsed.selectionRationale ||
      `Selected "${chosen.name}" as the strongest match for ${job.role}.`,
    rankedCandidates,
  };
}

export async function scoreJobMatch(
  job: JobInput,
  baseResume: BaseResumeProfile,
): Promise<MatchScoreResult> {
  const ai = getGeminiClient();
  const threshold = Math.max(0, Math.min(100, Math.round(job.minMatchThreshold ?? 65)));

  const res = await generateContentResilient(ai, {
    contents: `Evaluate how well this candidate's base resume matches the target job BEFORE any tailoring occurs.\n\nTarget Role: ${job.role} at ${job.company}\nMinimum Proceed Threshold: ${threshold}%\n\nJob Description:\n${job.jobDescription}\n\nSelected Base Resume (JSON):\n${JSON.stringify(baseResume, null, 2)}`,
    config: {
      systemInstruction:
        'You are a rigorous ATS & hiring evaluator. Compute an honest, well-calibrated matchScore (0-100) based strictly on evidence present in the base resume JSON. Identify concrete matchedStrengths and specific gapSkills (missing technologies, domain depth, or seniority requirements), classifying each gap skill as "required" or "preferred" with a brief note. Recommend "proceed" if clearly strong, "borderline" if near threshold with bridgeable gaps, or "skip" if core required qualifications are missing.',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          matchScore: { type: Type.INTEGER },
          recommendation: { type: Type.STRING, enum: ['proceed', 'borderline', 'skip'] },
          executiveSummary: { type: Type.STRING },
          matchedStrengths: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          gapSkills: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                skill: { type: Type.STRING },
                priority: { type: Type.STRING, enum: ['required', 'preferred'] },
                note: { type: Type.STRING },
              },
              required: ['skill', 'priority', 'note'],
            },
          },
        },
        required: [
          'matchScore',
          'recommendation',
          'executiveSummary',
          'matchedStrengths',
          'gapSkills',
        ],
      },
    },
  });

  const parsed = JSON.parse((res.text ?? '{}').trim()) as {
    matchScore?: number;
    recommendation?: 'proceed' | 'borderline' | 'skip';
    executiveSummary?: string;
    matchedStrengths?: string[];
    gapSkills?: Array<{ skill: string; priority: 'required' | 'preferred'; note: string }>;
  };

  const matchScore = Math.max(0, Math.min(100, Math.round(parsed.matchScore ?? 0)));

  return {
    matchScore,
    threshold,
    meetsThreshold: matchScore >= threshold,
    recommendation: parsed.recommendation ?? (matchScore >= threshold ? 'proceed' : 'skip'),
    executiveSummary:
      parsed.executiveSummary || 'Evaluated base resume against job requirements.',
    matchedStrengths: parsed.matchedStrengths ?? [],
    gapSkills: parsed.gapSkills ?? [],
  };
}

export async function tailorResumeATS(
  job: JobInput,
  baseResume: BaseResumeProfile,
  matchResult: MatchScoreResult,
): Promise<TailoredResumeResult> {
  const ai = getGeminiClient();

  const res = await generateContentResilient(ai, {
    deep: true,
    contents: `Tailor this selected base resume for the target job using exact JD phrasing where factually supported.\n\nTarget Company: ${job.company}\nTarget Role: ${job.role}\nJob Description:\n${job.jobDescription}\n\nPrior Match Evaluation:\nScore: ${matchResult.matchScore}%\nMatched Strengths: ${matchResult.matchedStrengths.join(', ')}\nGap Skills (DO NOT FABRICATE THESE): ${matchResult.gapSkills.map((g) => g.skill).join(', ')}\n\nSelected Base Resume JSON (GROUND TRUTH):\n${JSON.stringify(baseResume, null, 2)}`,
    config: {
      systemInstruction:
        'You are an expert ATS resume editor. STRICT ANTI-HALLUCINATION RULE: Never invent companies, job titles, dates, degrees, metrics, or skills that are not truthfully supported by the Base Resume JSON. Never claim experience with Gap Skills that the candidate does not possess. Instead, reframe real accomplishments and mirror exact JD terminology where truthfully aligned. Return every experience entry with paired original and tailored bullets, a concise high-signal cover note (under 140 words), and 2 realistic portal screening questions with honest answers grounded in the base resume.',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          tailoredSummary: { type: Type.STRING },
          matchedKeywords: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          emphasizedSkills: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          tailoredExperience: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                experienceId: { type: Type.STRING },
                company: { type: Type.STRING },
                role: { type: Type.STRING },
                location: { type: Type.STRING },
                period: { type: Type.STRING },
                bullets: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      original: { type: Type.STRING },
                      tailored: { type: Type.STRING },
                      keywordsAdded: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING },
                      },
                      rationale: { type: Type.STRING },
                    },
                    required: ['original', 'tailored', 'keywordsAdded', 'rationale'],
                  },
                },
              },
              required: ['experienceId', 'company', 'role', 'location', 'period', 'bullets'],
            },
          },
          coverNote: { type: Type.STRING },
          screeningAnswers: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                id: { type: Type.STRING },
                question: { type: Type.STRING },
                answer: { type: Type.STRING },
              },
              required: ['id', 'question', 'answer'],
            },
          },
        },
        required: [
          'tailoredSummary',
          'matchedKeywords',
          'emphasizedSkills',
          'tailoredExperience',
          'coverNote',
          'screeningAnswers',
        ],
      },
    },
  });

  const parsed = JSON.parse((res.text ?? '{}').trim()) as Omit<
    TailoredResumeResult,
    'baseResumeId' | 'baseResumeName' | 'originalSummary' | 'pdfFilename'
  >;

  return {
    baseResumeId: baseResume.id,
    baseResumeName: baseResume.name,
    originalSummary: baseResume.summary,
    tailoredSummary: parsed.tailoredSummary || baseResume.summary,
    matchedKeywords: parsed.matchedKeywords ?? [],
    emphasizedSkills: parsed.emphasizedSkills ?? baseResume.skills.slice(0, 8),
    tailoredExperience: parsed.tailoredExperience ?? [],
    coverNote: parsed.coverNote ?? '',
    screeningAnswers: parsed.screeningAnswers ?? [],
    pdfFilename: buildSafePdfFilename(baseResume.fullName, job.company, job.role),
  };
}

export async function parseResumePdfToProfile(
  pdfBase64: string,
  filename: string,
): Promise<BaseResumeProfile> {
  const ai = getGeminiClient();

  const res = await generateContentResilient(ai, {
    contents: {
      parts: [
        {
          inlineData: {
            mimeType: 'application/pdf',
            data: pdfBase64,
          },
        },
        {
          text: `Parse this uploaded resume PDF ("${filename}") into a structured JSON Base Resume profile for the Resume Library. Preserve all factual bullets, dates, companies, and skills accurately without inventing details.`,
        },
      ],
    },
    config: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING, description: 'Short descriptive profile label derived from this resume' },
          targetTrack: { type: Type.STRING, description: 'Primary career track for this resume' },
          tags: { type: Type.ARRAY, items: { type: Type.STRING } },
          fullName: { type: Type.STRING },
          headline: { type: Type.STRING },
          email: { type: Type.STRING },
          phone: { type: Type.STRING },
          location: { type: Type.STRING },
          linkedinUrl: { type: Type.STRING },
          githubUrl: { type: Type.STRING },
          portfolioUrl: { type: Type.STRING },
          summary: { type: Type.STRING },
          skills: { type: Type.ARRAY, items: { type: Type.STRING } },
          experience: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                company: { type: Type.STRING },
                role: { type: Type.STRING },
                location: { type: Type.STRING },
                period: { type: Type.STRING },
                bullets: { type: Type.ARRAY, items: { type: Type.STRING } },
              },
              required: ['company', 'role', 'location', 'period', 'bullets'],
            },
          },
          education: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                institution: { type: Type.STRING },
                degree: { type: Type.STRING },
                period: { type: Type.STRING },
                details: { type: Type.STRING },
              },
              required: ['institution', 'degree', 'period'],
            },
          },
        },
        required: [
          'name',
          'targetTrack',
          'tags',
          'fullName',
          'headline',
          'email',
          'summary',
          'skills',
          'experience',
          'education',
        ],
      },
    },
  });

  const parsed = JSON.parse((res.text ?? '{}').trim()) as Partial<BaseResumeProfile>;
  const now = new Date().toISOString();
  const id = `res_${Date.now()}`;

  return {
    id,
    name: parsed.name?.trim() || filename.replace(/\.pdf$/i, ''),
    targetTrack: parsed.targetTrack?.trim() || '',
    preferredRoles: [],
    tags: (parsed.tags ?? []).slice(0, 8),
    updatedAt: now,
    fullName: parsed.fullName?.trim() || '',
    headline: parsed.headline?.trim() || '',
    email: parsed.email?.trim() || '',
    phone: parsed.phone?.trim() || '',
    location: parsed.location?.trim() || '',
    linkedinUrl: parsed.linkedinUrl?.trim() || '',
    githubUrl: parsed.githubUrl?.trim() || '',
    portfolioUrl: parsed.portfolioUrl?.trim() || '',
    summary: parsed.summary?.trim() || '',
    skills: parsed.skills ?? [],
    experience: (parsed.experience ?? []).map((e, idx) => ({
      id: `exp_${Date.now()}_${idx}`,
      company: e.company || '',
      role: e.role || '',
      location: e.location || '',
      period: e.period || '',
      bullets: Array.isArray(e.bullets) ? e.bullets : [],
    })),
    education: (parsed.education ?? []).map((e, idx) => ({
      id: `edu_${Date.now()}_${idx}`,
      institution: e.institution || '',
      degree: e.degree || '',
      period: e.period || '',
      details: e.details || '',
    })),
  };
}

const PORTAL_DOMAIN_HINTS: Record<JobPortalId, string> = {
  LinkedIn: 'linkedin.com/jobs',
  Greenhouse: 'boards.greenhouse.io or job-boards.greenhouse.io',
  Lever: 'jobs.lever.co',
  Ashby: 'jobs.ashbyhq.com',
  Naukri: 'naukri.com',
  Indeed: 'indeed.com',
  Wellfound: 'wellfound.com/jobs',
};

function sanitizeHttpUrl(raw?: string): string {
  if (!raw) return '';
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    return '';
  }
  return '';
}

function inferPortalFromUrl(url: string, fallback: string, allowed: JobPortalId[]): string {
  const lower = url.toLowerCase();
  if (lower.includes('greenhouse.io')) return 'Greenhouse';
  if (lower.includes('lever.co')) return 'Lever';
  if (lower.includes('ashbyhq.com')) return 'Ashby';
  if (lower.includes('linkedin.com')) return 'LinkedIn';
  if (lower.includes('naukri.com')) return 'Naukri';
  if (lower.includes('indeed.com')) return 'Indeed';
  if (lower.includes('wellfound.com') || lower.includes('angel.co')) return 'Wellfound';
  if (fallback && allowed.some((p) => p.toLowerCase() === fallback.toLowerCase())) {
    return allowed.find((p) => p.toLowerCase() === fallback.toLowerCase())!;
  }
  return fallback || allowed[0] || 'Job Portal';
}

export async function scrapeJobsAcrossPortals(params: {
  query: string;
  location?: string;
  portals: JobPortalId[];
  resumeContext?: BaseResumeProfile;
  maxResults?: number;
}): Promise<{
  jobs: Array<Omit<ScrapedJobOpening, 'alreadyInNotion' | 'existingNotionStatus'>>;
  groundingSources: Array<{ title: string; uri: string }>;
}> {
  const ai = getGeminiClient();
  const portals: JobPortalId[] =
    params.portals.length > 0
      ? params.portals
      : ['LinkedIn', 'Greenhouse', 'Lever', 'Ashby', 'Indeed'];
  const maxResults = Math.max(3, Math.min(12, params.maxResults ?? 8));
  const locationText = params.location?.trim() || 'Remote or major tech hubs';

  const portalListText = portals
    .map((p) => `- ${p} (${PORTAL_DOMAIN_HINTS[p]})`)
    .join('\n');

  const candidateHint = params.resumeContext
    ? `\nCandidate Selected Base Resume Context:\nTrack: ${params.resumeContext.targetTrack}\nTop Skills: ${params.resumeContext.skills.slice(0, 12).join(', ')}\n`
    : '';

  // Step A: Grounded live web search across the requested job portals (returns strict JSON directly to minimize API calls)
  const searchPrompt = `Search for real, currently open or recently listed job postings matching:
Role / Keywords: "${params.query.trim()}"
Location Preference: "${locationText}"
${candidateHint}
Prioritize findings across these job portals:
${portalListText}

Find up to ${maxResults} distinct real job openings spread across multiple portals.
Return ONLY a valid JSON object matching this exact schema (no markdown commentary outside the JSON):
{
  "jobs": [
    {
      "company": "Exact Company Name",
      "role": "Exact Job Title",
      "portal": "LinkedIn | Greenhouse | Lever | Ashby | Naukri | Indeed | Wellfound",
      "location": "Remote or City/Hybrid",
      "jobUrl": "Direct real http/https posting URL from search results (or empty string if unavailable)",
      "postedHint": "Active listing or recency hint",
      "summary": "Crisp 1-2 sentence overview of the role",
      "jobDescription": "Detailed 180+ character description of responsibilities, required skills, and tech stack from the listing"
    }
  ]
}

Rules:
- Only report real companies and real job openings surfaced by Google Search.
- Never invent fake companies or placeholder URLs like example.com.`;

  const searchRes = await generateContentResilient(ai, {
    contents: searchPrompt,
    config: {
      tools: [{ googleSearch: {} }],
      systemInstruction:
        'You are a multi-portal job discovery agent using Google Search grounding. Gather real, specific job listings across the requested job portals (Greenhouse, Lever, Ashby, LinkedIn, Naukri, Indeed, Wellfound) and output ONLY valid JSON matching the requested schema.',
    },
  });

  const rawSearchFindings = (searchRes.text ?? '').trim();
  const rawChunks =
    searchRes.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];

  const seenUris = new Set<string>();
  const groundingSources: Array<{ title: string; uri: string }> = [];
  for (const chunk of rawChunks) {
    const uri = sanitizeHttpUrl(chunk.web?.uri);
    const title = (chunk.web?.title ?? '').trim() || uri;
    if (uri && !seenUris.has(uri)) {
      seenUris.add(uri);
      groundingSources.push({ title, uri });
    }
  }

  type RawScrapedPayload = {
    jobs?: Array<{
      company?: string;
      role?: string;
      portal?: string;
      location?: string;
      jobUrl?: string;
      summary?: string;
      jobDescription?: string;
      postedHint?: string;
    }>;
  };

  let parsed: RawScrapedPayload | null = null;
  // Try parsing JSON directly from Pass 1 (saves a second Gemini API call)
  if (rawSearchFindings) {
    const fencedMatch = rawSearchFindings.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const jsonCandidate = (fencedMatch ? fencedMatch[1] : rawSearchFindings).trim();
    const firstBrace = jsonCandidate.indexOf('{');
    const lastBrace = jsonCandidate.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        const maybe = JSON.parse(jsonCandidate.slice(firstBrace, lastBrace + 1)) as RawScrapedPayload;
        if (Array.isArray(maybe.jobs)) {
          parsed = maybe;
        }
      } catch {
        parsed = null;
      }
    }
  }

  // Step B (Fallback only): Structure narrative search findings into strict JSON if Pass 1 wasn't JSON
  if (!parsed) {
    const structurePrompt = `Convert the following live multi-portal job search findings and verified grounding URLs into a clean, deduplicated JSON array of up to ${maxResults} job openings.

Search Query: "${params.query.trim()}"
Location Preference: "${locationText}"
Requested Portals: ${portals.join(', ')}

Grounded Search Findings:
${rawSearchFindings || 'No narrative text returned; extract from grounding sources below.'}

Verified Grounding Source URLs:
${JSON.stringify(groundingSources.slice(0, 20), null, 2)}

Rules:
- Only include real job openings grounded in the search findings and grounding sources above.
- Never invent fake companies or placeholder URLs like example.com.
- Match each opening to its actual URL from the search findings or verified grounding sources (if no exact URL was returned for a specific listing, leave jobUrl as empty string "").
- Ensure each jobDescription is comprehensive (at least 180 characters) summarizing the role responsibilities, required skills, and tech stack from the search findings so downstream ATS Match Scoring works accurately.`;

    const structuredRes = await generateContentResilient(ai, {
      contents: structurePrompt,
      config: {
        systemInstruction:
          'You are a strict JSON job-listing normalizer. Output only verified job openings derived from the provided search findings and grounding URLs.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            jobs: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  company: { type: Type.STRING },
                  role: { type: Type.STRING },
                  portal: { type: Type.STRING },
                  location: { type: Type.STRING },
                  jobUrl: { type: Type.STRING },
                  summary: { type: Type.STRING },
                  jobDescription: { type: Type.STRING },
                  postedHint: { type: Type.STRING },
                },
                required: [
                  'company',
                  'role',
                  'portal',
                  'location',
                  'jobUrl',
                  'summary',
                  'jobDescription',
                ],
              },
            },
          },
          required: ['jobs'],
        },
      },
    });

    parsed = JSON.parse((structuredRes.text ?? '{}').trim()) as RawScrapedPayload;
  }

  const dedupKeys = new Set<string>();
  const jobs: Array<Omit<ScrapedJobOpening, 'alreadyInNotion' | 'existingNotionStatus'>> = [];

  for (let i = 0; i < (parsed.jobs ?? []).length; i += 1) {
    const item = parsed.jobs![i];
    const company = (item.company ?? '').trim();
    const role = (item.role ?? '').trim();
    if (!company || !role) continue;

    const key = `${company.toLowerCase()}::${role.toLowerCase()}`;
    if (dedupKeys.has(key)) continue;
    dedupKeys.add(key);

    const safeUrl = sanitizeHttpUrl(item.jobUrl);
    const portal = inferPortalFromUrl(safeUrl, (item.portal ?? '').trim(), portals);
    const summary = (item.summary ?? '').trim() || `${role} at ${company} (${portal}).`;
    const jd = (item.jobDescription ?? '').trim();
    const jobDescription =
      jd.length >= 60
        ? jd
        : `${role} at ${company} (${item.location?.trim() || locationText}). ${summary}`;

    jobs.push({
      id: `job_${Date.now()}_${i}`,
      company,
      role,
      portal,
      location: (item.location ?? '').trim() || locationText,
      jobUrl: safeUrl,
      summary,
      jobDescription,
      postedHint: (item.postedHint ?? '').trim() || 'Active listing',
    });

    if (jobs.length >= maxResults) break;
  }

  return {
    jobs,
    groundingSources,
  };
}

