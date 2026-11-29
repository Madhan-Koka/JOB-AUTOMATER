import type {
  ApplicationRecord,
  ApplicationStatus,
  DeduplicationResult,
  McpToolSchema,
  NotionStatusInfo,
} from '../src/types.ts';
import {
  loadNotionDatabaseOverride,
  loadStagingApplications,
  saveNotionDatabaseOverride,
  saveStagingApplications,
} from './storage.ts';

const NOTION_API_BASE = 'https://api.notion.com/v1';
const NOTION_VERSION = '2022-06-28';

interface NotionPropertyMeta {
  id: string;
  type: string;
}

interface NotionDatabaseMeta {
  id?: string;
  title?: Array<{ plain_text?: string }>;
  url?: string;
  properties: Record<string, NotionPropertyMeta>;
}

interface ResolvedDatabase {
  databaseId: string;
  meta: NotionDatabaseMeta;
  resolvedFromPageId?: string;
}

class PageWithoutDatabaseError extends Error {
  pageId: string;
  pageTitle?: string;

  constructor(pageId: string, pageTitle?: string) {
    super(
      `Provided ID ${pageId} is a Notion page with no inline database yet. Create a "Job Applications" database inside this page or select an existing database in MCP & Setup.`,
    );
    this.pageId = pageId;
    this.pageTitle = pageTitle;
  }
}

export function extractNotionId(rawInput: string): string | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  // Match UUID with hyphens
  const hyphenUuid = trimmed.match(
    /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/,
  );
  if (hyphenUuid) return hyphenUuid[1].toLowerCase();

  // Match 32-char hex ID (from Notion URLs or raw ID)
  const cleanWithoutQuery = trimmed.split('?')[0].split('#')[0];
  const hex32 = cleanWithoutQuery.match(/([0-9a-fA-F]{32})(?:[^0-9a-fA-F]|$)/);
  if (hex32) {
    const h = hex32[1].toLowerCase();
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }

  return null;
}

function getNotionCredentials(): {
  token: string;
  databaseId: string;
  usingOverride: boolean;
} | null {
  const token = process.env.NOTION_TOKEN?.trim() || '';
  if (!token) return null;

  const overrideId = loadNotionDatabaseOverride();
  const envId = process.env.NOTION_DATABASE_ID?.trim() || '';
  const rawDbId = overrideId || envId;
  if (!rawDbId) return null;

  const normalized = extractNotionId(rawDbId) || rawDbId;
  return {
    token,
    databaseId: normalized,
    usingOverride: Boolean(overrideId),
  };
}

async function notionFetch<T>(
  endpoint: string,
  token: string,
  options: RequestInit = {},
): Promise<T> {
  const response = await fetch(`${NOTION_API_BASE}${endpoint}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      'Notion-Version': NOTION_VERSION,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });

  if (!response.ok) {
    let detail = `Notion API HTTP ${response.status}`;
    try {
      const errBody = (await response.json()) as { message?: string };
      if (errBody.message) detail = errBody.message;
    } catch {
      // ignore json parse error
    }
    throw new Error(detail);
  }
  return (await response.json()) as T;
}

async function resolveActiveNotionDatabase(
  token: string,
  configuredId: string,
): Promise<ResolvedDatabase> {
  try {
    const meta = await notionFetch<NotionDatabaseMeta>(
      `/databases/${encodeURIComponent(configuredId)}`,
      token,
      { method: 'GET' },
    );
    return { databaseId: configuredId, meta };
  } catch (err) {
    const message = err instanceof Error ? err.message : '';
    const isPageError =
      message.toLowerCase().includes('is a page, not a database') ||
      message.toLowerCase().includes('retrieve page api');

    if (!isPageError) {
      throw err;
    }

    // The configured ID is a Notion page — inspect child blocks for an inline child_database
    const children = await notionFetch<{
      results?: Array<{ id: string; type?: string; child_database?: { title?: string } }>;
    }>(`/blocks/${encodeURIComponent(configuredId)}/children?page_size=50`, token, {
      method: 'GET',
    });

    const childDbBlock = (children.results || []).find((b) => b.type === 'child_database');
    if (childDbBlock?.id) {
      const childMeta = await notionFetch<NotionDatabaseMeta>(
        `/databases/${encodeURIComponent(childDbBlock.id)}`,
        token,
        { method: 'GET' },
      );
      return {
        databaseId: childDbBlock.id,
        meta: childMeta,
        resolvedFromPageId: configuredId,
      };
    }

    // No inline database found yet inside that page — fetch page title for helpful 1-click creation
    let pageTitle: string | undefined;
    try {
      const pageMeta = await notionFetch<{
        properties?: Record<string, { title?: Array<{ plain_text?: string }> }>;
      }>(`/pages/${encodeURIComponent(configuredId)}`, token, { method: 'GET' });
      const titleProp = Object.values(pageMeta.properties || {}).find((p) =>
        Array.isArray(p?.title),
      );
      pageTitle = titleProp?.title?.map((t) => t.plain_text || '').join('') || undefined;
    } catch {
      // ignore
    }

    throw new PageWithoutDatabaseError(configuredId, pageTitle);
  }
}

export async function discoverNotionDatabases(): Promise<
  Array<{ id: string; title: string; url?: string }>
> {
  const token = process.env.NOTION_TOKEN?.trim() || '';
  if (!token) return [];
  try {
    const res = await notionFetch<{
      results?: Array<{
        id: string;
        object?: string;
        url?: string;
        title?: Array<{ plain_text?: string }>;
      }>;
    }>('/search', token, {
      method: 'POST',
      body: JSON.stringify({
        filter: { property: 'object', value: 'database' },
        page_size: 25,
      }),
    });

    return (res.results || [])
      .filter((item) => item.object === 'database')
      .map((item) => ({
        id: item.id,
        title:
          (item.title || []).map((t) => t.plain_text || '').join('').trim() ||
          'Untitled Database',
        url: item.url,
      }));
  } catch {
    return [];
  }
}

export async function createJobTrackerDatabaseInPage(
  rawPageId: string,
): Promise<NotionStatusInfo> {
  const token = process.env.NOTION_TOKEN?.trim() || '';
  if (!token) {
    throw new Error('NOTION_TOKEN is not configured in Settings > Secrets.');
  }
  const pageId = extractNotionId(rawPageId);
  if (!pageId) {
    throw new Error('Provide a valid Notion page ID or URL.');
  }

  const created = await notionFetch<{ id: string; url?: string }>('/databases', token, {
    method: 'POST',
    body: JSON.stringify({
      parent: { type: 'page_id', page_id: pageId },
      title: [{ type: 'text', text: { content: 'Job Applications' } }],
      properties: {
        Role: { title: {} },
        Company: { rich_text: {} },
        'Base Resume': { rich_text: {} },
        Status: {
          select: {
            options: [
              { name: 'Applied', color: 'green' },
              { name: 'Interviewing', color: 'yellow' },
              { name: 'Offer', color: 'blue' },
              { name: 'Draft', color: 'gray' },
              { name: 'Rejected', color: 'red' },
              { name: 'Skipped', color: 'default' },
            ],
          },
        },
        'Match Score': { number: { format: 'number' } },
        'Application Date': { date: {} },
        'Job URL': { url: {} },
        'PDF Path': { rich_text: {} },
      },
    }),
  });

  saveNotionDatabaseOverride(created.id);
  return getNotionStatus();
}

export async function setActiveNotionDatabaseId(
  rawInput: string | null,
): Promise<NotionStatusInfo> {
  if (!rawInput || !rawInput.trim()) {
    saveNotionDatabaseOverride(null);
    return getNotionStatus();
  }
  const parsed = extractNotionId(rawInput);
  if (!parsed) {
    throw new Error(
      'Could not find a valid 32-character Notion database ID in that input. Paste a Notion database URL or UUID.',
    );
  }
  saveNotionDatabaseOverride(parsed);
  return getNotionStatus();
}

function findPropKey(
  props: Record<string, NotionPropertyMeta>,
  candidates: string[],
  expectedTypes?: string[],
): string | null {
  const keys = Object.keys(props);
  for (const candidate of candidates) {
    const exact = keys.find((k) => k.toLowerCase() === candidate.toLowerCase());
    if (exact && (!expectedTypes || expectedTypes.includes(props[exact].type))) {
      return exact;
    }
  }
  if (expectedTypes) {
    const byType = keys.find((k) => expectedTypes.includes(props[k].type));
    if (byType) return byType;
  }
  return null;
}

function readPlainText(prop: Record<string, unknown> | undefined): string {
  if (!prop) return '';
  if (Array.isArray(prop.title)) {
    return (prop.title as Array<{ plain_text?: string }>)
      .map((t) => t.plain_text || '')
      .join('');
  }
  if (Array.isArray(prop.rich_text)) {
    return (prop.rich_text as Array<{ plain_text?: string }>)
      .map((t) => t.plain_text || '')
      .join('');
  }
  if (typeof prop.url === 'string') return prop.url;
  if (typeof prop.number === 'number') return String(prop.number);
  if (prop.select && typeof (prop.select as { name?: string }).name === 'string') {
    return (prop.select as { name: string }).name;
  }
  if (prop.status && typeof (prop.status as { name?: string }).name === 'string') {
    return (prop.status as { name: string }).name;
  }
  if (prop.date && typeof (prop.date as { start?: string }).start === 'string') {
    return (prop.date as { start: string }).start;
  }
  return '';
}

function extractPageRecord(
  page: {
    id: string;
    url?: string;
    created_time?: string;
    properties?: Record<string, Record<string, unknown>>;
  },
  bodyMarkdown = '',
): ApplicationRecord {
  const props = page.properties || {};
  const entries = Object.entries(props);

  const findByNamesOrType = (names: string[], fallbackType?: string) => {
    for (const name of names) {
      const hit = entries.find(([k]) => k.toLowerCase() === name.toLowerCase());
      if (hit) return hit[1];
    }
    if (fallbackType) {
      const hit = entries.find(([, v]) => v?.type === fallbackType);
      if (hit) return hit[1];
    }
    return undefined;
  };

  const role =
    readPlainText(
      findByNamesOrType(['Role', 'Job Role', 'Position', 'Job Title', 'Name'], 'title'),
    ) || 'Untitled Role';
  const company =
    readPlainText(findByNamesOrType(['Company', 'Company Name', 'Organization'])) ||
    'Unknown Company';
  const statusRaw =
    readPlainText(findByNamesOrType(['Status', 'Stage'], 'status')) ||
    readPlainText(findByNamesOrType(['Status', 'Stage'], 'select')) ||
    'Applied';
  const scoreRaw = Number(
    readPlainText(findByNamesOrType(['Match Score', 'Score'], 'number')) || '0',
  );
  const dateRaw =
    readPlainText(
      findByNamesOrType(['Application Date', 'Applied Date', 'Date', 'Applied On'], 'date'),
    ) ||
    (page.created_time ? page.created_time.slice(0, 10) : new Date().toISOString().slice(0, 10));
  const jobUrl = readPlainText(findByNamesOrType(['Job URL', 'URL', 'Link'], 'url')) || '';
  const pdfPath = readPlainText(findByNamesOrType(['PDF Path', 'Resume PDF', 'Local PDF'])) || '';
  const baseResumeName =
    readPlainText(findByNamesOrType(['Base Resume', 'Resume Profile', 'Resume'])) || 'Base Resume';

  const validStatuses: ApplicationStatus[] = [
    'Applied',
    'Draft',
    'Interviewing',
    'Offer',
    'Rejected',
    'Skipped',
  ];
  const status = validStatuses.includes(statusRaw as ApplicationStatus)
    ? (statusRaw as ApplicationStatus)
    : 'Applied';

  return {
    id: page.id,
    role,
    company,
    baseResumeName,
    status,
    matchScore: Number.isFinite(scoreRaw) ? Math.round(scoreRaw) : 0,
    applicationDate: dateRaw,
    jobUrl,
    pdfPath,
    gapSkills: [],
    tailoredSummary: '',
    pageBodyMarkdown: bodyMarkdown,
    notionUrl: page.url,
    source: 'notion_live',
  };
}

function markdownToNotionBlocks(markdown: string): Array<Record<string, unknown>> {
  const lines = markdown.split('\n');
  const blocks: Array<Record<string, unknown>> = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const clipped = line.slice(0, 1900);

    if (clipped.startsWith('## ')) {
      blocks.push({
        object: 'block',
        type: 'heading_2',
        heading_2: {
          rich_text: [{ type: 'text', text: { content: clipped.slice(3).trim() } }],
        },
      });
    } else if (clipped.startsWith('- ')) {
      blocks.push({
        object: 'block',
        type: 'bulleted_list_item',
        bulleted_list_item: {
          rich_text: [{ type: 'text', text: { content: clipped.slice(2).trim() } }],
        },
      });
    } else {
      blocks.push({
        object: 'block',
        type: 'paragraph',
        paragraph: {
          rich_text: [{ type: 'text', text: { content: clipped } }],
        },
      });
    }

    if (blocks.length >= 85) break;
  }

  return blocks;
}

function notionBlocksToMarkdown(
  blocks: Array<{ type?: string; [key: string]: unknown }>,
): string {
  const out: string[] = [];
  for (const block of blocks) {
    const bType = block.type;
    if (!bType) continue;
    const payload = block[bType] as { rich_text?: Array<{ plain_text?: string }> } | undefined;
    const text = (payload?.rich_text || []).map((t) => t.plain_text || '').join('').trim();
    if (!text) continue;
    if (bType === 'heading_1' || bType === 'heading_2' || bType === 'heading_3') {
      out.push(`## ${text}`);
    } else if (bType === 'bulleted_list_item' || bType === 'numbered_list_item') {
      out.push(`- ${text}`);
    } else {
      out.push(text);
    }
  }
  return out.join('\n');
}

export async function getNotionStatus(): Promise<NotionStatusInfo> {
  const hasToken = Boolean(process.env.NOTION_TOKEN?.trim());
  const overrideId = loadNotionDatabaseOverride();
  const hasDatabaseId = Boolean(overrideId || process.env.NOTION_DATABASE_ID?.trim());
  const creds = getNotionCredentials();
  const availableDatabases = hasToken ? await discoverNotionDatabases() : [];

  if (!creds) {
    return {
      connected: false,
      mode: 'local_staging',
      hasToken,
      hasDatabaseId,
      availableDatabases,
      notionVersion: NOTION_VERSION,
    };
  }

  try {
    const resolved = await resolveActiveNotionDatabase(creds.token, creds.databaseId);
    const title =
      (resolved.meta.title || []).map((t) => t.plain_text || '').join('') || 'Job Applications';
    return {
      connected: true,
      mode: 'notion_live',
      hasToken: true,
      hasDatabaseId: true,
      activeDatabaseId: resolved.databaseId,
      usingOverride: creds.usingOverride,
      resolvedFromPageId: resolved.resolvedFromPageId,
      availableDatabases,
      databaseTitle: title,
      databaseUrl: resolved.meta.url,
      detectedProperties: Object.keys(resolved.meta.properties || {}),
      notionVersion: NOTION_VERSION,
    };
  } catch (err) {
    if (err instanceof PageWithoutDatabaseError) {
      return {
        connected: false,
        mode: 'local_staging',
        hasToken,
        hasDatabaseId,
        activeDatabaseId: creds.databaseId,
        usingOverride: creds.usingOverride,
        pageNeedsDatabase: {
          pageId: err.pageId,
          pageTitle: err.pageTitle,
        },
        availableDatabases,
        errorMessage: err.message,
        notionVersion: NOTION_VERSION,
      };
    }

    return {
      connected: false,
      mode: 'local_staging',
      hasToken,
      hasDatabaseId,
      activeDatabaseId: creds.databaseId,
      usingOverride: creds.usingOverride,
      availableDatabases,
      errorMessage: err instanceof Error ? err.message : 'Unable to reach Notion database.',
      notionVersion: NOTION_VERSION,
    };
  }
}

export async function listApplications(): Promise<{
  mode: 'notion_live' | 'local_staging';
  applications: ApplicationRecord[];
  errorMessage?: string;
}> {
  const creds = getNotionCredentials();
  if (!creds) {
    return {
      mode: 'local_staging',
      applications: loadStagingApplications(),
    };
  }

  try {
    const resolved = await resolveActiveNotionDatabase(creds.token, creds.databaseId);
    const result = await notionFetch<{
      results: Array<{
        id: string;
        url?: string;
        created_time?: string;
        properties?: Record<string, Record<string, unknown>>;
      }>;
    }>(`/databases/${encodeURIComponent(resolved.databaseId)}/query`, creds.token, {
      method: 'POST',
      body: JSON.stringify({
        page_size: 100,
        sorts: [{ timestamp: 'created_time', direction: 'descending' }],
      }),
    });

    return {
      mode: 'notion_live',
      applications: result.results.map((page) => extractPageRecord(page)),
    };
  } catch (err) {
    return {
      mode: 'local_staging',
      applications: loadStagingApplications(),
      errorMessage:
        err instanceof Error
          ? `Notion query failed (${err.message}). Showing Local Staging store.`
          : 'Notion query failed. Showing Local Staging store.',
    };
  }
}

export async function getApplicationBodyMarkdown(pageId: string): Promise<string> {
  const creds = getNotionCredentials();
  if (!creds) {
    const app = loadStagingApplications().find((a) => a.id === pageId);
    return app?.pageBodyMarkdown || '';
  }

  try {
    const res = await notionFetch<{
      results: Array<{ type?: string; [key: string]: unknown }>;
    }>(`/blocks/${encodeURIComponent(pageId)}/children?page_size=100`, creds.token, {
      method: 'GET',
    });
    return notionBlocksToMarkdown(res.results || []);
  } catch {
    const app = loadStagingApplications().find((a) => a.id === pageId);
    return app?.pageBodyMarkdown || '';
  }
}

export async function notionSearchDuplicate(
  company: string,
  role: string,
): Promise<DeduplicationResult> {
  const { mode, applications } = await listApplications();
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const targetCompany = norm(company);
  const targetRole = norm(role);

  const matches = applications
    .filter((app) => {
      const appComp = norm(app.company);
      const appRole = norm(app.role);
      const companyMatch =
        targetCompany.length > 1 &&
        (appComp === targetCompany ||
          appComp.includes(targetCompany) ||
          targetCompany.includes(appComp));
      const roleMatch =
        targetRole.length > 2 &&
        (appRole === targetRole || appRole.includes(targetRole) || targetRole.includes(appRole));
      return companyMatch && roleMatch;
    })
    .map((app) => ({
      id: app.id,
      role: app.role,
      company: app.company,
      status: app.status,
      applicationDate: app.applicationDate,
      matchScore: app.matchScore,
      notionUrl: app.notionUrl,
    }));

  return {
    isDuplicate: matches.length > 0,
    source: mode,
    matches,
  };
}

export async function notionCreateApplicationPage(input: {
  role: string;
  company: string;
  baseResumeName: string;
  status: ApplicationStatus;
  matchScore: number;
  jobUrl: string;
  pdfPath: string;
  gapSkills: string[];
  tailoredSummary: string;
  pageBodyMarkdown: string;
}): Promise<ApplicationRecord> {
  const today = new Date().toISOString().slice(0, 10);
  const creds = getNotionCredentials();

  if (creds) {
    const resolved = await resolveActiveNotionDatabase(creds.token, creds.databaseId);
    const schema = resolved.meta.properties || {};
    const properties: Record<string, unknown> = {};

    const titleKey = findPropKey(
      schema,
      ['Role', 'Job Role', 'Position', 'Job Title', 'Name'],
      ['title'],
    );
    if (titleKey) {
      properties[titleKey] = {
        title: [{ type: 'text', text: { content: input.role.slice(0, 200) } }],
      };
    }

    const companyKey = findPropKey(
      schema,
      ['Company', 'Company Name', 'Organization'],
      ['rich_text'],
    );
    if (companyKey) {
      properties[companyKey] = {
        rich_text: [{ type: 'text', text: { content: input.company.slice(0, 200) } }],
      };
    }

    const statusKey = findPropKey(schema, ['Status', 'Stage'], ['status', 'select']);
    if (statusKey) {
      const sType = schema[statusKey].type;
      properties[statusKey] =
        sType === 'status'
          ? { status: { name: input.status } }
          : { select: { name: input.status } };
    }

    const scoreKey = findPropKey(schema, ['Match Score', 'Score'], ['number']);
    if (scoreKey) {
      properties[scoreKey] = { number: Math.round(input.matchScore) };
    }

    const dateKey = findPropKey(
      schema,
      ['Application Date', 'Applied Date', 'Date', 'Applied On'],
      ['date'],
    );
    if (dateKey) {
      properties[dateKey] = { date: { start: today } };
    }

    const urlKey = findPropKey(schema, ['Job URL', 'URL', 'Link'], ['url']);
    if (urlKey && /^https?:\/\//i.test(input.jobUrl)) {
      properties[urlKey] = { url: input.jobUrl };
    }

    const pdfKey = findPropKey(schema, ['PDF Path', 'Resume PDF', 'Local PDF'], ['rich_text']);
    if (pdfKey) {
      properties[pdfKey] = {
        rich_text: [{ type: 'text', text: { content: input.pdfPath.slice(0, 300) } }],
      };
    }

    const baseKey = findPropKey(
      schema,
      ['Base Resume', 'Resume Profile', 'Resume'],
      ['rich_text'],
    );
    if (baseKey) {
      properties[baseKey] = {
        rich_text: [{ type: 'text', text: { content: input.baseResumeName.slice(0, 200) } }],
      };
    }

    const created = await notionFetch<{
      id: string;
      url?: string;
      created_time?: string;
      properties?: Record<string, Record<string, unknown>>;
    }>('/pages', creds.token, {
      method: 'POST',
      body: JSON.stringify({
        parent: { database_id: resolved.databaseId },
        properties,
        children: markdownToNotionBlocks(input.pageBodyMarkdown),
      }),
    });

    return {
      ...extractPageRecord(created, input.pageBodyMarkdown),
      role: input.role,
      company: input.company,
      baseResumeName: input.baseResumeName,
      status: input.status,
      matchScore: input.matchScore,
      applicationDate: today,
      jobUrl: input.jobUrl,
      pdfPath: input.pdfPath,
      gapSkills: input.gapSkills,
      tailoredSummary: input.tailoredSummary,
      pageBodyMarkdown: input.pageBodyMarkdown,
      source: 'notion_live',
    };
  }

  // Local Staging fallback when Notion secrets aren't set yet
  const apps = loadStagingApplications();
  const record: ApplicationRecord = {
    id: `stage_${Date.now()}`,
    role: input.role,
    company: input.company,
    baseResumeName: input.baseResumeName,
    status: input.status,
    matchScore: Math.round(input.matchScore),
    applicationDate: today,
    jobUrl: input.jobUrl,
    pdfPath: input.pdfPath,
    gapSkills: input.gapSkills,
    tailoredSummary: input.tailoredSummary,
    pageBodyMarkdown: input.pageBodyMarkdown,
    source: 'local_staging',
  };
  saveStagingApplications([record, ...apps]);
  return record;
}

export async function notionUpdateApplicationStatus(
  pageId: string,
  status: ApplicationStatus,
): Promise<{ id: string; status: ApplicationStatus; source: 'notion_live' | 'local_staging' }> {
  const creds = getNotionCredentials();

  if (creds && !pageId.startsWith('stage_')) {
    const resolved = await resolveActiveNotionDatabase(creds.token, creds.databaseId);
    const statusKey = findPropKey(
      resolved.meta.properties || {},
      ['Status', 'Stage'],
      ['status', 'select'],
    );
    if (!statusKey) {
      throw new Error(
        'Could not find a Status or Stage select/status property in your Notion database.',
      );
    }
    const propType = resolved.meta.properties[statusKey].type;
    await notionFetch(`/pages/${encodeURIComponent(pageId)}`, creds.token, {
      method: 'PATCH',
      body: JSON.stringify({
        properties: {
          [statusKey]:
            propType === 'status' ? { status: { name: status } } : { select: { name: status } },
        },
      }),
    });
    return { id: pageId, status, source: 'notion_live' };
  }

  const apps = loadStagingApplications();
  const updated = apps.map((a) => (a.id === pageId ? { ...a, status } : a));
  saveStagingApplications(updated);
  return { id: pageId, status, source: 'local_staging' };
}

export function getRegisteredMcpTools(): McpToolSchema[] {
  return [
    {
      server: 'Notion MCP',
      transport: 'Official Notion MCP (@notionhq/notion-mcp-server) / Notion API Bridge',
      packageName: '@notionhq/notion-mcp-server',
      toolName: 'notion-search',
      description:
        'Queries the scoped Job Applications database to verify whether a Company + Role entry already exists before tailoring.',
      inputSchema: {
        company: 'string (target company name)',
        role: 'string (target job title)',
      },
    },
    {
      server: 'Notion MCP',
      transport: 'Official Notion MCP (@notionhq/notion-mcp-server) / Notion API Bridge',
      packageName: '@notionhq/notion-mcp-server',
      toolName: 'notion-create-pages',
      description:
        'Creates a new structured row in Job Applications and writes Gap Skills, Tailored Bullets, and Cover Note into the Notion page body.',
      inputSchema: {
        role: 'string',
        company: 'string',
        baseResumeName: 'string',
        matchScore: 'number (0-100)',
        status: 'Applied | Draft | Interviewing | Offer | Rejected | Skipped',
        pdfPath: 'string (local generated PDF path)',
        pageBodyMarkdown: 'string (markdown converted to Notion blocks)',
      },
    },
    {
      server: 'Notion MCP',
      transport: 'Official Notion MCP (@notionhq/notion-mcp-server) / Notion API Bridge',
      packageName: '@notionhq/notion-mcp-server',
      toolName: 'notion-update-page',
      description: 'Updates application lifecycle status on an existing Notion Job Tracker page.',
      inputSchema: {
        pageId: 'string (Notion page UUID)',
        status: 'Applied | Draft | Interviewing | Offer | Rejected | Skipped',
      },
    },
    {
      server: 'Playwright MCP + Search',
      transport: 'Playwright MCP (@playwright/mcp) + Gemini Google Search Grounding',
      packageName: '@playwright/mcp',
      toolName: 'scrape-job-portals',
      description:
        'Step 3 multi-portal discovery tool that searches and scrapes active job openings across LinkedIn, Greenhouse, Lever, Ashby, Naukri, Indeed, and Wellfound.',
      inputSchema: {
        query: 'string (target job role / stack keywords)',
        location: 'string (city, country, or Remote)',
        portals: 'Array<LinkedIn | Greenhouse | Lever | Ashby | Naukri | Indeed | Wellfound>',
      },
    },
    {
      server: 'Playwright MCP',
      transport: 'Microsoft Playwright MCP (@playwright/mcp)',
      packageName: '@playwright/mcp',
      toolName: 'browser_snapshot',
      description:
        'Captures semantic accessibility tree references (e.g., [ref=e12]) of ATS portals instead of brittle CSS selectors.',
      inputSchema: {
        url: 'string (validated job portal URL)',
        formOnly: 'boolean',
      },
    },
    {
      server: 'Playwright MCP',
      transport: 'Microsoft Playwright MCP (@playwright/mcp)',
      packageName: '@playwright/mcp',
      toolName: 'browser_fill_form + browser_file_upload',
      description:
        'Populates mapped candidate fields, uploads the generated PDF resume, and enforces a hard pause before clicking Submit.',
      inputSchema: {
        fields: 'Array<{ ref: string, value: string }>',
        resumePdfPath: 'string',
        pauseBeforeSubmit: 'true (enforced)',
      },
    },
  ];
}
