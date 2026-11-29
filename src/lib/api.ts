import type {
  ApplicationExecutionResult,
  ApplicationRecord,
  ApplicationStatus,
  BaseResumeProfile,
  DeduplicationResult,
  JobInput,
  JobPortalId,
  MatchScoreResult,
  McpToolSchema,
  NotionStatusInfo,
  PlaywrightFormField,
  PlaywrightPlan,
  PortalScrapeResult,
  PythonKitFile,
  ResumeSelectionResult,
  RoleSearchResult,
  SearchedRoleOpening,
  TailoredResumeResult,
  TraceStep,
} from '../types.ts';

async function requestJson<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: {
      'Content-Type': 'application/json',
      ...(options?.headers || {}),
    },
    ...options,
  });

  const text = await res.text();
  let parsed: unknown = {};
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { error: text };
    }
  }

  if (!res.ok) {
    const errMsg =
      typeof parsed === 'object' && parsed !== null && 'error' in parsed
        ? String((parsed as { error: unknown }).error)
        : `Request failed with status ${res.status}`;
    throw new Error(errMsg);
  }
  return parsed as T;
}

export function getSafeExternalUrl(raw?: string): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return u.toString();
    }
  } catch {
    return null;
  }
  return null;
}

export const api = {
  getNotionStatus: () => requestJson<NotionStatusInfo>('/api/notion/status'),

  setNotionDatabase: (databaseIdOrUrl: string | null) =>
    requestJson<NotionStatusInfo>('/api/notion/database', {
      method: 'POST',
      body: JSON.stringify({ databaseIdOrUrl }),
    }),

  bootstrapNotionDatabase: (pageId: string) =>
    requestJson<NotionStatusInfo>('/api/notion/bootstrap-database', {
      method: 'POST',
      body: JSON.stringify({ pageId }),
    }),

  getMcpTools: () => requestJson<{ tools: McpToolSchema[] }>('/api/mcp/tools'),

  getPythonKit: () => requestJson<{ files: PythonKitFile[] }>('/api/python-kit'),

  getResumes: () => requestJson<{ resumes: BaseResumeProfile[] }>('/api/resumes'),

  createResume: (resume: Omit<BaseResumeProfile, 'id' | 'updatedAt'> & { id?: string }) =>
    requestJson<{ resume: BaseResumeProfile; resumes: BaseResumeProfile[] }>('/api/resumes', {
      method: 'POST',
      body: JSON.stringify(resume),
    }),

  updateResume: (id: string, resume: BaseResumeProfile) =>
    requestJson<{ resume: BaseResumeProfile; resumes: BaseResumeProfile[] }>(
      `/api/resumes/${encodeURIComponent(id)}`,
      {
        method: 'PUT',
        body: JSON.stringify(resume),
      },
    ),

  deleteResume: (id: string) =>
    requestJson<{ resumes: BaseResumeProfile[] }>(`/api/resumes/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  importResumePdf: (filename: string, contentBase64: string) =>
    requestJson<{ resume: BaseResumeProfile; resumes: BaseResumeProfile[] }>(
      '/api/resumes/import-pdf',
      {
        method: 'POST',
        body: JSON.stringify({ filename, contentBase64 }),
      },
    ),

  extractJobUrl: (url: string) =>
    requestJson<{ company: string; role: string; location: string; jobDescription: string }>(
      '/api/jobs/extract-url',
      {
        method: 'POST',
        body: JSON.stringify({ url }),
      },
    ),

  searchRoles: (payload: {
    preferredRoles: string[];
    location: string;
    portals: JobPortalId[];
    minMatchThreshold: number;
    forcedResumeId?: string;
  }) =>
    requestJson<{
      stage: 'role_search_ready';
      selection: ResumeSelectionResult;
      selectedResume: BaseResumeProfile;
      searchResult: RoleSearchResult;
      trace: TraceStep[];
    }>('/api/pipeline/search-roles', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  scrapeSearchedOpenings: (payload: {
    preferredRoles: string[];
    location: string;
    portalsSearched: JobPortalId[];
    openings: SearchedRoleOpening[];
    groundingSources: Array<{ title: string; uri: string }>;
  }) =>
    requestJson<{
      stage: 'portal_results_ready';
      scrapeResult: PortalScrapeResult;
      step: TraceStep;
    }>('/api/pipeline/scrape-openings', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  scrapePortals: (payload: {
    query: string;
    location: string;
    portals: JobPortalId[];
    minMatchThreshold: number;
    forcedResumeId?: string;
  }) =>
    requestJson<{
      stage: 'portal_results_ready';
      selection: ResumeSelectionResult;
      selectedResume: BaseResumeProfile;
      scrapeResult: PortalScrapeResult;
      trace: TraceStep[];
    }>('/api/pipeline/scrape-portals', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  evaluatePipeline: (payload: {
    job: JobInput;
    overrideDuplicate?: boolean;
    forcedResumeId?: string;
    sourcePortal?: string;
  }) =>
    requestJson<{
      stage: 'duplicate_blocked' | 'awaiting_match_decision';
      dedup: DeduplicationResult;
      selection?: ResumeSelectionResult;
      selectedResume?: BaseResumeProfile;
      matchScore?: MatchScoreResult;
      trace: TraceStep[];
    }>('/api/pipeline/evaluate', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  tailorPipeline: (payload: {
    job: JobInput;
    selectedResumeId: string;
    matchScore: MatchScoreResult;
  }) =>
    requestJson<{
      tailored: TailoredResumeResult;
      playwrightPlan: PlaywrightPlan;
      steps: TraceStep[];
    }>('/api/pipeline/tailor', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  downloadTailoredPdf: async (payload: {
    baseResumeId: string;
    company: string;
    role: string;
    tailored: TailoredResumeResult;
  }): Promise<{ blob: Blob; filename: string }> => {
    const res = await fetch('/api/pipeline/pdf', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'PDF generation failed.' }));
      throw new Error(err.error || 'PDF generation failed.');
    }
    const blob = await res.blob();
    const filename = payload.tailored.pdfFilename || 'Tailored_Resume.pdf';
    return { blob, filename };
  },

  applyAndLog: (payload: {
    job: JobInput;
    selectedResumeId: string;
    matchScore: number;
    gapSkills: string[];
    tailored: TailoredResumeResult;
    fields: PlaywrightFormField[];
    rememberAnswers?: boolean;
    finalStatus?: 'Applied' | 'Draft';
  }) =>
    requestJson<{
      execution: ApplicationExecutionResult;
      application: ApplicationRecord;
      steps: TraceStep[];
    }>('/api/pipeline/apply-and-log', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  approveAndLog: (payload: {
    role: string;
    company: string;
    baseResumeName: string;
    status: ApplicationStatus;
    matchScore: number;
    jobUrl: string;
    pdfPath: string;
    gapSkills: string[];
    tailoredSummary: string;
    tailoredBullets: string[];
    coverNote: string;
  }) =>
    requestJson<{ application: ApplicationRecord; step: TraceStep }>('/api/pipeline/approve-log', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getApplications: () =>
    requestJson<{
      mode: 'notion_live' | 'local_staging';
      applications: ApplicationRecord[];
      errorMessage?: string;
    }>('/api/applications'),

  getApplicationBody: (id: string) =>
    requestJson<{ pageBodyMarkdown: string }>(
      `/api/applications/${encodeURIComponent(id)}/body`,
    ),

  updateApplicationStatus: (id: string, status: ApplicationStatus) =>
    requestJson<{ id: string; status: ApplicationStatus; source: 'notion_live' | 'local_staging' }>(
      `/api/applications/${encodeURIComponent(id)}/status`,
      {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      },
    ),
};
