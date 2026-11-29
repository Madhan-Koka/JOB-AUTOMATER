export interface ExperienceItem {
  id: string;
  company: string;
  role: string;
  location: string;
  period: string;
  bullets: string[];
}

export interface EducationItem {
  id: string;
  institution: string;
  degree: string;
  period: string;
  details?: string;
}

export interface BaseResumeProfile {
  id: string;
  name: string;
  targetTrack: string;
  preferredRoles?: string[];
  tags: string[];
  updatedAt: string;
  fullName: string;
  headline: string;
  email: string;
  phone: string;
  location: string;
  linkedinUrl: string;
  githubUrl: string;
  portfolioUrl?: string;
  summary: string;
  skills: string[];
  experience: ExperienceItem[];
  education: EducationItem[];
}

export type TraceStepStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'awaiting_decision'
  | 'paused_for_approval'
  | 'duplicate_found'
  | 'skipped'
  | 'error';

export type McpServerSource =
  | 'Notion MCP'
  | 'Gemini 4 Flash'
  | 'Gemini 4 Flash (Deep)'
  | 'Local PDF Tool'
  | 'Playwright MCP'
  | 'Playwright MCP + Search';

export type JobPortalId =
  | 'LinkedIn'
  | 'Greenhouse'
  | 'Lever'
  | 'Ashby'
  | 'Naukri'
  | 'Indeed'
  | 'Wellfound';

export interface SearchedRoleOpening {
  id: string;
  company: string;
  role: string;
  portal: string;
  location: string;
  jobUrl: string;
  matchedPreferredRole: string;
  postedHint?: string;
  previewSnippet: string;
  alreadyInNotion: boolean;
  existingNotionStatus?: string;
}

export interface RoleSearchResult {
  preferredRoles: string[];
  location: string;
  portalsSearched: JobPortalId[];
  openings: SearchedRoleOpening[];
  groundingSources: Array<{ title: string; uri: string }>;
}

export interface ScrapedJobOpening {
  id: string;
  company: string;
  role: string;
  portal: string;
  location: string;
  jobUrl: string;
  summary: string;
  jobDescription: string;
  matchedPreferredRole?: string;
  scrapedFullJd?: boolean;
  postedHint?: string;
  alreadyInNotion: boolean;
  existingNotionStatus?: string;
}

export interface PortalScrapeResult {
  query: string;
  preferredRoles?: string[];
  location: string;
  portalsSearched: JobPortalId[];
  jobs: ScrapedJobOpening[];
  groundingSources: Array<{ title: string; uri: string }>;
}

export interface TraceStep {
  id: string;
  stepNumber: number;
  title: string;
  server: McpServerSource;
  toolName: string;
  status: TraceStepStatus;
  durationMs?: number;
  timestamp?: string;
  summary?: string;
  inputPayload?: Record<string, unknown>;
  outputPayload?: Record<string, unknown>;
}

export interface JobInput {
  company: string;
  role: string;
  jobUrl: string;
  location?: string;
  jobDescription: string;
  minMatchThreshold: number;
}

export interface DeduplicationResult {
  isDuplicate: boolean;
  source: 'notion_live' | 'local_staging';
  matches: Array<{
    id: string;
    role: string;
    company: string;
    status: string;
    applicationDate: string;
    matchScore: number;
    notionUrl?: string;
  }>;
}

export interface RankedResumeCandidate {
  resumeId: string;
  resumeName: string;
  targetTrack: string;
  relevanceScore: number;
  reason: string;
}

export interface ResumeSelectionResult {
  selectedResumeId: string;
  selectedResumeName: string;
  targetTrack: string;
  selectionRationale: string;
  rankedCandidates: RankedResumeCandidate[];
}

export interface GapSkill {
  skill: string;
  priority: 'required' | 'preferred';
  note: string;
}

export interface MatchScoreResult {
  matchScore: number;
  threshold: number;
  meetsThreshold: boolean;
  recommendation: 'proceed' | 'borderline' | 'skip';
  executiveSummary: string;
  matchedStrengths: string[];
  gapSkills: GapSkill[];
}

export interface TailoredBulletDiff {
  original: string;
  tailored: string;
  keywordsAdded: string[];
  rationale: string;
}

export interface TailoredExperienceDiff {
  experienceId: string;
  company: string;
  role: string;
  location: string;
  period: string;
  bullets: TailoredBulletDiff[];
}

export interface ScreeningAnswer {
  id: string;
  question: string;
  answer: string;
}

export interface TailoredResumeResult {
  baseResumeId: string;
  baseResumeName: string;
  originalSummary: string;
  tailoredSummary: string;
  matchedKeywords: string[];
  emphasizedSkills: string[];
  tailoredExperience: TailoredExperienceDiff[];
  coverNote: string;
  screeningAnswers: ScreeningAnswer[];
  pdfFilename: string;
}

export interface PlaywrightFormField {
  id: string;
  ref: string;
  label: string;
  fieldType: 'text' | 'email' | 'url' | 'file' | 'textarea' | 'select';
  value: string;
  editable: boolean;
  required: boolean;
  options?: string[];
  source: 'resume' | 'tailored' | 'saved_profile' | 'missing_from_user';
  placeholder?: string;
  profileKey?: string;
}

export interface PlaywrightActionStep {
  tool: string;
  description: string;
  status: 'ready' | 'paused_for_approval' | 'completed';
  args: Record<string, unknown>;
}

export interface PlaywrightPlan {
  portalType: string;
  targetUrl: string;
  liveFormInspected: boolean;
  accessibilitySnapshotPreview: string[];
  fields: PlaywrightFormField[];
  missingRequiredFields: PlaywrightFormField[];
  readyToAutoApply: boolean;
  actions: PlaywrightActionStep[];
  submitButtonLabel: string;
  pauseReason: string;
}

export interface ApplicationExecutionResult {
  appliedAt: string;
  portalType: string;
  targetUrl: string;
  pdfSavedPath: string;
  filledFieldsCount: number;
  submittedFields: Array<{ label: string; value: string; ref: string }>;
  executionSteps: Array<{ tool: string; status: 'completed'; detail: string }>;
  submissionMode: 'playwright_mcp_dispatched' | 'browser_handoff_required';
  submissionNote: string;
}

export type ApplicationStatus =
  | 'Applied'
  | 'Draft'
  | 'Interviewing'
  | 'Offer'
  | 'Rejected'
  | 'Skipped';

export interface ApplicationRecord {
  id: string;
  role: string;
  company: string;
  baseResumeName: string;
  status: ApplicationStatus;
  matchScore: number;
  applicationDate: string;
  jobUrl: string;
  pdfPath: string;
  gapSkills: string[];
  tailoredSummary: string;
  pageBodyMarkdown: string;
  notionUrl?: string;
  source: 'notion_live' | 'local_staging';
}

export interface NotionStatusInfo {
  connected: boolean;
  mode: 'notion_live' | 'local_staging';
  hasToken: boolean;
  hasDatabaseId: boolean;
  activeDatabaseId?: string;
  usingOverride?: boolean;
  resolvedFromPageId?: string;
  pageNeedsDatabase?: {
    pageId: string;
    pageTitle?: string;
  };
  availableDatabases?: Array<{
    id: string;
    title: string;
    url?: string;
  }>;
  databaseTitle?: string;
  databaseUrl?: string;
  detectedProperties?: string[];
  errorMessage?: string;
  notionVersion: string;
}

export interface McpToolSchema {
  server: string;
  transport: string;
  packageName: string;
  toolName: string;
  description: string;
  inputSchema: Record<string, string>;
}

export interface PythonKitFile {
  filename: string;
  language: string;
  description: string;
  content: string;
}
