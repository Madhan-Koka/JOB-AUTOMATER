import type { BaseResumeProfile, JobPortalId, ScrapedJobOpening } from '../src/types.ts';

type RawOpening = Omit<ScrapedJobOpening, 'alreadyInNotion' | 'existingNotionStatus'>;

interface ScoredCandidate {
  opening: RawOpening;
  score: number;
  sourceTitle: string;
  sourceUri: string;
}

const GREENHOUSE_BOARDS: Array<{ slug: string; company: string }> = [
  { slug: 'anthropic', company: 'Anthropic' },
  { slug: 'stripe', company: 'Stripe' },
  { slug: 'vercel', company: 'Vercel' },
  { slug: 'cloudflare', company: 'Cloudflare' },
  { slug: 'figma', company: 'Figma' },
  { slug: 'databricks', company: 'Databricks' },
  { slug: 'scaleai', company: 'Scale AI' },
  { slug: 'discord', company: 'Discord' },
  { slug: 'coinbase', company: 'Coinbase' },
];

const ASHBY_BOARDS: Array<{ slug: string; company: string }> = [
  { slug: 'notion', company: 'Notion' },
  { slug: 'linear', company: 'Linear' },
  { slug: 'supabase', company: 'Supabase' },
  { slug: 'replit', company: 'Replit' },
  { slug: 'perplexity', company: 'Perplexity' },
  { slug: 'elevenlabs', company: 'ElevenLabs' },
  { slug: 'ramp', company: 'Ramp' },
  { slug: 'vanta', company: 'Vanta' },
  { slug: 'openai', company: 'OpenAI' },
];

const LEVER_BOARDS: Array<{ slug: string; company: string }> = [
  { slug: 'palantir', company: 'Palantir' },
  { slug: 'spotify', company: 'Spotify' },
  { slug: 'ro', company: 'Ro' },
];

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'into',
  'that',
  'this',
  'role',
  'jobs',
  'job',
  'openings',
  'looking',
  'seeking',
  'remote',
  'hybrid',
  'onsite',
  'or',
  'in',
  'at',
  'to',
  'of',
  'a',
  'an',
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9+#.\s]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
}

function stripHtml(raw: string): string {
  return raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatPostedDate(raw?: string | number | null): string {
  if (!raw) return 'Active listing';
  const date = typeof raw === 'number' ? new Date(raw) : new Date(raw);
  if (Number.isNaN(date.getTime())) return 'Active listing';
  const diffDays = Math.max(0, Math.floor((Date.now() - date.getTime()) / (1000 * 60 * 60 * 24)));
  if (diffDays === 0) return 'Updated today';
  if (diffDays === 1) return 'Updated 1d ago';
  if (diffDays <= 30) return `Updated ${diffDays}d ago`;
  return `Listed ${date.toISOString().slice(0, 10)}`;
}

const LOCATION_ALIASES: Record<string, string[]> = {
  remote: ['remote', 'worldwide', 'anywhere', 'distributed', 'work from home', 'wfh'],
  hybrid: ['hybrid'],
  onsite: ['on-site', 'onsite', 'in-office', 'in office'],
  sf: ['san francisco', 'sf', 'bay area'],
  'san francisco': ['san francisco', 'sf', 'bay area'],
  nyc: ['new york', 'nyc', 'manhattan', 'brooklyn'],
  'new york': ['new york', 'nyc', 'manhattan', 'brooklyn'],
  us: ['united states', 'usa', 'u.s.', 'us', 'north america'],
  usa: ['united states', 'usa', 'u.s.', 'us', 'north america'],
  'united states': ['united states', 'usa', 'u.s.', 'us', 'north america'],
  uk: ['united kingdom', 'uk', 'london', 'england'],
  'united kingdom': ['united kingdom', 'uk', 'london', 'england'],
  london: ['london', 'united kingdom', 'uk'],
  bengaluru: ['bengaluru', 'bangalore', 'india'],
  bangalore: ['bengaluru', 'bangalore', 'india'],
  india: ['india', 'bengaluru', 'bangalore', 'hyderabad', 'pune', 'mumbai', 'delhi', 'gurgaon', 'noida', 'chennai'],
  hyderabad: ['hyderabad', 'india'],
  mumbai: ['mumbai', 'india'],
  pune: ['pune', 'india'],
  canada: ['canada', 'toronto', 'vancouver', 'montreal'],
  europe: ['europe', 'emea', 'germany', 'berlin', 'london', 'uk', 'france', 'paris', 'amsterdam', 'dublin', 'ireland'],
  germany: ['germany', 'berlin', 'munich', 'frankfurt', 'hamburg'],
};

const MULTI_WORD_LOCATIONS = [
  'san francisco',
  'new york',
  'united states',
  'united kingdom',
  'bay area',
  'los angeles',
  'north america',
  'work from home',
  'in office',
];

const IGNORE_LOCATION_WORDS = new Set(['any', 'anywhere', 'all', 'everywhere', 'global', 'or', 'and', 'in']);

export function parseLocationFilters(rawLocation?: string): string[] {
  const cleaned = (rawLocation || '').trim().toLowerCase();
  if (!cleaned || IGNORE_LOCATION_WORDS.has(cleaned)) return [];

  const terms = new Set<string>();
  let remaining = cleaned;

  for (const phrase of MULTI_WORD_LOCATIONS) {
    if (remaining.includes(phrase)) {
      terms.add(phrase);
      for (const alias of LOCATION_ALIASES[phrase] ?? []) {
        terms.add(alias);
      }
      remaining = remaining.replaceAll(phrase, ' ');
    }
  }

  const parts = remaining
    .split(/[,/|;\s]+/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 2 && !IGNORE_LOCATION_WORDS.has(p));

  for (const part of parts) {
    terms.add(part);
    for (const alias of LOCATION_ALIASES[part] ?? []) {
      terms.add(alias);
    }
  }

  return Array.from(terms);
}

export function matchesLocationFilter(jobLocation: string, locationKeywords: string[]): boolean {
  if (locationKeywords.length === 0) return true;
  const hay = (jobLocation || '').toLowerCase();
  if (!hay) return false;

  for (const kw of locationKeywords) {
    if (kw.length <= 3) {
      const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i');
      if (regex.test(hay)) return true;
    } else if (hay.includes(kw)) {
      return true;
    }
  }
  return false;
}

function computeRelevanceScore(
  title: string,
  location: string,
  body: string,
  queryTokens: string[],
  locationKeywords: string[],
  resumeTokens: string[],
): number {
  const titleLower = title.toLowerCase();
  const locLower = location.toLowerCase();
  const bodyLower = body.toLowerCase().slice(0, 3500);

  let score = 0;
  let queryHits = 0;

  for (const tok of queryTokens) {
    if (titleLower.includes(tok)) {
      score += 14;
      queryHits += 1;
    } else if (bodyLower.includes(tok)) {
      score += 4;
      queryHits += 1;
    }
  }

  if (queryTokens.length > 0 && queryHits === 0) {
    return 0;
  }

  if (locationKeywords.length > 0) {
    if (matchesLocationFilter(location, locationKeywords)) {
      score += 32;
    }
  } else if (locLower.includes('remote')) {
    score += 3;
  }

  for (const rTok of resumeTokens) {
    if (titleLower.includes(rTok)) score += 3;
    else if (bodyLower.includes(rTok)) score += 1;
  }

  return score;
}

async function fetchJsonWithTimeout<T>(url: string, timeoutMs = 4500): Promise<T | null> {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'CadenceMultiPortalScraper/1.0',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

async function scrapeGreenhouseBoards(
  queryTokens: string[],
  locationTokens: string[],
  resumeTokens: string[],
): Promise<ScoredCandidate[]> {
  type GhListResp = {
    jobs?: Array<{
      id: number;
      title: string;
      absolute_url: string;
      updated_at?: string;
      location?: { name?: string };
    }>;
  };
  type GhDetailResp = {
    content?: string;
  };

  const results = await Promise.all(
    GREENHOUSE_BOARDS.map(async ({ slug, company }) => {
      const listUrl = `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs`;
      const data = await fetchJsonWithTimeout<GhListResp>(listUrl, 4500);
      if (!data?.jobs?.length) return [];

      // First pass: rank by title + location
      const prelim = data.jobs
        .map((j) => {
          const loc = j.location?.name || 'Remote / Hybrid';
          const s = computeRelevanceScore(
            j.title,
            loc,
            '',
            queryTokens,
            locationTokens,
            resumeTokens,
          );
          return { j, loc, s };
        })
        .filter((x) => x.s > 0)
        .sort((a, b) => b.s - a.s)
        .slice(0, locationTokens.length > 0 ? 4 : 2);

      const detailed: ScoredCandidate[] = [];
      for (const item of prelim) {
        const detail = await fetchJsonWithTimeout<GhDetailResp>(
          `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs/${item.j.id}`,
          3500,
        );
        const cleanDesc = detail?.content
          ? stripHtml(detail.content).slice(0, 3200)
          : `${item.j.title} at ${company} (${item.loc}). Active Greenhouse engineering opening.`;

        const summary =
          cleanDesc.length > 220 ? `${cleanDesc.slice(0, 217).trim()}...` : cleanDesc;

        const finalScore = computeRelevanceScore(
          item.j.title,
          item.loc,
          cleanDesc,
          queryTokens,
          locationTokens,
          resumeTokens,
        );

        detailed.push({
          score: finalScore,
          sourceTitle: `${company} Careers (Greenhouse)`,
          sourceUri: `https://boards.greenhouse.io/${slug}`,
          opening: {
            id: `gh_${slug}_${item.j.id}`,
            company,
            role: item.j.title.trim(),
            portal: 'Greenhouse',
            location: item.loc,
            jobUrl: item.j.absolute_url || `https://boards.greenhouse.io/${slug}/jobs/${item.j.id}`,
            postedHint: formatPostedDate(item.j.updated_at),
            summary,
            jobDescription: cleanDesc,
          },
        });
      }
      return detailed;
    }),
  );

  return results.flat();
}

async function scrapeAshbyBoards(
  queryTokens: string[],
  locationTokens: string[],
  resumeTokens: string[],
): Promise<ScoredCandidate[]> {
  type AshbyResp = {
    jobs?: Array<{
      id: string;
      title: string;
      location?: string;
      isRemote?: boolean;
      jobUrl?: string;
      publishedAt?: string;
      descriptionPlain?: string;
      descriptionHtml?: string;
    }>;
  };

  const results = await Promise.all(
    ASHBY_BOARDS.map(async ({ slug, company }) => {
      const apiUrl = `https://api.ashbyhq.com/posting-api/job-board/${slug}`;
      const data = await fetchJsonWithTimeout<AshbyResp>(apiUrl, 4500);
      if (!data?.jobs?.length) return [];

      return data.jobs
        .map((j) => {
          const loc = j.location || (j.isRemote ? 'Remote' : 'Hybrid');
          const rawBody = j.descriptionPlain || (j.descriptionHtml ? stripHtml(j.descriptionHtml) : '');
          const cleanDesc =
            rawBody.replace(/\s+/g, ' ').trim().slice(0, 3200) ||
            `${j.title} at ${company} (${loc}). Active Ashby job opening.`;
          const score = computeRelevanceScore(
            j.title,
            loc,
            cleanDesc,
            queryTokens,
            locationTokens,
            resumeTokens,
          );
          return { j, loc, cleanDesc, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, locationTokens.length > 0 ? 4 : 2)
        .map<ScoredCandidate>(({ j, loc, cleanDesc, score }) => ({
          score,
          sourceTitle: `${company} Jobs (Ashby)`,
          sourceUri: `https://jobs.ashbyhq.com/${slug}`,
          opening: {
            id: `ashby_${slug}_${j.id}`,
            company,
            role: j.title.trim(),
            portal: 'Ashby',
            location: loc,
            jobUrl: j.jobUrl || `https://jobs.ashbyhq.com/${slug}/${j.id}`,
            postedHint: formatPostedDate(j.publishedAt),
            summary:
              cleanDesc.length > 220 ? `${cleanDesc.slice(0, 217).trim()}...` : cleanDesc,
            jobDescription: cleanDesc,
          },
        }));
    }),
  );

  return results.flat();
}

async function scrapeLeverBoards(
  queryTokens: string[],
  locationTokens: string[],
  resumeTokens: string[],
): Promise<ScoredCandidate[]> {
  type LeverItem = {
    id: string;
    text: string;
    hostedUrl?: string;
    createdAt?: number;
    categories?: { location?: string; team?: string };
    descriptionPlain?: string;
    lists?: Array<{ text?: string; content?: string }>;
  };

  const results = await Promise.all(
    LEVER_BOARDS.map(async ({ slug, company }) => {
      const apiUrl = `https://api.lever.co/v0/postings/${slug}?mode=json`;
      const data = await fetchJsonWithTimeout<LeverItem[]>(apiUrl, 4500);
      if (!Array.isArray(data) || data.length === 0) return [];

      return data
        .map((j) => {
          const loc = j.categories?.location || 'Remote / Hybrid';
          const listText = (j.lists ?? [])
            .map((l) => `${l.text || ''}: ${stripHtml(l.content || '')}`)
            .join(' ');
          const cleanDesc = `${j.descriptionPlain || ''} ${listText}`
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 3200);
          const score = computeRelevanceScore(
            j.text,
            loc,
            cleanDesc,
            queryTokens,
            locationTokens,
            resumeTokens,
          );
          return { j, loc, cleanDesc, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, locationTokens.length > 0 ? 4 : 2)
        .map<ScoredCandidate>(({ j, loc, cleanDesc, score }) => ({
          score,
          sourceTitle: `${company} Postings (Lever)`,
          sourceUri: `https://jobs.lever.co/${slug}`,
          opening: {
            id: `lever_${slug}_${j.id}`,
            company,
            role: j.text.trim(),
            portal: 'Lever',
            location: loc,
            jobUrl: j.hostedUrl || `https://jobs.lever.co/${slug}/${j.id}`,
            postedHint: formatPostedDate(j.createdAt),
            summary:
              cleanDesc.length > 220 ? `${cleanDesc.slice(0, 217).trim()}...` : cleanDesc,
            jobDescription:
              cleanDesc.length >= 60
                ? cleanDesc
                : `${j.text} at ${company} (${loc}). Active Lever job posting.`,
          },
        }));
    }),
  );

  return results.flat();
}

async function scrapePublicAggregatorFeeds(
  query: string,
  queryTokens: string[],
  locationTokens: string[],
  resumeTokens: string[],
): Promise<ScoredCandidate[]> {
  const candidates: ScoredCandidate[] = [];

  // 1. Remotive live remote job board feed
  const primaryTerm = queryTokens[0] || query.split(/\s+/)[0] || 'engineer';
  type RemotiveResp = {
    jobs?: Array<{
      id: number;
      url: string;
      title: string;
      company_name: string;
      candidate_required_location?: string;
      publication_date?: string;
      description?: string;
    }>;
  };
  const remotive = await fetchJsonWithTimeout<RemotiveResp>(
    `https://remotive.com/api/remote-jobs?search=${encodeURIComponent(primaryTerm)}&limit=25`,
    4500,
  );
  for (const j of remotive?.jobs ?? []) {
    const loc = j.candidate_required_location || 'Remote';
    const cleanDesc = stripHtml(j.description || '').slice(0, 3000);
    const score = computeRelevanceScore(
      j.title,
      loc,
      cleanDesc,
      queryTokens,
      locationTokens,
      resumeTokens,
    );
    if (score <= 0) continue;
    candidates.push({
      score,
      sourceTitle: 'Remotive Remote Jobs Board',
      sourceUri: 'https://remotive.com/remote-jobs',
      opening: {
        id: `remotive_${j.id}`,
        company: j.company_name.trim(),
        role: j.title.trim(),
        portal: 'Remotive',
        location: loc,
        jobUrl: j.url,
        postedHint: formatPostedDate(j.publication_date),
        summary: cleanDesc.length > 220 ? `${cleanDesc.slice(0, 217).trim()}...` : cleanDesc,
        jobDescription:
          cleanDesc.length >= 60 ? cleanDesc : `${j.title} at ${j.company_name} (${loc}).`,
      },
    });
  }

  // 2. Arbeitnow live global/tech job board feed
  type ArbeitnowResp = {
    data?: Array<{
      slug: string;
      company_name: string;
      title: string;
      description?: string;
      remote?: boolean;
      url: string;
      location?: string;
      created_at?: number;
    }>;
  };
  const arbeitnow = await fetchJsonWithTimeout<ArbeitnowResp>(
    'https://www.arbeitnow.com/api/job-board-api',
    4500,
  );
  for (const j of (arbeitnow?.data ?? []).slice(0, 120)) {
    const loc = j.location || (j.remote ? 'Remote' : 'Hybrid');
    const cleanDesc = stripHtml(j.description || '').slice(0, 3000);
    const score = computeRelevanceScore(
      j.title,
      loc,
      cleanDesc,
      queryTokens,
      locationTokens,
      resumeTokens,
    );
    if (score <= 0) continue;
    candidates.push({
      score,
      sourceTitle: 'Arbeitnow Job Board',
      sourceUri: 'https://www.arbeitnow.com/jobs',
      opening: {
        id: `arbeit_${j.slug}`,
        company: j.company_name.trim(),
        role: j.title.trim(),
        portal: 'Arbeitnow',
        location: loc,
        jobUrl: j.url,
        postedHint: formatPostedDate(j.created_at ? j.created_at * 1000 : undefined),
        summary: cleanDesc.length > 220 ? `${cleanDesc.slice(0, 217).trim()}...` : cleanDesc,
        jobDescription:
          cleanDesc.length >= 60 ? cleanDesc : `${j.title} at ${j.company_name} (${loc}).`,
      },
    });
  }

  return candidates.sort((a, b) => b.score - a.score).slice(0, locationTokens.length > 0 ? 8 : 4);
}

/**
 * Direct live multi-portal scraper querying real public ATS & job board APIs
 * (Greenhouse, Ashby, Lever, Remotive, Arbeitnow) with balanced cross-portal selection.
 */
export async function scrapeLivePublicPortals(params: {
  query: string;
  location?: string;
  portals: JobPortalId[];
  resumeContext?: BaseResumeProfile;
  maxResults?: number;
}): Promise<{
  jobs: RawOpening[];
  groundingSources: Array<{ title: string; uri: string }>;
}> {
  const queryTokens = tokenize(params.query);
  const locationKeywords = parseLocationFilters(params.location);
  const resumeTokens = params.resumeContext
    ? tokenize(params.resumeContext.skills.slice(0, 8).join(' '))
    : [];
  const maxResults = Math.max(4, Math.min(12, params.maxResults ?? 8));

  const wantsAllOrBroad =
    params.portals.includes('LinkedIn') ||
    params.portals.includes('Indeed') ||
    params.portals.includes('Wellfound') ||
    params.portals.includes('Naukri');

  const tasks: Array<Promise<ScoredCandidate[]>> = [];
  if (params.portals.includes('Greenhouse') || wantsAllOrBroad) {
    tasks.push(scrapeGreenhouseBoards(queryTokens, locationKeywords, resumeTokens));
  }
  if (params.portals.includes('Ashby') || wantsAllOrBroad) {
    tasks.push(scrapeAshbyBoards(queryTokens, locationKeywords, resumeTokens));
  }
  if (params.portals.includes('Lever') || wantsAllOrBroad) {
    tasks.push(scrapeLeverBoards(queryTokens, locationKeywords, resumeTokens));
  }
  if (wantsAllOrBroad) {
    tasks.push(scrapePublicAggregatorFeeds(params.query, queryTokens, locationKeywords, resumeTokens));
  }

  const settled = await Promise.allSettled(tasks);
  const rawCandidates: ScoredCandidate[] = [];
  for (const res of settled) {
    if (res.status === 'fulfilled') {
      rawCandidates.push(...res.value);
    }
  }

  // Strictly enforce location filtering when matching openings exist
  const locationMatched =
    locationKeywords.length > 0
      ? rawCandidates.filter((c) => matchesLocationFilter(c.opening.location, locationKeywords))
      : rawCandidates;
  const allCandidates = locationMatched.length > 0 ? locationMatched : rawCandidates;

  // Sort globally by relevance, then pick balanced openings across portals and companies
  allCandidates.sort((a, b) => b.score - a.score);

  const selected: ScoredCandidate[] = [];
  const seenKey = new Set<string>();
  const companyCount = new Map<string, number>();
  const portalCount = new Map<string, number>();

  for (const cand of allCandidates) {
    const key = `${cand.opening.company.toLowerCase()}::${cand.opening.role.toLowerCase()}`;
    if (seenKey.has(key)) continue;

    const cCount = companyCount.get(cand.opening.company) ?? 0;
    if (cCount >= 1 && selected.length < maxResults - 2) continue;

    const pCount = portalCount.get(cand.opening.portal) ?? 0;
    if (pCount >= 3 && selected.length < maxResults - 1) continue;

    seenKey.add(key);
    companyCount.set(cand.opening.company, cCount + 1);
    portalCount.set(cand.opening.portal, pCount + 1);
    selected.push(cand);

    if (selected.length >= maxResults) break;
  }

  // Top up if strict diversity left room
  if (selected.length < maxResults) {
    for (const cand of allCandidates) {
      const key = `${cand.opening.company.toLowerCase()}::${cand.opening.role.toLowerCase()}`;
      if (seenKey.has(key)) continue;
      seenKey.add(key);
      selected.push(cand);
      if (selected.length >= maxResults) break;
    }
  }

  const sourceMap = new Map<string, { title: string; uri: string }>();
  for (const cand of selected) {
    if (!sourceMap.has(cand.sourceUri)) {
      sourceMap.set(cand.sourceUri, { title: cand.sourceTitle, uri: cand.sourceUri });
    }
  }

  return {
    jobs: selected.map((c) => c.opening),
    groundingSources: Array.from(sourceMap.values()),
  };
}

/**
 * Deterministic Resume Library selector fallback when Gemini rate limits (429) occur.
 */
export function selectBaseResumeDeterministic(
  query: string,
  resumes: BaseResumeProfile[],
) {
  const tokens = tokenize(query);
  const ranked = resumes
    .map((r) => {
      const haystack = `${r.name} ${r.targetTrack} ${r.headline} ${r.tags.join(' ')} ${r.skills.join(' ')} ${r.summary}`.toLowerCase();
      let hits = 0;
      for (const tok of tokens) {
        if (haystack.includes(tok)) hits += 1;
      }
      const relevanceScore =
        tokens.length > 0
          ? Math.min(96, Math.max(40, Math.round(45 + (hits / tokens.length) * 50)))
          : 75;
      return {
        resumeId: r.id,
        resumeName: r.name,
        targetTrack: r.targetTrack,
        relevanceScore,
        reason:
          hits > 0
            ? `Matched ${hits} keyword(s) across ${r.targetTrack} skills and track tags.`
            : `Evaluated against ${r.targetTrack} profile.`,
      };
    })
    .sort((a, b) => b.relevanceScore - a.relevanceScore);

  const best = resumes.find((r) => r.id === ranked[0]?.resumeId) ?? resumes[0];
  return {
    selectedResumeId: best.id,
    selectedResumeName: best.name,
    targetTrack: best.targetTrack,
    selectionRationale: `Selected "${best.name}" (${best.targetTrack}) based on skill and track overlap with "${query}".`,
    rankedCandidates: ranked,
  };
}

export function matchBestPreferredRole(
  openingTitle: string,
  openingSummary: string,
  preferredRoles: string[],
): string {
  if (preferredRoles.length === 0) return '';
  if (preferredRoles.length === 1) return preferredRoles[0];
  const titleLower = openingTitle.toLowerCase();
  const bodyLower = `${openingTitle} ${openingSummary}`.toLowerCase();

  let bestRole = preferredRoles[0];
  let bestScore = -1;
  for (const pref of preferredRoles) {
    const tokens = tokenize(pref);
    let score = 0;
    if (titleLower.includes(pref.toLowerCase())) score += 10;
    for (const tok of tokens) {
      if (titleLower.includes(tok)) score += 3;
      else if (bodyLower.includes(tok)) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      bestRole = pref;
    }
  }
  return bestRole;
}

/**
 * Scrapes live full job description content for a previously searched opening URL.
 * Supports direct Greenhouse public API, direct HTML extraction, and clean fallback to cached snippet.
 */
export async function scrapeFullJobDescriptionForOpening(opening: {
  company: string;
  role: string;
  location: string;
  jobUrl: string;
  fallbackDescription: string;
}): Promise<{ summary: string; jobDescription: string; scrapedFullJd: boolean }> {
  const url = (opening.jobUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) {
    return {
      summary: opening.fallbackDescription.slice(0, 260),
      jobDescription: opening.fallbackDescription,
      scrapedFullJd: false,
    };
  }

  try {
    const parsedUrl = new URL(url);
    const host = parsedUrl.hostname.toLowerCase();

    // Fast path: Greenhouse JSON API (exact full JD + requirements without HTML noise)
    if (host === 'boards.greenhouse.io' || host === 'job-boards.greenhouse.io') {
      const m = parsedUrl.pathname.match(/^\/([a-zA-Z0-9_-]+)\/jobs\/(\d+)/);
      if (m) {
        const apiUrl = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(m[1])}/jobs/${encodeURIComponent(m[2])}`;
        const res = await fetch(apiUrl, {
          headers: { 'User-Agent': 'CadencePortalScraper/1.0', Accept: 'application/json' },
          signal: AbortSignal.timeout(4500),
        });
        if (res.ok) {
          const data = (await res.json()) as { content?: string };
          const cleaned = stripHtml(data.content || '').slice(0, 4500);
          if (cleaned.length >= 120) {
            return {
              summary: cleaned.slice(0, 260) + (cleaned.length > 260 ? '...' : ''),
              jobDescription: cleaned,
              scrapedFullJd: true,
            };
          }
        }
      }
    }

    // Generic live HTML scrape for Lever, Ashby, company career pages, etc.
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; CadencePortalScraper/1.0)',
        Accept: 'text/html,application/xhtml+xml',
      },
      signal: AbortSignal.timeout(4500),
    });
    if (res.ok) {
      const html = await res.text();
      const text = stripHtml(html).slice(0, 4500);
      if (text.length >= 220) {
        return {
          summary: text.slice(0, 260) + (text.length > 260 ? '...' : ''),
          jobDescription: text,
          scrapedFullJd: true,
        };
      }
    }
  } catch {
    // Fallback cleanly to discovered description
  }

  return {
    summary: opening.fallbackDescription.slice(0, 260),
    jobDescription: opening.fallbackDescription,
    scrapedFullJd: opening.fallbackDescription.length >= 220,
  };
}

