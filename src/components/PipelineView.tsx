import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  FileUp,
  Globe,
  Link2,
  Loader2,
  Play,
  Plus,
  RotateCcw,
  Search,
  ShieldCheck,
  X,
} from 'lucide-react';
import type {
  ApplicationExecutionResult,
  ApplicationRecord,
  BaseResumeProfile,
  DeduplicationResult,
  JobInput,
  JobPortalId,
  MatchScoreResult,
  NotionStatusInfo,
  PlaywrightFormField,
  PlaywrightPlan,
  PortalScrapeResult,
  ResumeSelectionResult,
  RoleSearchResult,
  ScrapedJobOpening,
  TailoredResumeResult,
  TraceStep,
} from '../types.ts';
import { api, getSafeExternalUrl } from '../lib/api.ts';

interface PipelineViewProps {
  resumes: BaseResumeProfile[];
  selectedBaseResumeId: string;
  onSelectBaseResumeId: (resumeId: string) => void;
  onResumesUpdated: (resumes: BaseResumeProfile[]) => void;
  notionStatus: NotionStatusInfo | null;
  resetSignal: number;
  onApplicationLogged: (app: ApplicationRecord) => void;
  onNavigateToTracker: () => void;
  onNavigateToResumes: () => void;
  onNotify: (message: string) => void;
}

const ALL_PORTALS: JobPortalId[] = [
  'LinkedIn',
  'Greenhouse',
  'Lever',
  'Ashby',
  'Naukri',
  'Indeed',
  'Wellfound',
];

const QUICK_LOCATION_PRESETS: string[] = [
  'Remote',
  'San Francisco',
  'New York',
  'Bengaluru, India',
  'London',
  'Any',
];

type PipelinePhase =
  | 'launcher'
  | 'searching_roles'
  | 'role_search_results'
  | 'scraping_selected'
  | 'portal_results'
  | 'evaluating'
  | 'duplicate_blocked'
  | 'awaiting_match_decision'
  | 'tailoring'
  | 'paused_for_approval'
  | 'applying'
  | 'logging'
  | 'completed'
  | 'skipped';

const DEFAULT_SKELETON_STEPS: TraceStep[] = [
  {
    id: 'step_dedup',
    stepNumber: 1,
    title: 'Deduplication Check',
    server: 'Notion MCP',
    toolName: 'notion-search',
    status: 'pending',
  },
  {
    id: 'step_resume_select',
    stepNumber: 2,
    title: 'Resume Library Selection',
    server: 'Gemini 4 Flash',
    toolName: 'select-base-resume',
    status: 'pending',
  },
  {
    id: 'step_portal_scrape',
    stepNumber: 3,
    title: 'Preferred Role Search & Portal Scraping',
    server: 'Playwright MCP + Search',
    toolName: 'search-preferred-roles + scrape-openings',
    status: 'pending',
  },
  {
    id: 'step_match_score',
    stepNumber: 4,
    title: 'Job Match Scoring & Gap Analysis',
    server: 'Gemini 4 Flash',
    toolName: 'score-job-match',
    status: 'pending',
  },
  {
    id: 'step_ats_tailor',
    stepNumber: 5,
    title: 'ATS Tailoring & PDF Preparation',
    server: 'Gemini 4 Flash (Deep)',
    toolName: 'tailor-resume-ats + build-pdf',
    status: 'pending',
  },
  {
    id: 'step_playwright_gate',
    stepNumber: 6,
    title: 'Application Form Check & Submission',
    server: 'Playwright MCP',
    toolName: 'browser_snapshot + browser_fill_form',
    status: 'pending',
  },
  {
    id: 'step_notion_log',
    stepNumber: 7,
    title: 'Automated Notion Logging',
    server: 'Notion MCP',
    toolName: 'notion-create-pages',
    status: 'pending',
  },
];

function getStepStatusLabel(status: TraceStep['status']): { text: string; className: string } {
  switch (status) {
    case 'completed':
      return { text: 'Completed', className: 'text-[#15803D]' };
    case 'running':
      return { text: 'Running', className: 'text-[#1E4D3B]' };
    case 'awaiting_decision':
      return { text: 'Decision Gate', className: 'text-[#B45309]' };
    case 'paused_for_approval':
      return { text: 'Paused Before Submit', className: 'text-[#B45309]' };
    case 'duplicate_found':
      return { text: 'Duplicate Found', className: 'text-[#B91C1C]' };
    case 'skipped':
      return { text: 'Skipped', className: 'text-[#78716C]' };
    case 'error':
      return { text: 'Error', className: 'text-[#B91C1C]' };
    default:
      return { text: 'Pending', className: 'text-[#A8A29E]' };
  }
}

export function PipelineView({
  resumes,
  selectedBaseResumeId,
  onSelectBaseResumeId,
  onResumesUpdated,
  notionStatus,
  resetSignal,
  onApplicationLogged,
  onNavigateToTracker,
  onNavigateToResumes,
  onNotify,
}: PipelineViewProps) {
  const [launcherMode, setLauncherMode] = useState<'scrape' | 'single'>('scrape');
  const [uploadingPdf, setUploadingPdf] = useState(false);
  const inlinePdfInputRef = useRef<HTMLInputElement | null>(null);

  // Step 3 Preferred Roles Search -> Scrape State (no hardcoded defaults)
  const [preferredRoles, setPreferredRoles] = useState<string[]>([]);
  const [roleInput, setRoleInput] = useState('');
  const [scrapeLocation, setScrapeLocation] = useState('');
  const [selectedPortals, setSelectedPortals] = useState<JobPortalId[]>([...ALL_PORTALS]);
  const [roleSearchResult, setRoleSearchResult] = useState<RoleSearchResult | null>(null);
  const [selectedToScrapeIds, setSelectedToScrapeIds] = useState<string[]>([]);
  const [preferredRoleFilter, setPreferredRoleFilter] = useState<string>('ALL');
  const [scrapeResult, setScrapeResult] = useState<PortalScrapeResult | null>(null);
  const [portalFilter, setPortalFilter] = useState<string>('ALL');
  const [locationFilter, setLocationFilter] = useState<string>('ALL');
  const [locationSearchText, setLocationSearchText] = useState<string>('');
  const [hideTrackedDuplicates, setHideTrackedDuplicates] = useState(false);
  const [enrichingJobId, setEnrichingJobId] = useState<string | null>(null);
  const [enrichedJobIds, setEnrichedJobIds] = useState<Record<string, boolean>>({});
  const [activeSourcePortal, setActiveSourcePortal] = useState<string | undefined>(undefined);

  // Sync saved preferred roles from the active resume profile when switching or updating resumes
  const activeProfileForSync =
    resumes.find((r) => r.id === selectedBaseResumeId) || resumes[0] || null;
  const activeProfileRolesKey = (activeProfileForSync?.preferredRoles ?? []).join('\u0001');
  useEffect(() => {
    if (!activeProfileForSync) {
      setPreferredRoles([]);
      return;
    }
    setPreferredRoles(activeProfileForSync.preferredRoles ?? []);
  }, [activeProfileForSync?.id, activeProfileRolesKey]);

  // Single Job State (also populated when choosing a scraped opening)
  const [job, setJob] = useState<JobInput>({
    company: '',
    role: '',
    jobUrl: '',
    location: '',
    jobDescription: '',
    minMatchThreshold: 65,
  });

  const [phase, setPhase] = useState<PipelinePhase>('launcher');
  const [extractingUrl, setExtractingUrl] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [traceSteps, setTraceSteps] = useState<TraceStep[]>(DEFAULT_SKELETON_STEPS);
  const [expandedStepId, setExpandedStepId] = useState<string | null>(null);

  const [dedupResult, setDedupResult] = useState<DeduplicationResult | null>(null);
  const [selectionResult, setSelectionResult] = useState<ResumeSelectionResult | null>(null);
  const [selectedResume, setSelectedResume] = useState<BaseResumeProfile | null>(null);
  const [overrideResumeId, setOverrideResumeId] = useState<string>('');
  const [matchScoreResult, setMatchScoreResult] = useState<MatchScoreResult | null>(null);

  const [tailoredResult, setTailoredResult] = useState<TailoredResumeResult | null>(null);
  const [playwrightPlan, setPlaywrightPlan] = useState<PlaywrightPlan | null>(null);
  const [reviewTab, setReviewTab] = useState<'tailoring' | 'playwright'>('playwright');
  const [downloadingPdf, setDownloadingPdf] = useState(false);
  const [autoApplyWhenComplete, setAutoApplyWhenComplete] = useState(true);
  const [rememberAnswers, setRememberAnswers] = useState(true);
  const [executionResult, setExecutionResult] = useState<ApplicationExecutionResult | null>(null);
  const [loggedRecord, setLoggedRecord] = useState<ApplicationRecord | null>(null);

  // Allow TopBar "New Run" button to reset cleanly
  const [lastReset, setLastReset] = useState(resetSignal);
  if (resetSignal !== lastReset) {
    setLastReset(resetSignal);
    setPhase('launcher');
    setErrorMsg(null);
    setTraceSteps(DEFAULT_SKELETON_STEPS);
    setRoleSearchResult(null);
    setSelectedToScrapeIds([]);
    setScrapeResult(null);
    setActiveSourcePortal(undefined);
    setDedupResult(null);
    setSelectionResult(null);
    setSelectedResume(null);
    setMatchScoreResult(null);
    setTailoredResult(null);
    setPlaywrightPlan(null);
    setExecutionResult(null);
    setLoggedRecord(null);
    setExpandedStepId(null);
  }

  const mergeSteps = (incoming: TraceStep[]) => {
    setTraceSteps((prev) =>
      prev.map((base) => {
        const hit = incoming.find((s) => s.id === base.id);
        return hit ? hit : base;
      }),
    );
  };

  const handleInlinePdfUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
      setErrorMsg('Please select a valid .pdf resume file.');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setErrorMsg('PDF exceeds 5MB size limit.');
      return;
    }

    setUploadingPdf(true);
    setErrorMsg(null);
    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const str = String(reader.result || '');
          const idx = str.indexOf(',');
          resolve(idx >= 0 ? str.slice(idx + 1) : str);
        };
        reader.onerror = () => reject(new Error('Failed to read PDF file.'));
        reader.readAsDataURL(file);
      });
      const res = await api.importResumePdf(file.name, base64);
      onResumesUpdated(res.resumes);
      onSelectBaseResumeId(res.resume.id);
      setOverrideResumeId(res.resume.id);
      onNotify(`Uploaded "${res.resume.name}" and selected it for live testing.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to parse PDF resume.');
    } finally {
      setUploadingPdf(false);
    }
  };

  const togglePortal = (portal: JobPortalId) => {
    setSelectedPortals((prev) => {
      if (prev.includes(portal)) {
        if (prev.length === 1) return prev;
        return prev.filter((p) => p !== portal);
      }
      return [...prev, portal];
    });
  };

  const handleExtractUrl = async () => {
    if (!job.jobUrl.trim()) {
      setErrorMsg('Enter a job posting URL first.');
      return;
    }
    setExtractingUrl(true);
    setErrorMsg(null);
    try {
      const extracted = await api.extractJobUrl(job.jobUrl.trim());
      setJob((prev) => ({
        ...prev,
        company: extracted.company || prev.company,
        role: extracted.role || prev.role,
        location: extracted.location || prev.location,
        jobDescription: extracted.jobDescription || prev.jobDescription,
      }));
      onNotify('Extracted job details from URL.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to extract job URL.');
    } finally {
      setExtractingUrl(false);
    }
  };

  const persistPreferredRolesToActiveProfile = async (nextRoles: string[]) => {
    const target = resumes.find((r) => r.id === selectedBaseResumeId) || resumes[0];
    if (!target) return;
    try {
      const updated = await api.updateResume(target.id, {
        ...target,
        preferredRoles: nextRoles,
      });
      onResumesUpdated(updated.resumes);
    } catch {
      // non-fatal; roles still stay in active search state
    }
  };

  const addPreferredRoles = (rawText: string): string[] => {
    const parts = rawText
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length >= 2);
    if (parts.length === 0) return preferredRoles;
    const merged = Array.from(new Set([...preferredRoles, ...parts])).slice(0, 6);
    setPreferredRoles(merged);
    setRoleInput('');
    setErrorMsg(null);
    void persistPreferredRolesToActiveProfile(merged);
    return merged;
  };

  const removePreferredRole = (roleToRemove: string) => {
    const next = preferredRoles.filter((r) => r !== roleToRemove);
    setPreferredRoles(next);
    void persistPreferredRolesToActiveProfile(next);
  };

  const runRoleSearch = async (custom?: {
    roles?: string[];
    location?: string;
    forcedResumeId?: string;
  }) => {
    if (resumes.length === 0) {
      setErrorMsg(
        'Import your PDF resume or create and save a new profile first before searching for jobs.',
      );
      return;
    }

    let rolesToSearch = custom?.roles ? [...custom.roles] : [...preferredRoles];
    if (!custom?.roles && roleInput.trim().length >= 2) {
      rolesToSearch = addPreferredRoles(roleInput);
    }
    rolesToSearch = Array.from(new Set(rolesToSearch.map((r) => r.trim()).filter(Boolean)));

    if (rolesToSearch.length === 0) {
      setErrorMsg(
        'Enter at least one preferred role you want to apply for (e.g. Software Engineer, Data Analyst) before searching.',
      );
      return;
    }
    if (selectedPortals.length === 0) {
      setErrorMsg('Select at least one job portal to search.');
      return;
    }

    const loc = (custom?.location ?? scrapeLocation).trim();

    setErrorMsg(null);
    setPhase('searching_roles');
    setRoleSearchResult(null);
    setSelectedToScrapeIds([]);
    setScrapeResult(null);
    setPreferredRoleFilter('ALL');
    setPortalFilter('ALL');
    setLocationFilter('ALL');
    setLocationSearchText('');
    setEnrichedJobIds({});
    setDedupResult(null);
    setMatchScoreResult(null);
    setTailoredResult(null);
    setPlaywrightPlan(null);
    setExecutionResult(null);
    setLoggedRecord(null);

    setTraceSteps(
      DEFAULT_SKELETON_STEPS.map((s) =>
        s.stepNumber <= 3 ? { ...s, status: 'running' } : { ...s, status: 'pending' },
      ),
    );

    try {
      const effectiveForcedId =
        custom?.forcedResumeId !== undefined
          ? custom.forcedResumeId
          : selectedBaseResumeId || undefined;
      const res = await api.searchRoles({
        preferredRoles: rolesToSearch,
        location: loc,
        portals: selectedPortals,
        minMatchThreshold: job.minMatchThreshold,
        forcedResumeId: effectiveForcedId,
      });

      mergeSteps(res.trace);
      setSelectionResult(res.selection);
      setSelectedResume(res.selectedResume);
      setOverrideResumeId(res.selectedResume.id);
      setRoleSearchResult(res.searchResult);
      // Pre-select new (non-duplicate) openings for scraping, or all if all are tracked
      const nonDuplicates = res.searchResult.openings.filter((o) => !o.alreadyInNotion);
      setSelectedToScrapeIds(
        (nonDuplicates.length > 0 ? nonDuplicates : res.searchResult.openings).map((o) => o.id),
      );
      setPhase('role_search_results');
      setExpandedStepId('step_portal_scrape');
      onNotify(
        `Found ${res.searchResult.openings.length} opening(s) for ${rolesToSearch.join(', ')}. Select openings to scrape full job details.`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Preferred role search failed.');
      setTraceSteps((prev) =>
        prev.map((s) => (s.status === 'running' ? { ...s, status: 'error' } : s)),
      );
      setPhase('launcher');
    }
  };

  const toggleOpeningToScrape = (openingId: string) => {
    setSelectedToScrapeIds((prev) =>
      prev.includes(openingId) ? prev.filter((id) => id !== openingId) : [...prev, openingId],
    );
  };

  const runScrapeSelectedOpenings = async () => {
    if (!roleSearchResult) return;
    const chosenOpenings = roleSearchResult.openings.filter((o) =>
      selectedToScrapeIds.includes(o.id),
    );
    if (chosenOpenings.length === 0) {
      setErrorMsg('Select at least one searched opening to scrape.');
      return;
    }

    setErrorMsg(null);
    setPhase('scraping_selected');
    setTraceSteps((prev) =>
      prev.map((s) => (s.stepNumber === 3 ? { ...s, status: 'running' } : s)),
    );

    try {
      const res = await api.scrapeSearchedOpenings({
        preferredRoles: roleSearchResult.preferredRoles,
        location: roleSearchResult.location,
        portalsSearched: roleSearchResult.portalsSearched,
        openings: chosenOpenings,
        groundingSources: roleSearchResult.groundingSources,
      });

      mergeSteps([res.step]);
      setScrapeResult(res.scrapeResult);
      setPortalFilter('ALL');
      setLocationFilter('ALL');
      setLocationSearchText('');
      setPhase('portal_results');
      setExpandedStepId('step_portal_scrape');
      onNotify(
        `Scraped full job data for ${res.scrapeResult.jobs.length} selected opening(s). Pick an opening to score & apply.`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Scraping selected openings failed.');
      setTraceSteps((prev) =>
        prev.map((s) => (s.stepNumber === 3 ? { ...s, status: 'error' } : s)),
      );
      setPhase('role_search_results');
    }
  };

  const handleEnrichScrapedJob = async (opening: ScrapedJobOpening) => {
    if (!opening.jobUrl) return;
    setEnrichingJobId(opening.id);
    setErrorMsg(null);
    try {
      const extracted = await api.extractJobUrl(opening.jobUrl);
      setScrapeResult((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          jobs: prev.jobs.map((item) =>
            item.id === opening.id
              ? {
                  ...item,
                  company: extracted.company || item.company,
                  role: extracted.role || item.role,
                  location: extracted.location || item.location,
                  jobDescription: extracted.jobDescription || item.jobDescription,
                }
              : item,
          ),
        };
      });
      setEnrichedJobIds((prev) => ({ ...prev, [opening.id]: true }));
      onNotify(`Loaded full live JD for ${opening.company} — ${opening.role}.`);
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Portal blocked direct HTML fetch; you can still score using the scraped summary.',
      );
    } finally {
      setEnrichingJobId(null);
    }
  };

  const runEvaluation = async (options?: {
    overrideDuplicate?: boolean;
    forcedResumeId?: string;
    jobOverride?: JobInput;
    sourcePortal?: string;
  }) => {
    const targetJob = options?.jobOverride ?? job;
    const portalTag = options?.sourcePortal ?? activeSourcePortal;

    if (
      !targetJob.company.trim() ||
      !targetJob.role.trim() ||
      targetJob.jobDescription.trim().length < 30
    ) {
      setErrorMsg('Provide Company, Role, and a Job Description (at least 30 characters).');
      return;
    }

    if (options?.jobOverride) {
      setJob(options.jobOverride);
    }
    if (options?.sourcePortal !== undefined) {
      setActiveSourcePortal(options.sourcePortal);
    }

    setErrorMsg(null);
    setPhase('evaluating');
    setTailoredResult(null);
    setPlaywrightPlan(null);
    setExecutionResult(null);
    setLoggedRecord(null);

    setTraceSteps((prev) =>
      prev.map((s) => {
        if (s.stepNumber <= 4) return { ...s, status: 'running' };
        return { ...s, status: 'pending' };
      }),
    );

    try {
      const effectiveForcedId =
        options?.forcedResumeId !== undefined
          ? options.forcedResumeId
          : selectedBaseResumeId || undefined;
      const res = await api.evaluatePipeline({
        job: targetJob,
        overrideDuplicate: options?.overrideDuplicate,
        forcedResumeId: effectiveForcedId,
        sourcePortal: portalTag,
      });

      mergeSteps(res.trace);
      setDedupResult(res.dedup);

      if (res.stage === 'duplicate_blocked') {
        setTraceSteps((prev) =>
          prev.map((s) => (s.stepNumber > 1 ? { ...s, status: 'pending' } : s)),
        );
        setPhase('duplicate_blocked');
        setExpandedStepId('step_dedup');
        return;
      }

      setSelectionResult(res.selection || null);
      setSelectedResume(res.selectedResume || null);
      setOverrideResumeId(res.selectedResume?.id || '');
      setMatchScoreResult(res.matchScore || null);
      setPhase('awaiting_match_decision');
      setExpandedStepId('step_match_score');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Pipeline evaluation failed.');
      setTraceSteps((prev) =>
        prev.map((s) => (s.status === 'running' ? { ...s, status: 'error' } : s)),
      );
      setPhase(scrapeResult ? 'portal_results' : 'launcher');
    }
  };

  const handleSelectScrapedOpening = (opening: ScrapedJobOpening) => {
    const nextJob: JobInput = {
      company: opening.company,
      role: opening.role,
      jobUrl: opening.jobUrl,
      location: opening.location,
      jobDescription: opening.jobDescription,
      minMatchThreshold: job.minMatchThreshold,
    };
    runEvaluation({
      jobOverride: nextJob,
      forcedResumeId: overrideResumeId || selectedResume?.id,
      sourcePortal: opening.portal,
    });
  };

  const handleReturnToPortalResults = () => {
    setErrorMsg(null);
    setPhase('portal_results');
    setExpandedStepId('step_portal_scrape');
    setTraceSteps((prev) =>
      prev.map((s) => {
        if (s.stepNumber === 3) return { ...s, status: 'awaiting_decision' };
        if (s.stepNumber >= 4) return { ...s, status: 'pending' };
        return s;
      }),
    );
  };

  const executeApplyAndLog = async (options?: {
    tailoredOverride?: TailoredResumeResult;
    planOverride?: PlaywrightPlan;
    finalStatus?: 'Applied' | 'Draft';
  }) => {
    const activeTailored = options?.tailoredOverride ?? tailoredResult;
    const activePlan = options?.planOverride ?? playwrightPlan;
    const finalStatus = options?.finalStatus ?? 'Applied';
    if (!selectedResume || !matchScoreResult || !activeTailored || !activePlan) return;

    if (finalStatus === 'Applied') {
      const missing = activePlan.fields.filter((f) => f.required && !f.value.trim());
      if (missing.length > 0) {
        setErrorMsg(
          `Please provide all required application details first: ${missing.map((m) => m.label).join(', ')}`,
        );
        setReviewTab('playwright');
        setPhase('paused_for_approval');
        return;
      }
    }

    setErrorMsg(null);
    setPhase('applying');
    setTraceSteps((prev) =>
      prev.map((s) => {
        if (s.id === 'step_playwright_gate' || s.id === 'step_notion_log') {
          return { ...s, status: 'running' };
        }
        return s;
      }),
    );

    try {
      const res = await api.applyAndLog({
        job,
        selectedResumeId: selectedResume.id,
        matchScore: matchScoreResult.matchScore,
        gapSkills: matchScoreResult.gapSkills.map(
          (g) => `${g.skill} (${g.priority}) — ${g.note}`,
        ),
        tailored: activeTailored,
        fields: activePlan.fields,
        rememberAnswers,
        finalStatus,
      });

      mergeSteps(res.steps);
      setExecutionResult(res.execution);
      setLoggedRecord(res.application);
      onApplicationLogged(res.application);

      // Refresh resume library silently if empty contact fields were backfilled
      api
        .getResumes()
        .then((r) => onResumesUpdated(r.resumes))
        .catch(() => {});

      setScrapeResult((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          jobs: prev.jobs.map((opening) =>
            opening.company.toLowerCase() === job.company.toLowerCase() &&
            opening.role.toLowerCase() === job.role.toLowerCase()
              ? { ...opening, alreadyInNotion: true, existingNotionStatus: finalStatus }
              : opening,
          ),
        };
      });

      setPhase('completed');
      setExpandedStepId('step_notion_log');
      onNotify(
        res.application.source === 'notion_live'
          ? `Applied to "${job.role}" at ${job.company} & stored in Notion.`
          : `Applied to "${job.role}" at ${job.company} & stored in tracker.`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Application submission failed.');
      setTraceSteps((prev) =>
        prev.map((s) => (s.status === 'running' ? { ...s, status: 'error' } : s)),
      );
      setReviewTab('playwright');
      setPhase('paused_for_approval');
    }
  };

  const handleProceedToTailor = async () => {
    if (!selectedResume || !matchScoreResult) return;
    setErrorMsg(null);
    setPhase('tailoring');

    setTraceSteps((prev) =>
      prev.map((s) => {
        if (s.id === 'step_match_score') return { ...s, status: 'completed' };
        if (s.id === 'step_ats_tailor' || s.id === 'step_playwright_gate') {
          return { ...s, status: 'running' };
        }
        return s;
      }),
    );

    try {
      const res = await api.tailorPipeline({
        job,
        selectedResumeId: selectedResume.id,
        matchScore: matchScoreResult,
      });

      mergeSteps(res.steps);
      setTailoredResult(res.tailored);
      setPlaywrightPlan(res.playwrightPlan);

      if (res.playwrightPlan.readyToAutoApply && autoApplyWhenComplete) {
        onNotify(
          'ATS resume tailored & all required fields ready — applying now and storing in Notion.',
        );
        await executeApplyAndLog({
          tailoredOverride: res.tailored,
          planOverride: res.playwrightPlan,
          finalStatus: 'Applied',
        });
        return;
      }

      setReviewTab('playwright');
      setPhase('paused_for_approval');
      setExpandedStepId('step_playwright_gate');

      if (res.playwrightPlan.missingRequiredFields.length > 0) {
        onNotify(
          `ATS resume tailored. ${res.playwrightPlan.missingRequiredFields.length} extra required detail(s) needed before applying & storing in Notion.`,
        );
      } else {
        onNotify('ATS resume tailored. Review your mapped fields and click Apply & Store in Notion.');
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'ATS tailoring failed.');
      setTraceSteps((prev) =>
        prev.map((s) => (s.status === 'running' ? { ...s, status: 'error' } : s)),
      );
      setPhase('awaiting_match_decision');
    }
  };

  const handleSkipRole = async (logAsSkipped: boolean) => {
    setTraceSteps((prev) =>
      prev.map((s) => {
        if (s.id === 'step_match_score') return { ...s, status: 'completed' };
        if (s.stepNumber >= 5) return { ...s, status: 'skipped' };
        return s;
      }),
    );

    if (logAsSkipped && selectedResume && matchScoreResult) {
      try {
        const res = await api.approveAndLog({
          role: job.role,
          company: job.company,
          baseResumeName: selectedResume.name,
          status: 'Skipped',
          matchScore: matchScoreResult.matchScore,
          jobUrl: job.jobUrl,
          pdfPath: '',
          gapSkills: matchScoreResult.gapSkills.map((g) => `${g.skill} (${g.priority})`),
          tailoredSummary: matchScoreResult.executiveSummary,
          tailoredBullets: [],
          coverNote: 'Skipped at Job Match Scoring gate.',
        });
        onApplicationLogged(res.application);
        onNotify(`Archived "${job.role}" as Skipped.`);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Could not archive skipped role.');
      }
    } else {
      onNotify('Skipped role without tailoring.');
    }

    setPhase('skipped');
  };

  const handleDownloadPdf = async () => {
    if (!selectedResume || !tailoredResult) return;
    setDownloadingPdf(true);
    setErrorMsg(null);
    try {
      const { blob, filename } = await api.downloadTailoredPdf({
        baseResumeId: selectedResume.id,
        company: job.company,
        role: job.role,
        tailored: tailoredResult,
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
      onNotify(`Downloaded ${filename}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'PDF download failed.');
    } finally {
      setDownloadingPdf(false);
    }
  };

  const handleApproveAndLog = async (finalStatus: 'Applied' | 'Draft') => {
    if (!selectedResume || !matchScoreResult || !tailoredResult) return;
    setErrorMsg(null);
    setPhase('logging');

    setTraceSteps((prev) =>
      prev.map((s) => {
        if (s.id === 'step_playwright_gate') return { ...s, status: 'completed' };
        if (s.id === 'step_notion_log') return { ...s, status: 'running' };
        return s;
      }),
    );

    try {
      const allTailoredBullets = tailoredResult.tailoredExperience.flatMap((exp) =>
        exp.bullets.map((b) => `[${exp.company}] ${b.tailored}`),
      );

      const res = await api.approveAndLog({
        role: job.role,
        company: job.company,
        baseResumeName: selectedResume.name,
        status: finalStatus,
        matchScore: matchScoreResult.matchScore,
        jobUrl: job.jobUrl,
        pdfPath: tailoredResult.pdfFilename,
        gapSkills: matchScoreResult.gapSkills.map(
          (g) => `${g.skill} (${g.priority}) — ${g.note}`,
        ),
        tailoredSummary: tailoredResult.tailoredSummary,
        tailoredBullets: allTailoredBullets,
        coverNote: tailoredResult.coverNote,
      });

      mergeSteps([res.step]);
      setLoggedRecord(res.application);
      onApplicationLogged(res.application);

      // Mark that opening as tracked in Notion if it came from Step 3 results
      setScrapeResult((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          jobs: prev.jobs.map((opening) =>
            opening.company.toLowerCase() === job.company.toLowerCase() &&
            opening.role.toLowerCase() === job.role.toLowerCase()
              ? { ...opening, alreadyInNotion: true, existingNotionStatus: finalStatus }
              : opening,
          ),
        };
      });

      setPhase('completed');
      setExpandedStepId('step_notion_log');
      onNotify(
        res.application.source === 'notion_live'
          ? `Logged "${job.role}" to Notion Job Applications.`
          : `Saved "${job.role}" to Local Staging tracker.`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to log application.');
      setTraceSteps((prev) =>
        prev.map((s) => (s.id === 'step_notion_log' ? { ...s, status: 'error' } : s)),
      );
      setPhase('paused_for_approval');
    }
  };

  const resetToLauncher = () => {
    setPhase('launcher');
    setErrorMsg(null);
    setTraceSteps(DEFAULT_SKELETON_STEPS);
    setRoleSearchResult(null);
    setSelectedToScrapeIds([]);
    setScrapeResult(null);
    setActiveSourcePortal(undefined);
    setDedupResult(null);
    setSelectionResult(null);
    setSelectedResume(null);
    setMatchScoreResult(null);
    setTailoredResult(null);
    setPlaywrightPlan(null);
    setExecutionResult(null);
    setLoggedRecord(null);
    setExpandedStepId(null);
  };

  const updateBulletText = (expIdx: number, bulletIdx: number, nextValue: string) => {
    if (!tailoredResult) return;
    const nextExp = tailoredResult.tailoredExperience.map((exp, i) => {
      if (i !== expIdx) return exp;
      return {
        ...exp,
        bullets: exp.bullets.map((b, bi) => (bi === bulletIdx ? { ...b, tailored: nextValue } : b)),
      };
    });
    setTailoredResult({ ...tailoredResult, tailoredExperience: nextExp });
  };

  const updatePlaywrightField = (fieldId: string, value: string) => {
    if (!playwrightPlan) return;
    setPlaywrightPlan({
      ...playwrightPlan,
      fields: playwrightPlan.fields.map((f) => (f.id === fieldId ? { ...f, value } : f)),
    });
  };

  if (phase === 'launcher') {
    const hasResumeProfiles = resumes.length > 0;
    const canSearchPreferredRoles =
      hasResumeProfiles && (preferredRoles.length > 0 || roleInput.trim().length >= 2);

    return (
      <div className="max-w-4xl mx-auto px-5 lg:px-8 py-8 space-y-8">
        <div className="space-y-1.5">
          <h1 className="text-2xl font-bold tracking-tight text-[#1C1917]">
            Multi-MCP Job Application Pipeline
          </h1>
          <p className="text-sm text-[#57534E] leading-relaxed max-w-2xl">
            Import your resume PDF or create a profile, specify the preferred roles you want to
            apply for, search portals for those roles first, then scrape full details, score ATS
            fit, tailor your PDF, apply, and store everything in Notion.
          </p>
        </div>

        {errorMsg && (
          <div className="p-4 rounded-xl border border-[#E6E2DA] bg-[#FFFFFF] text-sm text-[#B91C1C]">
            {errorMsg}
          </div>
        )}

        <input
          ref={inlinePdfInputRef}
          type="file"
          accept=".pdf,application/pdf"
          onChange={handleInlinePdfUpload}
          className="hidden"
        />

        {!hasResumeProfiles ? (
          <div className="bg-[#FFFFFF] border border-[#E6E2DA] rounded-xl p-8 sm:p-10 space-y-6">
            <div className="space-y-2 max-w-xl">
              <div className="text-xs font-semibold text-[#1E4D3B]">
                Step 1 Required · Add Your Resume Profile
              </div>
              <h2 className="text-xl font-bold text-[#1C1917]">
                Import a Resume PDF or Create a Profile to Begin
              </h2>
              <p className="text-sm text-[#57534E] leading-relaxed">
                All hardcoded sample resumes have been removed. Upload your own resume PDF or create
                and save a profile in the Resume Library first—once saved, you will choose your
                preferred roles to search and scrape live openings.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3 pt-1">
              <button
                type="button"
                disabled={uploadingPdf}
                onClick={() => inlinePdfInputRef.current?.click()}
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-[#1E4D3B] hover:bg-[#163A2C] text-white text-sm font-medium whitespace-nowrap disabled:opacity-50"
              >
                {uploadingPdf ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <FileUp className="h-4 w-4" />
                )}
                <span>{uploadingPdf ? 'Parsing PDF Resume...' : 'Import PDF Resume'}</span>
              </button>
              <button
                type="button"
                onClick={onNavigateToResumes}
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg border border-[#E6E2DA] bg-[#FAF9F7] hover:bg-[#F3F1EC] text-sm font-medium text-[#1C1917] whitespace-nowrap"
              >
                <Plus className="h-4 w-4 text-[#1E4D3B]" />
                <span>Create New Profile Manually</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="bg-[#FFFFFF] border border-[#E6E2DA] rounded-xl overflow-hidden">
            {/* Mode Switcher Header */}
            <div className="px-6 py-4 bg-[#FAF9F7] border-b border-[#E6E2DA] flex flex-wrap items-center justify-between gap-3">
              <div className="inline-flex items-center gap-1 p-1 bg-[#F3F1EC] rounded-lg">
                <button
                  type="button"
                  onClick={() => {
                    setLauncherMode('scrape');
                    setErrorMsg(null);
                  }}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap ${
                    launcherMode === 'scrape'
                      ? 'bg-[#FFFFFF] text-[#1C1917] border border-[#E6E2DA]'
                      : 'text-[#57534E] hover:text-[#1C1917] border border-transparent'
                  }`}
                >
                  <Search className="h-3.5 w-3.5 text-[#1E4D3B]" />
                  <span>Search Preferred Roles &amp; Scrape</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setLauncherMode('single');
                    setErrorMsg(null);
                  }}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap ${
                    launcherMode === 'single'
                      ? 'bg-[#FFFFFF] text-[#1C1917] border border-[#E6E2DA]'
                      : 'text-[#57534E] hover:text-[#1C1917] border border-transparent'
                  }`}
                >
                  <Link2 className="h-3.5 w-3.5 text-[#57534E]" />
                  <span>Single Job URL / JD</span>
                </button>
              </div>

              <button
                type="button"
                onClick={onNavigateToResumes}
                className="text-xs font-medium text-[#1E4D3B] hover:underline whitespace-nowrap"
              >
                Manage Resume Library ({resumes.length})
              </button>
            </div>

            {/* Active Base Resume Selector + Direct PDF Upload Bar */}
            <div className="px-6 py-4 bg-[#FAF9F7] border-b border-[#E6E2DA] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex-1 min-w-0 space-y-1">
                <label
                  htmlFor="launcher-resume-select"
                  className="block text-xs font-medium text-[#57534E]"
                >
                  Your Active Resume Profile
                </label>
                <select
                  id="launcher-resume-select"
                  value={selectedBaseResumeId || (resumes.length === 1 ? resumes[0].id : '')}
                  onChange={(e) => onSelectBaseResumeId(e.target.value)}
                  className="w-full text-sm bg-[#FFFFFF] border border-[#E6E2DA] rounded-lg px-3 py-2 text-[#1C1917] focus:outline-none focus:border-[#1E4D3B]"
                >
                  {resumes.length > 1 && (
                    <option value="">
                      Auto-select best resume from your library ({resumes.length} profiles)
                    </option>
                  )}
                  {resumes.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name} — {r.fullName}
                      {r.targetTrack ? ` (${r.targetTrack})` : ''}
                    </option>
                  ))}
                </select>
              </div>

              <div className="sm:pt-5 shrink-0">
                <button
                  type="button"
                  disabled={uploadingPdf}
                  onClick={() => inlinePdfInputRef.current?.click()}
                  className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg border border-[#E6E2DA] bg-[#FFFFFF] hover:bg-[#F3F1EC] text-xs font-medium text-[#1C1917] whitespace-nowrap disabled:opacity-50"
                >
                  {uploadingPdf ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[#1E4D3B]" />
                  ) : (
                    <FileUp className="h-3.5 w-3.5 text-[#1E4D3B]" />
                  )}
                  <span>{uploadingPdf ? 'Parsing PDF...' : 'Upload Another PDF'}</span>
                </button>
              </div>
            </div>

            {launcherMode === 'scrape' ? (
              <div className="p-6 space-y-6">
                {/* Preferred Roles Prompt (Required before Searching) */}
                <div className="space-y-2.5">
                  <div className="space-y-0.5">
                    <label
                      htmlFor="preferred-roles-input"
                      className="block text-xs font-semibold text-[#1C1917]"
                    >
                      Which preferred roles should Cadence search and apply for? *
                    </label>
                    <p className="text-xs text-[#57534E]">
                      Add one or more preferred job titles. Cadence will search across your selected
                      portals for these roles first, then let you scrape the matching openings.
                    </p>
                  </div>

                  <div className="flex flex-col sm:flex-row gap-2">
                    <div className="relative flex-1">
                      <Search className="h-4 w-4 text-[#78716C] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        id="preferred-roles-input"
                        type="text"
                        value={roleInput}
                        onChange={(e) => setRoleInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            addPreferredRoles(roleInput);
                          }
                        }}
                        placeholder="Type a preferred role (e.g. Frontend Engineer, Data Analyst) and press Enter"
                        className="w-full pl-9 pr-3 py-2 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] focus:outline-none focus:border-[#1E4D3B]"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => addPreferredRoles(roleInput)}
                      disabled={roleInput.trim().length < 2}
                      className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg border border-[#E6E2DA] bg-[#FFFFFF] hover:bg-[#F3F1EC] text-xs font-medium text-[#1C1917] whitespace-nowrap disabled:opacity-50"
                    >
                      <Plus className="h-3.5 w-3.5 text-[#1E4D3B]" />
                      <span>Add Role</span>
                    </button>
                  </div>

                  {preferredRoles.length > 0 ? (
                    <div className="flex flex-wrap gap-2 pt-1">
                      {preferredRoles.map((roleTitle) => (
                        <span
                          key={roleTitle}
                          className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md border border-[#1E4D3B] bg-[#F3F1EC] text-xs font-medium text-[#1E4D3B]"
                        >
                          <span>{roleTitle}</span>
                          <button
                            type="button"
                            onClick={() => removePreferredRole(roleTitle)}
                            aria-label={`Remove ${roleTitle}`}
                            className="text-[#1E4D3B] hover:text-[#B91C1C]"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </span>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-[#78716C]">
                      No preferred roles added yet. Add at least one role above to unlock portal
                      search.
                    </p>
                  )}
                </div>

                {/* Location Preference */}
                <div className="pt-4 border-t border-[#E6E2DA] space-y-2.5">
                  <label className="block space-y-1.5">
                    <span className="text-xs font-medium text-[#57534E]">
                      Preferred Location / Remote (optional)
                    </span>
                    <input
                      type="text"
                      value={scrapeLocation}
                      onChange={(e) => setScrapeLocation(e.target.value)}
                      placeholder="e.g. Remote, Bengaluru, San Francisco, London (leave blank for any)"
                      className="w-full px-3 py-2 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] focus:outline-none focus:border-[#1E4D3B]"
                    />
                  </label>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] font-medium text-[#78716C] mr-1">
                      Quick locations:
                    </span>
                    {QUICK_LOCATION_PRESETS.map((locPreset) => {
                      const isSelected =
                        scrapeLocation.trim().toLowerCase() === locPreset.toLowerCase();
                      return (
                        <button
                          key={locPreset}
                          type="button"
                          onClick={() => setScrapeLocation(locPreset === 'Any' ? '' : locPreset)}
                          className={`px-2.5 py-1 text-[11px] font-medium rounded-md border whitespace-nowrap transition-colors ${
                            isSelected || (locPreset === 'Any' && !scrapeLocation.trim())
                              ? 'border-[#1E4D3B] bg-[#F3F1EC] text-[#1E4D3B]'
                              : 'border-[#E6E2DA] bg-[#FFFFFF] text-[#57534E] hover:bg-[#FAF9F7] hover:text-[#1C1917]'
                          }`}
                        >
                          {locPreset}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Portals Selector */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-[#57534E]">
                      Job Portals to Search ({selectedPortals.length} of {ALL_PORTALS.length})
                    </span>
                    <button
                      type="button"
                      onClick={() => setSelectedPortals([...ALL_PORTALS])}
                      className="text-xs font-medium text-[#1E4D3B] hover:underline whitespace-nowrap"
                    >
                      Select all portals
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {ALL_PORTALS.map((portal) => {
                      const active = selectedPortals.includes(portal);
                      return (
                        <button
                          key={portal}
                          type="button"
                          onClick={() => togglePortal(portal)}
                          className={`px-3 py-1.5 text-xs font-medium rounded-lg border whitespace-nowrap transition-colors ${
                            active
                              ? 'border-[#1E4D3B] bg-[#1E4D3B] text-white'
                              : 'border-[#E6E2DA] bg-[#FAF9F7] text-[#57534E] hover:bg-[#F3F1EC] hover:text-[#1C1917]'
                          }`}
                        >
                          {portal}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="pt-4 border-t border-[#E6E2DA] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div className="flex items-center gap-3">
                    <label
                      htmlFor="scrape-threshold-range"
                      className="text-xs font-medium text-[#57534E] whitespace-nowrap"
                    >
                      Min Match Score Threshold
                    </label>
                    <input
                      id="scrape-threshold-range"
                      type="range"
                      min={30}
                      max={95}
                      step={5}
                      value={job.minMatchThreshold}
                      onChange={(e) =>
                        setJob({ ...job, minMatchThreshold: Number(e.target.value) })
                      }
                      className="w-28 accent-[#1E4D3B]"
                    />
                    <span className="font-mono text-xs tabular-nums font-medium text-[#1C1917] w-9">
                      {job.minMatchThreshold}%
                    </span>
                  </div>

                  <button
                    type="button"
                    disabled={!canSearchPreferredRoles}
                    onClick={() => runRoleSearch()}
                    className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-lg bg-[#1E4D3B] hover:bg-[#163A2C] text-white text-sm font-medium whitespace-nowrap disabled:opacity-50"
                  >
                    <Search className="h-4 w-4" />
                    <span>Search Preferred Roles (Step 3A)</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="p-6 space-y-5">
                <div className="space-y-1.5">
                  <label htmlFor="job-url-input" className="text-xs font-medium text-[#57534E]">
                    Job Posting URL (optional auto-extract)
                  </label>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <div className="relative flex-1">
                      <Link2 className="h-4 w-4 text-[#78716C] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        id="job-url-input"
                        type="url"
                        value={job.jobUrl}
                        onChange={(e) => setJob({ ...job, jobUrl: e.target.value })}
                        placeholder="Paste a live job posting URL"
                        className="w-full pl-9 pr-3 py-2 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] focus:outline-none focus:border-[#1E4D3B]"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={handleExtractUrl}
                      disabled={extractingUrl || !job.jobUrl.trim()}
                      className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg border border-[#E6E2DA] bg-[#FFFFFF] hover:bg-[#F3F1EC] text-sm font-medium text-[#1C1917] whitespace-nowrap disabled:opacity-50"
                    >
                      {extractingUrl && <Loader2 className="h-4 w-4 animate-spin text-[#1E4D3B]" />}
                      <span>{extractingUrl ? 'Extracting...' : 'Fetch URL'}</span>
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <label className="block space-y-1.5">
                    <span className="text-xs font-medium text-[#57534E]">Company Name</span>
                    <input
                      type="text"
                      value={job.company}
                      onChange={(e) => setJob({ ...job, company: e.target.value })}
                      placeholder="Enter company name"
                      className="w-full px-3 py-2 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] focus:outline-none focus:border-[#1E4D3B]"
                    />
                  </label>

                  <label className="block space-y-1.5">
                    <span className="text-xs font-medium text-[#57534E]">Role Title</span>
                    <input
                      type="text"
                      value={job.role}
                      onChange={(e) => setJob({ ...job, role: e.target.value })}
                      placeholder="Enter target role title"
                      className="w-full px-3 py-2 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] focus:outline-none focus:border-[#1E4D3B]"
                    />
                  </label>
                </div>

                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-[#57534E]">Job Description</span>
                  <textarea
                    rows={8}
                    value={job.jobDescription}
                    onChange={(e) => setJob({ ...job, jobDescription: e.target.value })}
                    placeholder="Paste the full job description (responsibilities, required skills, qualifications)..."
                    className="w-full px-3 py-2.5 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] leading-relaxed focus:outline-none focus:border-[#1E4D3B]"
                  />
                </label>

                <div className="pt-4 border-t border-[#E6E2DA] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div className="flex items-center gap-3">
                    <label
                      htmlFor="threshold-range"
                      className="text-xs font-medium text-[#57534E] whitespace-nowrap"
                    >
                      Min Match Score Threshold
                    </label>
                    <input
                      id="threshold-range"
                      type="range"
                      min={30}
                      max={95}
                      step={5}
                      value={job.minMatchThreshold}
                      onChange={(e) =>
                        setJob({ ...job, minMatchThreshold: Number(e.target.value) })
                      }
                      className="w-28 accent-[#1E4D3B]"
                    />
                    <span className="font-mono text-xs tabular-nums font-medium text-[#1C1917] w-9">
                      {job.minMatchThreshold}%
                    </span>
                  </div>

                  <button
                    type="button"
                    onClick={() => runEvaluation({ sourcePortal: undefined })}
                    className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-lg bg-[#1E4D3B] hover:bg-[#163A2C] text-white text-sm font-medium whitespace-nowrap"
                  >
                    <Play className="h-4 w-4" />
                    <span>Run Evaluation Pipeline</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-3 gap-5 pt-2">
          <div className="space-y-1">
            <div className="text-xs font-semibold text-[#1C1917]">
              01–02. Resume Profile &amp; Notion Dedup
            </div>
            <p className="text-xs text-[#57534E] leading-relaxed">
              Starts strictly from your imported PDF or saved profile and checks{' '}
              <span className="font-mono">notion-search</span> for existing applications.
            </p>
          </div>
          <div className="space-y-1">
            <div className="text-xs font-semibold text-[#1C1917]">
              03–04. Search Roles, Scrape &amp; Score
            </div>
            <p className="text-xs text-[#57534E] leading-relaxed">
              Searches portals for your preferred roles first, scrapes only the openings you select,
              and scores ATS match (0–100%) with Gap Skills.
            </p>
          </div>
          <div className="space-y-1">
            <div className="text-xs font-semibold text-[#1C1917]">
              05–07. ATS PDF, Apply &amp; Notion Sync
            </div>
            <p className="text-xs text-[#57534E] leading-relaxed">
              Tailors your PDF, asks only for any missing portal fields, submits your application,
              and logs everything to Notion.
            </p>
          </div>
        </div>
      </div>
    );
  }

  const discoveredPortals = scrapeResult
    ? Array.from(new Set(scrapeResult.jobs.map((j) => j.portal)))
    : [];

  const discoveredLocations = scrapeResult
    ? Array.from(new Set(scrapeResult.jobs.map((j) => j.location).filter(Boolean)))
    : [];

  const remoteJobsCount = scrapeResult
    ? scrapeResult.jobs.filter((j) => /remote|worldwide|anywhere|distributed/i.test(j.location))
        .length
    : 0;

  const filteredScrapedJobs = scrapeResult
    ? scrapeResult.jobs.filter((opening) => {
        if (portalFilter !== 'ALL' && opening.portal !== portalFilter) return false;
        if (locationFilter === 'REMOTE_ONLY') {
          if (!/remote|worldwide|anywhere|distributed/i.test(opening.location)) return false;
        } else if (locationFilter !== 'ALL' && opening.location !== locationFilter) {
          return false;
        }
        if (locationSearchText.trim()) {
          const needle = locationSearchText.trim().toLowerCase();
          if (!opening.location.toLowerCase().includes(needle)) return false;
        }
        if (hideTrackedDuplicates && opening.alreadyInNotion) return false;
        return true;
      })
    : [];

  const hasActiveStep3Filters =
    portalFilter !== 'ALL' ||
    locationFilter !== 'ALL' ||
    locationSearchText.trim().length > 0 ||
    hideTrackedDuplicates;

  const workspaceTitle =
    phase === 'searching_roles' || phase === 'role_search_results'
      ? `Preferred Role Search — ${(roleSearchResult?.preferredRoles || preferredRoles).join(', ')}`
      : phase === 'scraping_selected' || phase === 'portal_results'
        ? `Scraped Openings — ${scrapeResult?.query || preferredRoles.join(', ')}`
        : `${job.role} — ${job.company}`;

  return (
    <div className="max-w-7xl mx-auto px-5 lg:px-8 py-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-[#E6E2DA]">
        <div className="min-w-0 space-y-0.5">
          <h1 className="text-xl font-bold tracking-tight text-[#1C1917] truncate">
            {workspaceTitle}
          </h1>
          <div className="flex flex-wrap items-center gap-2 text-xs text-[#57534E]">
            <span>
              {notionStatus?.connected ? 'Primary Store: Notion Live' : 'Primary Store: Local Staging'}
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">Threshold {job.minMatchThreshold}%</span>
            {selectedResume && (
              <>
                <span aria-hidden="true">·</span>
                <span>Base Resume: {selectedResume.name}</span>
              </>
            )}
            {activeSourcePortal &&
              phase !== 'portal_results' &&
              phase !== 'role_search_results' &&
              phase !== 'searching_roles' &&
              phase !== 'scraping_selected' && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>Source: {activeSourcePortal}</span>
                </>
              )}
          </div>
        </div>

        <div className="flex items-center gap-2">
          {roleSearchResult && phase === 'portal_results' && (
            <button
              type="button"
              onClick={() => setPhase('role_search_results')}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg border border-[#E6E2DA] bg-[#FFFFFF] hover:bg-[#F3F1EC] text-xs font-medium text-[#1C1917] whitespace-nowrap"
            >
              <ArrowLeft className="h-3.5 w-3.5 text-[#57534E]" />
              <span>Search Results ({roleSearchResult.openings.length})</span>
            </button>
          )}
          {scrapeResult &&
            phase !== 'portal_results' &&
            phase !== 'role_search_results' &&
            phase !== 'searching_roles' &&
            phase !== 'scraping_selected' && (
              <button
                type="button"
                onClick={handleReturnToPortalResults}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg border border-[#E6E2DA] bg-[#FFFFFF] hover:bg-[#F3F1EC] text-xs font-medium text-[#1C1917] whitespace-nowrap"
              >
                <ArrowLeft className="h-3.5 w-3.5 text-[#57534E]" />
                <span>Scraped Openings ({scrapeResult.jobs.length})</span>
              </button>
            )}
          <button
            type="button"
            onClick={resetToLauncher}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg border border-[#E6E2DA] bg-[#FFFFFF] hover:bg-[#F3F1EC] text-xs font-medium text-[#1C1917] whitespace-nowrap"
          >
            <RotateCcw className="h-3.5 w-3.5 text-[#57534E]" />
            <span>Edit Search / Reset</span>
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="p-4 rounded-xl border border-[#E6E2DA] bg-[#FFFFFF] text-sm text-[#B91C1C]">
          {errorMsg}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* LEFT: Visual Multi-MCP Trace Timeline */}
        <div className="lg:col-span-5 bg-[#FFFFFF] border border-[#E6E2DA] rounded-xl overflow-hidden">
          <div className="px-5 py-3.5 bg-[#FAF9F7] border-b border-[#E6E2DA] flex items-center justify-between">
            <h2 className="text-sm font-semibold text-[#1C1917]">Multi-MCP Execution Trace</h2>
            <span className="font-mono text-xs tabular-nums text-[#78716C]">7 stages</span>
          </div>

          <div className="divide-y divide-[#E6E2DA]">
            {traceSteps.map((step) => {
              const statusMeta = getStepStatusLabel(step.status);
              const isExpanded = expandedStepId === step.id;
              const hasPayload = Boolean(step.inputPayload || step.outputPayload);

              return (
                <div key={step.id} className="px-5 py-4">
                  <button
                    type="button"
                    onClick={() => setExpandedStepId(isExpanded ? null : step.id)}
                    className="w-full text-left flex items-start justify-between gap-3 focus-visible:outline-none"
                  >
                    <div className="flex items-start gap-3 min-w-0">
                      <span className="font-mono text-xs tabular-nums text-[#78716C] mt-0.5 shrink-0">
                        0{step.stepNumber}
                      </span>
                      <div className="min-w-0 space-y-1">
                        <div className="text-sm font-semibold text-[#1C1917]">{step.title}</div>
                        <div className="flex flex-wrap items-center gap-1.5 text-xs text-[#57534E]">
                          <span>{step.server}</span>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono text-[#1C1917]">{step.toolName}</span>
                        </div>
                        {step.summary && (
                          <p className="text-xs text-[#57534E] leading-relaxed pt-0.5">
                            {step.summary}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-col items-end gap-1 shrink-0">
                      <div className="flex items-center gap-1.5">
                        {step.status === 'running' && (
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-[#1E4D3B]" />
                        )}
                        <span className={`text-xs font-medium whitespace-nowrap ${statusMeta.className}`}>
                          {statusMeta.text}
                        </span>
                      </div>
                      <div className="flex items-center gap-1 text-[11px] font-mono tabular-nums text-[#78716C]">
                        {typeof step.durationMs === 'number' && <span>{step.durationMs}ms</span>}
                        {hasPayload &&
                          (isExpanded ? (
                            <ChevronDown className="h-3.5 w-3.5" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5" />
                          ))}
                      </div>
                    </div>
                  </button>

                  {isExpanded && hasPayload && (
                    <div className="mt-3 pt-3 border-t border-[#E6E2DA] space-y-2.5 pl-6">
                      {step.inputPayload && (
                        <div className="space-y-1">
                          <div className="text-[11px] font-medium text-[#78716C]">
                            Tool Call Arguments
                          </div>
                          <pre className="text-[11px] font-mono bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg p-2.5 text-[#1C1917] overflow-x-auto max-h-40">
                            {JSON.stringify(step.inputPayload, null, 2)}
                          </pre>
                        </div>
                      )}
                      {step.outputPayload && (
                        <div className="space-y-1">
                          <div className="text-[11px] font-medium text-[#78716C]">
                            Tool Response Payload
                          </div>
                          <pre className="text-[11px] font-mono bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg p-2.5 text-[#1C1917] overflow-x-auto max-h-48">
                            {JSON.stringify(step.outputPayload, null, 2)}
                          </pre>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* RIGHT: Interactive Stage Canvas */}
        <div className="lg:col-span-7 space-y-6">
          {(phase === 'searching_roles' ||
            phase === 'scraping_selected' ||
            phase === 'evaluating' ||
            phase === 'tailoring' ||
            phase === 'applying' ||
            phase === 'logging') && (
            <div className="bg-[#FFFFFF] border border-[#E6E2DA] rounded-xl p-10 text-center space-y-3">
              <Loader2 className="h-6 w-6 animate-spin text-[#1E4D3B] mx-auto" />
              <h2 className="text-base font-semibold text-[#1C1917]">
                {phase === 'searching_roles' &&
                  `Step 3A: Searching ${selectedPortals.length} job portal(s) for your preferred role(s)...`}
                {phase === 'scraping_selected' &&
                  `Step 3B: Scraping full job descriptions for ${selectedToScrapeIds.length} selected opening(s)...`}
                {phase === 'evaluating' &&
                  'Running Notion deduplication, Resume Library selection & Step 4 Job Match Scoring...'}
                {phase === 'tailoring' &&
                  'Step 5: Tailoring ATS resume PDF & inspecting application form requirements...'}
                {phase === 'applying' &&
                  'Steps 6 & 7: Submitting application with your tailored PDF & storing record in Notion...'}
                {phase === 'logging' && 'Logging application & tailored resume body via Notion MCP...'}
              </h2>
              <p className="text-xs text-[#57534E]">
                {phase === 'searching_roles'
                  ? 'Searching for matching openings first before scraping full job data, and cross-checking Notion for duplicates.'
                  : phase === 'scraping_selected'
                    ? 'Extracting live job descriptions and requirements only for the searched openings you approved.'
                    : phase === 'applying'
                      ? 'Filling verified application fields via Playwright MCP, saving your tailored PDF, and syncing full details to Notion.'
                      : 'Inspect the Multi-MCP Execution Trace on the left for live stage progression.'}
              </p>
            </div>
          )}

          {/* Step 3A: Preferred Role Search Results (Search FIRST -> User Selects -> Scrape Selected) */}
          {phase === 'role_search_results' &&
            roleSearchResult &&
            (() => {
              const filteredSearchOpenings = roleSearchResult.openings.filter((item) => {
                if (
                  preferredRoleFilter !== 'ALL' &&
                  item.matchedPreferredRole !== preferredRoleFilter
                ) {
                  return false;
                }
                if (portalFilter !== 'ALL' && item.portal !== portalFilter) return false;
                if (locationSearchText.trim()) {
                  if (!item.location.toLowerCase().includes(locationSearchText.trim().toLowerCase())) {
                    return false;
                  }
                }
                if (hideTrackedDuplicates && item.alreadyInNotion) return false;
                return true;
              });

              const searchPortalsFound = Array.from(
                new Set(roleSearchResult.openings.map((o) => o.portal)),
              );

              return (
                <div className="bg-[#FFFFFF] border border-[#E6E2DA] rounded-xl overflow-hidden">
                  <div className="px-6 py-5 border-b border-[#E6E2DA] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-[#1E4D3B]">
                        Step 3A Search Complete · Next: Scrape Selected Openings
                      </div>
                      <h2 className="text-lg font-bold text-[#1C1917]">
                        {roleSearchResult.openings.length} Matching Opening
                        {roleSearchResult.openings.length === 1 ? '' : 's'} Found for Your
                        Preferred Roles
                      </h2>
                      <p className="text-xs text-[#57534E]">
                        Preferred roles:{' '}
                        <span className="font-medium text-[#1C1917]">
                          {roleSearchResult.preferredRoles.join(', ')}
                        </span>{' '}
                        · Location: {roleSearchResult.location}
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={() => runRoleSearch({ forcedResumeId: overrideResumeId || undefined })}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[#E6E2DA] bg-[#FAF9F7] hover:bg-[#F3F1EC] text-xs font-medium text-[#1C1917] whitespace-nowrap shrink-0"
                    >
                      <RotateCcw className="h-3.5 w-3.5 text-[#57534E]" />
                      <span>Re-search Roles</span>
                    </button>
                  </div>

                  {/* Selection & Filter Bar */}
                  <div className="px-6 py-4 bg-[#FAF9F7] border-b border-[#E6E2DA] space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
                      <div className="flex flex-wrap items-center gap-2.5">
                        {roleSearchResult.preferredRoles.length > 1 && (
                          <select
                            aria-label="Filter by preferred role"
                            value={preferredRoleFilter}
                            onChange={(e) => setPreferredRoleFilter(e.target.value)}
                            className="text-xs bg-[#FFFFFF] border border-[#E6E2DA] rounded-lg px-2.5 py-1 text-[#1C1917] focus:outline-none focus:border-[#1E4D3B]"
                          >
                            <option value="ALL">
                              All Preferred Roles ({roleSearchResult.openings.length})
                            </option>
                            {roleSearchResult.preferredRoles.map((r) => (
                              <option key={r} value={r}>
                                {r}
                              </option>
                            ))}
                          </select>
                        )}
                        <select
                          aria-label="Filter search results by portal"
                          value={portalFilter}
                          onChange={(e) => setPortalFilter(e.target.value)}
                          className="text-xs bg-[#FFFFFF] border border-[#E6E2DA] rounded-lg px-2.5 py-1 text-[#1C1917] focus:outline-none focus:border-[#1E4D3B]"
                        >
                          <option value="ALL">
                            All Portals ({roleSearchResult.openings.length})
                          </option>
                          {searchPortalsFound.map((p) => (
                            <option key={p} value={p}>
                              {p}
                            </option>
                          ))}
                        </select>
                        <input
                          type="text"
                          value={locationSearchText}
                          onChange={(e) => setLocationSearchText(e.target.value)}
                          placeholder="Filter location..."
                          className="w-36 text-xs bg-[#FFFFFF] border border-[#E6E2DA] rounded-lg px-2.5 py-1 text-[#1C1917] placeholder:text-[#A8A29E] focus:outline-none focus:border-[#1E4D3B]"
                        />
                      </div>

                      <div className="flex items-center gap-3">
                        <button
                          type="button"
                          onClick={() =>
                            setSelectedToScrapeIds(filteredSearchOpenings.map((o) => o.id))
                          }
                          className="font-medium text-[#1E4D3B] hover:underline whitespace-nowrap"
                        >
                          Select All ({filteredSearchOpenings.length})
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setSelectedToScrapeIds(
                              filteredSearchOpenings
                                .filter((o) => !o.alreadyInNotion)
                                .map((o) => o.id),
                            )
                          }
                          className="font-medium text-[#57534E] hover:text-[#1C1917] whitespace-nowrap"
                        >
                          New Only
                        </button>
                        <button
                          type="button"
                          onClick={() => setSelectedToScrapeIds([])}
                          className="font-medium text-[#78716C] hover:text-[#1C1917] whitespace-nowrap"
                        >
                          Clear
                        </button>
                      </div>
                    </div>
                  </div>

                  {filteredSearchOpenings.length === 0 ? (
                    <div className="p-8 text-center space-y-2">
                      <p className="text-sm font-medium text-[#1C1917]">
                        No search results match the current filter.
                      </p>
                      <button
                        type="button"
                        onClick={() => {
                          setPreferredRoleFilter('ALL');
                          setPortalFilter('ALL');
                          setLocationSearchText('');
                          setHideTrackedDuplicates(false);
                        }}
                        className="text-xs font-medium text-[#1E4D3B] hover:underline"
                      >
                        Reset Filters
                      </button>
                    </div>
                  ) : (
                    <div className="divide-y divide-[#E6E2DA]">
                      {filteredSearchOpenings.map((item) => {
                        const checked = selectedToScrapeIds.includes(item.id);
                        const safeUrl = getSafeExternalUrl(item.jobUrl);
                        return (
                          <div
                            key={item.id}
                            className={`px-6 py-4 flex items-start gap-3.5 transition-colors ${
                              checked ? 'bg-[#FAF9F7]' : 'bg-[#FFFFFF]'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleOpeningToScrape(item.id)}
                              aria-label={`Select ${item.role} at ${item.company} for scraping`}
                              className="mt-1 rounded accent-[#1E4D3B] shrink-0"
                            />
                            <div className="min-w-0 flex-1 space-y-1.5">
                              <div className="flex flex-wrap items-start justify-between gap-2">
                                <div className="min-w-0">
                                  <div className="text-sm font-bold text-[#1C1917]">
                                    {item.role}
                                  </div>
                                  <div className="flex flex-wrap items-center gap-2 text-xs text-[#57534E] mt-0.5">
                                    <span className="font-semibold text-[#1C1917]">
                                      {item.company}
                                    </span>
                                    <span aria-hidden="true">·</span>
                                    <span className="font-mono text-[#1E4D3B]">{item.portal}</span>
                                    <span aria-hidden="true">·</span>
                                    <span>{item.location}</span>
                                    {item.matchedPreferredRole && (
                                      <>
                                        <span aria-hidden="true">·</span>
                                        <span className="text-[#78716C]">
                                          Matched: {item.matchedPreferredRole}
                                        </span>
                                      </>
                                    )}
                                  </div>
                                </div>

                                <div className="text-xs font-medium whitespace-nowrap shrink-0">
                                  {item.alreadyInNotion ? (
                                    <span className="text-[#B45309]">
                                      In Notion ({item.existingNotionStatus || 'Applied'})
                                    </span>
                                  ) : (
                                    <span className="text-[#15803D]">New Opening</span>
                                  )}
                                </div>
                              </div>

                              <p className="text-xs text-[#57534E] leading-relaxed">
                                {item.previewSnippet}
                              </p>

                              {safeUrl && (
                                <a
                                  href={safeUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-1 text-xs font-medium text-[#1E4D3B] hover:underline"
                                >
                                  <span>Preview Listing</span>
                                  <ExternalLink className="h-3 w-3" />
                                </a>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  <div className="px-6 py-4 bg-[#FAF9F7] border-t border-[#E6E2DA] flex flex-wrap items-center justify-between gap-3">
                    <span className="text-xs text-[#57534E]">
                      {selectedToScrapeIds.length} opening
                      {selectedToScrapeIds.length === 1 ? '' : 's'} selected to scrape full job
                      descriptions
                    </span>
                    <button
                      type="button"
                      disabled={selectedToScrapeIds.length === 0}
                      onClick={runScrapeSelectedOpenings}
                      className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-[#1E4D3B] hover:bg-[#163A2C] text-white text-sm font-medium whitespace-nowrap disabled:opacity-50"
                    >
                      <Globe className="h-4 w-4" />
                      <span>Scrape Selected Openings ({selectedToScrapeIds.length})</span>
                      <ArrowRight className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              );
            })()}

          {/* Step 3B: Scraped Job Openings Canvas (Ready for Match Scoring) */}
          {phase === 'portal_results' && scrapeResult && (
            <div className="bg-[#FFFFFF] border border-[#E6E2DA] rounded-xl overflow-hidden">
              <div className="px-6 py-5 border-b border-[#E6E2DA] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="space-y-1">
                  <div className="text-xs font-medium text-[#57534E]">
                    Step 3B · Scraped Job Openings ({scrapeResult.location})
                  </div>
                  <h2 className="text-lg font-bold text-[#1C1917]">
                    {scrapeResult.jobs.length} Scraped Opening
                    {scrapeResult.jobs.length === 1 ? '' : 's'} Ready to Score &amp; Apply
                  </h2>
                </div>

                <button
                  type="button"
                  onClick={() =>
                    roleSearchResult
                      ? setPhase('role_search_results')
                      : runRoleSearch({ forcedResumeId: overrideResumeId || undefined })
                  }
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[#E6E2DA] bg-[#FAF9F7] hover:bg-[#F3F1EC] text-xs font-medium text-[#1C1917] whitespace-nowrap shrink-0"
                >
                  <RotateCcw className="h-3.5 w-3.5 text-[#57534E]" />
                  <span>{roleSearchResult ? 'Back to Search Results' : 'Re-search Roles'}</span>
                </button>
              </div>

              {/* Base Resume Context + Filter Controls */}
              <div className="px-6 py-4 bg-[#FAF9F7] border-b border-[#E6E2DA] space-y-3">
                {selectedResume && (
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                    <div className="text-[#57534E]">
                      Step 2 Base Resume:{' '}
                      <span className="font-semibold text-[#1C1917]">{selectedResume.name}</span>{' '}
                      <span className="text-[#78716C]">· {selectedResume.targetTrack}</span>
                    </div>
                    <select
                      aria-label="Choose base resume for scoring scraped openings"
                      value={overrideResumeId}
                      onChange={(e) => {
                        const nextId = e.target.value;
                        setOverrideResumeId(nextId);
                        onSelectBaseResumeId(nextId);
                        const match = resumes.find((r) => r.id === nextId);
                        if (match) setSelectedResume(match);
                      }}
                      className="text-xs bg-[#FFFFFF] border border-[#E6E2DA] rounded-lg px-2.5 py-1 text-[#1C1917] focus:outline-none focus:border-[#1E4D3B]"
                    >
                      {resumes.map((r) => (
                        <option key={r.id} value={r.id}>
                          Score with: {r.name}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[#E6E2DA]">
                  <div className="flex flex-wrap items-center gap-3 text-xs">
                    <div className="flex items-center gap-1.5">
                      <label htmlFor="portal-filter-select" className="text-[#57534E]">
                        Portal
                      </label>
                      <select
                        id="portal-filter-select"
                        value={portalFilter}
                        onChange={(e) => setPortalFilter(e.target.value)}
                        className="text-xs bg-[#FFFFFF] border border-[#E6E2DA] rounded-lg px-2.5 py-1 text-[#1C1917] focus:outline-none focus:border-[#1E4D3B]"
                      >
                        <option value="ALL">All Portals ({scrapeResult.jobs.length})</option>
                        {discoveredPortals.map((p) => (
                          <option key={p} value={p}>
                            {p} ({scrapeResult.jobs.filter((j) => j.portal === p).length})
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <label htmlFor="location-filter-select" className="text-[#57534E]">
                        Location
                      </label>
                      <select
                        id="location-filter-select"
                        value={locationFilter}
                        onChange={(e) => setLocationFilter(e.target.value)}
                        className="text-xs bg-[#FFFFFF] border border-[#E6E2DA] rounded-lg px-2.5 py-1 text-[#1C1917] max-w-[190px] focus:outline-none focus:border-[#1E4D3B]"
                      >
                        <option value="ALL">All Locations ({scrapeResult.jobs.length})</option>
                        {remoteJobsCount > 0 && (
                          <option value="REMOTE_ONLY">Remote Only ({remoteJobsCount})</option>
                        )}
                        {discoveredLocations.map((loc) => (
                          <option key={loc} value={loc}>
                            {loc} ({scrapeResult.jobs.filter((j) => j.location === loc).length})
                          </option>
                        ))}
                      </select>
                    </div>

                    <input
                      type="text"
                      aria-label="Filter scraped openings by location keyword"
                      value={locationSearchText}
                      onChange={(e) => setLocationSearchText(e.target.value)}
                      placeholder="Filter city / country..."
                      className="text-xs bg-[#FFFFFF] border border-[#E6E2DA] rounded-lg px-2.5 py-1 text-[#1C1917] placeholder:text-[#A8A29E] w-40 focus:outline-none focus:border-[#1E4D3B]"
                    />
                  </div>

                  <div className="flex items-center gap-3">
                    {hasActiveStep3Filters && (
                      <button
                        type="button"
                        onClick={() => {
                          setPortalFilter('ALL');
                          setLocationFilter('ALL');
                          setLocationSearchText('');
                          setHideTrackedDuplicates(false);
                        }}
                        className="text-xs font-medium text-[#1E4D3B] hover:underline whitespace-nowrap"
                      >
                        Clear filters
                      </button>
                    )}
                    <label className="inline-flex items-center gap-2 text-xs text-[#57534E] cursor-pointer select-none whitespace-nowrap">
                      <input
                        type="checkbox"
                        checked={hideTrackedDuplicates}
                        onChange={(e) => setHideTrackedDuplicates(e.target.checked)}
                        className="accent-[#1E4D3B]"
                      />
                      <span>Hide tracked</span>
                    </label>
                  </div>
                </div>
              </div>

              {/* Scraped Openings List */}
              {filteredScrapedJobs.length === 0 ? (
                <div className="p-8 text-center space-y-2">
                  <div className="text-sm font-medium text-[#1C1917]">
                    No job openings match the active filter.
                  </div>
                  <p className="text-xs text-[#57534E]">
                    Try broadening your role keywords, location, or selecting additional portals.
                  </p>
                </div>
              ) : (
                <div className="divide-y divide-[#E6E2DA]">
                  {filteredScrapedJobs.map((opening) => {
                    const safeUrl = getSafeExternalUrl(opening.jobUrl);
                    const isEnriching = enrichingJobId === opening.id;
                    const isEnriched = Boolean(enrichedJobIds[opening.id]);

                    return (
                      <div key={opening.id} className="p-6 space-y-3">
                        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                          <div className="min-w-0 space-y-1">
                            <h3 className="text-base font-bold text-[#1C1917] leading-snug">
                              {opening.role}
                            </h3>
                            <div className="flex flex-wrap items-center gap-2 text-xs text-[#57534E]">
                              <span className="font-semibold text-[#1C1917]">{opening.company}</span>
                              <span aria-hidden="true">·</span>
                              <span className="font-mono text-[#1E4D3B]">{opening.portal}</span>
                              <span aria-hidden="true">·</span>
                              <span>{opening.location}</span>
                              {opening.postedHint && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span className="text-[#78716C]">{opening.postedHint}</span>
                                </>
                              )}
                            </div>
                          </div>

                          <div className="text-xs font-medium whitespace-nowrap shrink-0">
                            {opening.alreadyInNotion ? (
                              <span className="text-[#B45309]">
                                Tracked in Notion ({opening.existingNotionStatus || 'Applied'})
                              </span>
                            ) : (
                              <span className="text-[#15803D]">New Opening</span>
                            )}
                          </div>
                        </div>

                        <p className="text-sm text-[#57534E] leading-relaxed">{opening.summary}</p>

                        <div className="pt-2 flex flex-wrap items-center justify-between gap-3">
                          <div className="flex flex-wrap items-center gap-3 text-xs">
                            {safeUrl ? (
                              <a
                                href={safeUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 font-medium text-[#1E4D3B] hover:underline"
                              >
                                <span>Open Listing</span>
                                <ExternalLink className="h-3.5 w-3.5" />
                              </a>
                            ) : (
                              <span className="text-[#78716C]">Direct link unavailable</span>
                            )}

                            {safeUrl && (
                              <button
                                type="button"
                                onClick={() => handleEnrichScrapedJob(opening)}
                                disabled={isEnriching}
                                className="inline-flex items-center gap-1.5 text-xs font-medium text-[#57534E] hover:text-[#1C1917] disabled:opacity-50"
                              >
                                {isEnriching && (
                                  <Loader2 className="h-3 w-3 animate-spin text-[#1E4D3B]" />
                                )}
                                <span>
                                  {isEnriching
                                    ? 'Fetching full JD...'
                                    : isEnriched
                                      ? 'Full JD loaded'
                                      : 'Fetch Live Full JD'}
                                </span>
                              </button>
                            )}
                          </div>

                          <button
                            type="button"
                            onClick={() => handleSelectScrapedOpening(opening)}
                            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#1E4D3B] hover:bg-[#163A2C] text-white text-xs font-medium whitespace-nowrap"
                          >
                            <span>Evaluate & Score Match (Step 4)</span>
                            <ArrowRight className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Grounded Web Sources Footer */}
              {scrapeResult.groundingSources.length > 0 && (
                <div className="px-6 py-4 bg-[#FAF9F7] border-t border-[#E6E2DA] space-y-2">
                  <div className="text-[11px] font-semibold text-[#57534E]">
                    Verified Live Search Sources ({scrapeResult.groundingSources.length})
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs">
                    {scrapeResult.groundingSources.slice(0, 10).map((src, idx) => {
                      const safeUri = getSafeExternalUrl(src.uri);
                      if (!safeUri) return null;
                      return (
                        <a
                          key={`${safeUri}_${idx}`}
                          href={safeUri}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-[#57534E] hover:text-[#1E4D3B] hover:underline max-w-xs truncate"
                        >
                          <span className="truncate">{src.title}</span>
                          <ExternalLink className="h-3 w-3 shrink-0" />
                        </a>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Duplicate Blocked Gate */}
          {phase === 'duplicate_blocked' && dedupResult && (
            <div className="bg-[#FFFFFF] border border-[#E6E2DA] rounded-xl p-6 space-y-5">
              <div className="flex items-start gap-3">
                <AlertTriangle className="h-5 w-5 text-[#B91C1C] shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <h2 className="text-base font-bold text-[#1C1917]">
                    Duplicate Application Detected in{' '}
                    {dedupResult.source === 'notion_live' ? 'Notion' : 'Local Staging'}
                  </h2>
                  <p className="text-sm text-[#57534E]">
                    <span className="font-mono text-xs text-[#1C1917]">notion-search</span> found an
                    existing entry matching this Company and Role. Review before proceeding.
                  </p>
                </div>
              </div>

              <div className="border border-[#E6E2DA] rounded-lg divide-y divide-[#E6E2DA]">
                {dedupResult.matches.map((m) => (
                  <div key={m.id} className="p-4 flex items-center justify-between gap-4 text-sm">
                    <div>
                      <div className="font-semibold text-[#1C1917]">{m.role}</div>
                      <div className="text-xs text-[#57534E]">
                        {m.company} · Applied {m.applicationDate} · Status: {m.status}
                      </div>
                    </div>
                    <span className="font-mono text-xs tabular-nums text-[#1C1917]">
                      {m.matchScore}% match
                    </span>
                  </div>
                ))}
              </div>

              <div className="flex flex-wrap items-center justify-end gap-3 pt-2">
                {scrapeResult ? (
                  <button
                    type="button"
                    onClick={handleReturnToPortalResults}
                    className="px-4 py-2 rounded-lg border border-[#E6E2DA] hover:bg-[#FAF9F7] text-sm font-medium text-[#1C1917]"
                  >
                    Pick Another Opening
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={resetToLauncher}
                    className="px-4 py-2 rounded-lg border border-[#E6E2DA] hover:bg-[#FAF9F7] text-sm font-medium text-[#1C1917]"
                  >
                    Abort Run
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => runEvaluation({ overrideDuplicate: true })}
                  className="px-4 py-2 rounded-lg bg-[#1E4D3B] hover:bg-[#163A2C] text-white text-sm font-medium"
                >
                  Override Duplicate & Continue
                </button>
              </div>
            </div>
          )}

          {/* Step 4: Resume Library Selection + Job Match Scoring Decision Gate */}
          {phase === 'awaiting_match_decision' && selectionResult && matchScoreResult && selectedResume && (
            <div className="bg-[#FFFFFF] border border-[#E6E2DA] rounded-xl overflow-hidden">
              <div className="px-6 py-5 border-b border-[#E6E2DA] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="space-y-1">
                  <div className="text-xs font-medium text-[#57534E]">
                    Step 4 Decision Gate · Job Match Scoring
                  </div>
                  <h2 className="text-lg font-bold text-[#1C1917]">
                    {matchScoreResult.meetsThreshold
                      ? 'Strong Fit — Ready to Proceed to Tailoring'
                      : 'Below Match Threshold — Review Gap Skills Before Tailoring'}
                  </h2>
                </div>

                <div className="text-left sm:text-right shrink-0">
                  <div
                    className={`font-mono text-3xl font-bold tabular-nums ${
                      matchScoreResult.matchScore >= matchScoreResult.threshold
                        ? 'text-[#15803D]'
                        : matchScoreResult.matchScore >= matchScoreResult.threshold - 15
                          ? 'text-[#B45309]'
                          : 'text-[#B91C1C]'
                    }`}
                  >
                    {matchScoreResult.matchScore}%
                  </div>
                  <div className="text-xs text-[#57534E] font-mono tabular-nums">
                    Target ≥ {matchScoreResult.threshold}% ·{' '}
                    <span className="capitalize">{matchScoreResult.recommendation}</span>
                  </div>
                </div>
              </div>

              <div className="p-6 space-y-6">
                <p className="text-sm text-[#1C1917] leading-relaxed">
                  {matchScoreResult.executiveSummary}
                </p>

                {/* Selected Base Resume from Library */}
                <div className="p-4 rounded-lg bg-[#FAF9F7] border border-[#E6E2DA] space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div>
                      <div className="text-xs text-[#78716C]">
                        Selected Base Resume (from {resumes.length} in Library)
                      </div>
                      <div className="text-sm font-semibold text-[#1C1917]">
                        {selectionResult.selectedResumeName}{' '}
                        <span className="font-normal text-[#57534E]">
                          · {selectionResult.targetTrack}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      <select
                        aria-label="Switch base resume profile"
                        value={overrideResumeId}
                        onChange={(e) => setOverrideResumeId(e.target.value)}
                        className="text-xs bg-[#FFFFFF] border border-[#E6E2DA] rounded-lg px-2.5 py-1.5 text-[#1C1917] focus:outline-none focus:border-[#1E4D3B]"
                      >
                        {resumes.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name}
                          </option>
                        ))}
                      </select>
                      {overrideResumeId && overrideResumeId !== selectedResume.id && (
                        <button
                          type="button"
                          onClick={() =>
                            runEvaluation({
                              overrideDuplicate: true,
                              forcedResumeId: overrideResumeId,
                            })
                          }
                          className="px-3 py-1.5 rounded-lg border border-[#E6E2DA] bg-[#FFFFFF] hover:bg-[#F3F1EC] text-xs font-medium text-[#1E4D3B] whitespace-nowrap"
                        >
                          Re-Score
                        </button>
                      )}
                    </div>
                  </div>

                  <p className="text-xs text-[#57534E] leading-relaxed">
                    {selectionResult.selectionRationale}
                  </p>

                  {selectionResult.rankedCandidates.length > 1 && (
                    <div className="pt-2 border-t border-[#E6E2DA] space-y-1">
                      <div className="text-[11px] font-medium text-[#78716C]">
                        Library Ranking Comparison
                      </div>
                      <div className="space-y-1">
                        {selectionResult.rankedCandidates.map((cand) => (
                          <div
                            key={cand.resumeId}
                            className="flex items-center justify-between gap-3 text-xs"
                          >
                            <span className="text-[#1C1917] truncate">
                              {cand.resumeName}{' '}
                              <span className="text-[#78716C]">— {cand.reason}</span>
                            </span>
                            <span className="font-mono tabular-nums text-[#57534E] shrink-0">
                              {cand.relevanceScore}/100
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                {/* Matched Strengths vs Gap Skills */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  <div className="space-y-2.5">
                    <h3 className="text-xs font-semibold text-[#15803D]">
                      Matched Strengths ({matchScoreResult.matchedStrengths.length})
                    </h3>
                    <ul className="space-y-2 text-sm text-[#1C1917]">
                      {matchScoreResult.matchedStrengths.map((str, i) => (
                        <li
                          key={i}
                          className="leading-relaxed pb-2 border-b border-[#E6E2DA] last:border-b-0"
                        >
                          {str}
                        </li>
                      ))}
                    </ul>
                  </div>

                  <div className="space-y-2.5">
                    <h3 className="text-xs font-semibold text-[#B45309]">
                      Gap Skills ({matchScoreResult.gapSkills.length})
                    </h3>
                    {matchScoreResult.gapSkills.length === 0 ? (
                      <p className="text-sm text-[#57534E]">
                        No significant skill gaps flagged for this role.
                      </p>
                    ) : (
                      <ul className="space-y-2.5">
                        {matchScoreResult.gapSkills.map((gap, i) => (
                          <li
                            key={i}
                            className="pb-2.5 border-b border-[#E6E2DA] last:border-b-0 space-y-0.5"
                          >
                            <div className="flex items-center justify-between gap-2 text-sm">
                              <span className="font-medium text-[#1C1917]">{gap.skill}</span>
                              <span
                                className={`text-xs font-mono ${
                                  gap.priority === 'required'
                                    ? 'text-[#B91C1C]'
                                    : 'text-[#B45309]'
                                }`}
                              >
                                {gap.priority}
                              </span>
                            </div>
                            <p className="text-xs text-[#57534E] leading-relaxed">{gap.note}</p>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>

                {/* Decision Bar */}
                <div className="pt-5 border-t border-[#E6E2DA] space-y-4">
                  <label className="flex items-start gap-2.5 text-xs text-[#57534E] cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={autoApplyWhenComplete}
                      onChange={(e) => setAutoApplyWhenComplete(e.target.checked)}
                      className="mt-0.5 rounded accent-[#1E4D3B]"
                    />
                    <span>
                      <span className="font-medium text-[#1C1917]">
                        Auto-apply &amp; store in Notion after ATS tailoring
                      </span>{' '}
                      — if the portal requires any extra details not on your resume, Cadence will
                      pause and ask you only for those missing fields before applying.
                    </span>
                  </label>

                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleSkipRole(false)}
                        className="px-3.5 py-2 rounded-lg border border-[#E6E2DA] hover:bg-[#FAF9F7] text-xs font-medium text-[#57534E] whitespace-nowrap"
                      >
                        Skip Role
                      </button>
                      <button
                        type="button"
                        onClick={() => handleSkipRole(true)}
                        className="px-3.5 py-2 rounded-lg border border-[#E6E2DA] hover:bg-[#FAF9F7] text-xs font-medium text-[#1C1917] whitespace-nowrap"
                      >
                        Skip & Archive in Tracker
                      </button>
                      {!scrapeResult && (
                        <button
                          type="button"
                          onClick={() => {
                            setPreferredRoles([job.role]);
                            setScrapeLocation(job.location || '');
                            runRoleSearch({
                              roles: [job.role],
                              location: job.location || '',
                              forcedResumeId: selectedResume.id,
                            });
                          }}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[#E6E2DA] hover:bg-[#FAF9F7] text-xs font-medium text-[#1E4D3B] whitespace-nowrap"
                        >
                          <Search className="h-3.5 w-3.5" />
                          <span>Search Similar Roles Across Portals</span>
                        </button>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={handleProceedToTailor}
                      className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-[#1E4D3B] hover:bg-[#163A2C] text-white text-sm font-medium whitespace-nowrap"
                    >
                      <span>
                        {autoApplyWhenComplete
                          ? 'Tailor ATS Resume & Apply'
                          : 'Proceed to ATS Tailoring'}
                      </span>
                      <ArrowRight className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Steps 5 & 6: ATS Tailoring Diff + Missing Details Prompt & Application Submission */}
          {phase === 'paused_for_approval' &&
            tailoredResult &&
            playwrightPlan &&
            matchScoreResult &&
            (() => {
              const requestedExtraFields = playwrightPlan.fields.filter(
                (f) => f.required && f.source === 'missing_from_user',
              );
              const autoFilledFields = playwrightPlan.fields.filter(
                (f) => !(f.required && f.source === 'missing_from_user'),
              );
              const remainingMissingCount = playwrightPlan.fields.filter(
                (f) => f.required && !f.value.trim(),
              ).length;

              const renderFieldInput = (field: PlaywrightFormField) => {
                const isMissingNow = field.required && !field.value.trim();
                const sourceLabel =
                  field.source === 'resume'
                    ? 'From resume'
                    : field.source === 'tailored'
                      ? 'ATS tailored'
                      : field.source === 'saved_profile'
                        ? 'Saved answer'
                        : field.required
                          ? 'Required'
                          : 'Optional';

                return (
                  <div key={field.id} className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <label className="font-medium text-[#1C1917]">
                        {field.label}
                        {field.required && <span className="text-[#B91C1C] ml-1">*</span>}
                      </label>
                      <span
                        className={`text-[11px] font-mono ${
                          isMissingNow
                            ? 'text-[#B91C1C] font-medium'
                            : field.source === 'resume' ||
                                field.source === 'tailored' ||
                                field.source === 'saved_profile'
                              ? 'text-[#15803D]'
                              : 'text-[#78716C]'
                        }`}
                      >
                        {isMissingNow ? 'Needs your input' : sourceLabel}
                      </span>
                    </div>

                    {field.fieldType === 'file' ? (
                      <div className="px-3 py-2 text-xs font-mono bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1E4D3B] flex items-center justify-between gap-2">
                        <span className="truncate">{field.value}</span>
                        <button
                          type="button"
                          onClick={handleDownloadPdf}
                          className="font-sans font-medium hover:underline shrink-0"
                        >
                          Download PDF
                        </button>
                      </div>
                    ) : field.fieldType === 'select' && field.options && field.options.length > 0 ? (
                      <select
                        value={field.value}
                        onChange={(e) => updatePlaywrightField(field.id, e.target.value)}
                        className={`w-full px-3 py-2 text-sm rounded-lg text-[#1C1917] focus:outline-none focus:border-[#1E4D3B] ${
                          isMissingNow
                            ? 'bg-[#FFFFFF] border border-[#B45309]'
                            : 'bg-[#FAF9F7] border border-[#E6E2DA]'
                        }`}
                      >
                        <option value="">{field.placeholder || 'Select an option...'}</option>
                        {field.options.map((opt) => (
                          <option key={opt} value={opt}>
                            {opt}
                          </option>
                        ))}
                      </select>
                    ) : field.fieldType === 'textarea' ? (
                      <textarea
                        rows={3}
                        value={field.value}
                        placeholder={field.placeholder}
                        onChange={(e) => updatePlaywrightField(field.id, e.target.value)}
                        className={`w-full px-3 py-2 text-sm rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] leading-relaxed focus:outline-none focus:border-[#1E4D3B] ${
                          isMissingNow
                            ? 'bg-[#FFFFFF] border border-[#B45309]'
                            : 'bg-[#FAF9F7] border border-[#E6E2DA]'
                        }`}
                      />
                    ) : (
                      <input
                        type={field.fieldType === 'email' ? 'email' : field.fieldType === 'url' ? 'url' : 'text'}
                        value={field.value}
                        placeholder={field.placeholder}
                        onChange={(e) => updatePlaywrightField(field.id, e.target.value)}
                        className={`w-full px-3 py-2 text-sm rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] focus:outline-none focus:border-[#1E4D3B] ${
                          isMissingNow
                            ? 'bg-[#FFFFFF] border border-[#B45309]'
                            : 'bg-[#FAF9F7] border border-[#E6E2DA]'
                        }`}
                      />
                    )}
                  </div>
                );
              };

              return (
                <div className="bg-[#FFFFFF] border border-[#E6E2DA] rounded-xl overflow-hidden">
                  <div className="px-6 py-4 border-b border-[#E6E2DA] flex flex-wrap items-center justify-between gap-3 bg-[#FAF9F7]">
                    <div className="flex items-center gap-1 p-1 bg-[#F3F1EC] rounded-lg">
                      <button
                        type="button"
                        onClick={() => setReviewTab('playwright')}
                        className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap ${
                          reviewTab === 'playwright'
                            ? 'bg-[#FFFFFF] text-[#1C1917] border border-[#E6E2DA]'
                            : 'text-[#57534E] hover:text-[#1C1917] border border-transparent'
                        }`}
                      >
                        {remainingMissingCount > 0
                          ? `Application Details (${remainingMissingCount} Needed)`
                          : 'Apply & Store in Notion'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setReviewTab('tailoring')}
                        className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap ${
                          reviewTab === 'tailoring'
                            ? 'bg-[#FFFFFF] text-[#1C1917] border border-[#E6E2DA]'
                            : 'text-[#57534E] hover:text-[#1C1917] border border-transparent'
                        }`}
                      >
                        ATS Tailored Resume & PDF
                      </button>
                    </div>

                    <button
                      type="button"
                      onClick={handleDownloadPdf}
                      disabled={downloadingPdf}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg border border-[#E6E2DA] bg-[#FFFFFF] hover:bg-[#F3F1EC] text-xs font-medium text-[#1C1917] whitespace-nowrap disabled:opacity-50"
                    >
                      <Download className="h-3.5 w-3.5 text-[#1E4D3B]" />
                      <span>{downloadingPdf ? 'Generating PDF...' : 'Download Tailored PDF'}</span>
                    </button>
                  </div>

                  {reviewTab === 'tailoring' ? (
                    <div className="p-6 space-y-6">
                      <div className="flex items-center justify-between gap-4 text-xs text-[#57534E]">
                        <div className="flex items-center gap-1.5 text-[#15803D] font-medium">
                          <ShieldCheck className="h-4 w-4 shrink-0" />
                          <span>
                            Strict Anti-Hallucination Mode · Derived from{' '}
                            {tailoredResult.baseResumeName}
                          </span>
                        </div>
                        <span className="font-mono text-[#1C1917]">
                          {tailoredResult.pdfFilename}
                        </span>
                      </div>

                      {tailoredResult.matchedKeywords.length > 0 && (
                        <div className="space-y-1">
                          <div className="text-xs font-medium text-[#78716C]">
                            Aligned JD Keywords
                          </div>
                          <div className="text-xs text-[#1C1917] leading-relaxed">
                            {tailoredResult.matchedKeywords.join(' · ')}
                          </div>
                        </div>
                      )}

                      <div className="space-y-2">
                        <div className="flex items-center justify-between">
                          <label className="text-xs font-semibold text-[#1C1917]">
                            Tailored Professional Summary (editable)
                          </label>
                          <span className="text-[11px] text-[#78716C]">Synced to PDF & Notion</span>
                        </div>
                        <textarea
                          rows={3}
                          value={tailoredResult.tailoredSummary}
                          onChange={(e) =>
                            setTailoredResult({
                              ...tailoredResult,
                              tailoredSummary: e.target.value,
                            })
                          }
                          className="w-full px-3 py-2 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] leading-relaxed focus:outline-none focus:border-[#1E4D3B]"
                        />
                      </div>

                      <div className="space-y-5">
                        <h3 className="text-xs font-semibold text-[#1C1917]">
                          Experience Bullet Diff (Original vs. Editable Tailored)
                        </h3>
                        {tailoredResult.tailoredExperience.map((exp, expIdx) => (
                          <div
                            key={exp.experienceId || expIdx}
                            className="space-y-3 pt-4 border-t border-[#E6E2DA] first:border-t-0 first:pt-0"
                          >
                            <div className="flex items-baseline justify-between gap-2">
                              <div className="text-sm font-semibold text-[#1C1917]">
                                {exp.role} — {exp.company}
                              </div>
                              <span className="text-xs text-[#78716C] font-mono">{exp.period}</span>
                            </div>

                            <div className="space-y-4">
                              {exp.bullets.map((b, bIdx) => (
                                <div key={bIdx} className="space-y-1.5">
                                  <div className="text-xs text-[#78716C] leading-relaxed">
                                    Original: {b.original}
                                  </div>
                                  <textarea
                                    rows={2}
                                    value={b.tailored}
                                    onChange={(e) => updateBulletText(expIdx, bIdx, e.target.value)}
                                    className="w-full px-3 py-2 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] leading-relaxed focus:outline-none focus:border-[#1E4D3B]"
                                  />
                                  <div className="text-[11px] text-[#57534E]">
                                    {b.rationale}
                                    {b.keywordsAdded.length > 0 && (
                                      <span className="font-mono text-[#1E4D3B]">
                                        {' '}
                                        · {b.keywordsAdded.join(', ')}
                                      </span>
                                    )}
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>

                      <div className="space-y-1.5 pt-4 border-t border-[#E6E2DA]">
                        <label className="text-xs font-semibold text-[#1C1917]">
                          Tailored Cover Note (stored in Notion page body)
                        </label>
                        <textarea
                          rows={4}
                          value={tailoredResult.coverNote}
                          onChange={(e) =>
                            setTailoredResult({ ...tailoredResult, coverNote: e.target.value })
                          }
                          className="w-full px-3 py-2 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] leading-relaxed focus:outline-none focus:border-[#1E4D3B]"
                        />
                      </div>

                      <div className="pt-4 border-t border-[#E6E2DA] flex justify-end">
                        <button
                          type="button"
                          onClick={() => setReviewTab('playwright')}
                          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#1E4D3B] hover:bg-[#163A2C] text-white text-sm font-medium"
                        >
                          <span>
                            {remainingMissingCount > 0
                              ? `Provide ${remainingMissingCount} Missing Detail(s) & Apply`
                              : 'Review & Apply Now'}
                          </span>
                          <ArrowRight className="h-4 w-4" />
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="p-6 space-y-6">
                      {/* Status Banner */}
                      <div className="p-4 rounded-lg bg-[#FAF9F7] border border-[#E6E2DA] flex items-start gap-3">
                        {remainingMissingCount > 0 ? (
                          <AlertTriangle className="h-5 w-5 text-[#B45309] shrink-0 mt-0.5" />
                        ) : (
                          <CheckCircle2 className="h-5 w-5 text-[#15803D] shrink-0 mt-0.5" />
                        )}
                        <div className="space-y-1 min-w-0">
                          <div className="text-sm font-semibold text-[#1C1917]">
                            {remainingMissingCount > 0
                              ? `${remainingMissingCount} Additional Detail${remainingMissingCount === 1 ? '' : 's'} Needed Before Applying (${playwrightPlan.portalType})`
                              : `All Required Fields Ready to Apply (${playwrightPlan.portalType})`}
                          </div>
                          <p className="text-xs text-[#57534E] leading-relaxed">
                            {remainingMissingCount > 0
                              ? `Your ATS-tailored PDF (${tailoredResult.pdfFilename}) is ready and ${autoFilledFields.filter((f) => f.value.trim()).length} field(s) were auto-filled. Complete the missing required field(s) below so Cadence can submit your application and store it in Notion.`
                              : `All required ${playwrightPlan.portalType} fields are filled. Click Apply & Store in Notion below to finish Steps 6 and 7.`}
                          </p>
                          {playwrightPlan.liveFormInspected && (
                            <div className="text-[11px] font-mono text-[#1E4D3B] pt-0.5">
                              Live application questions inspected directly from{' '}
                              {playwrightPlan.portalType}
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Missing Required Details Requested From User */}
                      {requestedExtraFields.length > 0 && (
                        <div className="p-5 rounded-xl bg-[#FAF9F7] border border-[#E6E2DA] space-y-4">
                          <div className="space-y-0.5">
                            <h3 className="text-xs font-semibold text-[#1C1917]">
                              Required Details Missing From Your Resume ({requestedExtraFields.length})
                            </h3>
                            <p className="text-xs text-[#57534E]">
                              Provide these details once — Cadence will apply immediately and save
                              them to your Notion tracker.
                            </p>
                          </div>
                          <div className="space-y-4">
                            {requestedExtraFields.map((field) => renderFieldInput(field))}
                          </div>
                        </div>
                      )}

                      {/* Remember Answers Toggle */}
                      <label className="flex items-start gap-2.5 text-xs text-[#57534E] cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={rememberAnswers}
                          onChange={(e) => setRememberAnswers(e.target.checked)}
                          className="mt-0.5 rounded accent-[#1E4D3B]"
                        />
                        <span>
                          <span className="font-medium text-[#1C1917]">
                            Remember these answers for future applications
                          </span>{' '}
                          — automatically saves reusable profile details (phone, work authorization,
                          notice period, links) so future runs auto-apply without asking again.
                        </span>
                      </label>

                      {/* Auto-Filled Fields From Resume & Tailored Package */}
                      <div className="space-y-3 pt-4 border-t border-[#E6E2DA]">
                        <div className="flex items-center justify-between gap-2">
                          <div className="text-xs font-semibold text-[#57534E]">
                            Auto-Filled From Your Tailored Resume &amp; Saved Profile (
                            {autoFilledFields.length})
                          </div>
                          <button
                            type="button"
                            onClick={() => setReviewTab('tailoring')}
                            className="text-xs font-medium text-[#1E4D3B] hover:underline whitespace-nowrap"
                          >
                            Edit Tailored Resume
                          </button>
                        </div>
                        <div className="space-y-3">
                          {autoFilledFields.map((field) => renderFieldInput(field))}
                        </div>
                      </div>

                      {/* Accessibility Snapshot Preview */}
                      <details className="pt-3 border-t border-[#E6E2DA]">
                        <summary className="text-xs font-medium text-[#57534E] cursor-pointer hover:text-[#1C1917]">
                          View Playwright MCP Accessibility Snapshot ({playwrightPlan.portalType})
                        </summary>
                        <pre className="mt-2.5 text-xs font-mono leading-relaxed bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg p-3.5 text-[#1C1917] overflow-x-auto">
                          {playwrightPlan.accessibilitySnapshotPreview.join('\n')}
                        </pre>
                      </details>

                      {/* Action Footer */}
                      <div className="pt-5 border-t border-[#E6E2DA] flex flex-wrap items-center justify-between gap-3">
                        <button
                          type="button"
                          onClick={scrapeResult ? handleReturnToPortalResults : resetToLauncher}
                          className="px-3.5 py-2 rounded-lg border border-[#E6E2DA] hover:bg-[#FAF9F7] text-xs font-medium text-[#B91C1C]"
                        >
                          {scrapeResult ? 'Back to Scraped Openings' : 'Discard Run'}
                        </button>

                        <div className="flex flex-wrap items-center gap-2.5">
                          <button
                            type="button"
                            onClick={() => handleApproveAndLog('Draft')}
                            className="px-4 py-2 rounded-lg border border-[#E6E2DA] hover:bg-[#FAF9F7] text-sm font-medium text-[#1C1917] whitespace-nowrap"
                          >
                            Save Draft in Notion
                          </button>
                          <button
                            type="button"
                            disabled={remainingMissingCount > 0}
                            onClick={() => executeApplyAndLog({ finalStatus: 'Applied' })}
                            className="inline-flex items-center gap-2 px-5 py-2 rounded-lg bg-[#1E4D3B] hover:bg-[#163A2C] text-white text-sm font-medium whitespace-nowrap disabled:opacity-50"
                          >
                            <CheckCircle2 className="h-4 w-4" />
                            <span>
                              {remainingMissingCount > 0
                                ? `Fill ${remainingMissingCount} Required Detail${remainingMissingCount === 1 ? '' : 's'} to Apply`
                                : requestedExtraFields.length > 0
                                  ? 'Save Details, Apply & Store in Notion'
                                  : 'Apply Now & Store in Notion'}
                            </span>
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            })()}

          {/* Skipped State */}
          {phase === 'skipped' && (
            <div className="bg-[#FFFFFF] border border-[#E6E2DA] rounded-xl p-8 space-y-4">
              <h2 className="text-lg font-bold text-[#1C1917]">Role Skipped at Match Gate</h2>
              <p className="text-sm text-[#57534E] leading-relaxed">
                Execution stopped cleanly after Step 4 without spending deep tailoring effort on{' '}
                <span className="font-medium text-[#1C1917]">
                  {job.role} at {job.company}
                </span>
                .
              </p>
              <div className="flex flex-wrap items-center gap-3 pt-2">
                {scrapeResult ? (
                  <button
                    type="button"
                    onClick={handleReturnToPortalResults}
                    className="px-4 py-2 rounded-lg bg-[#1E4D3B] hover:bg-[#163A2C] text-white text-sm font-medium"
                  >
                    Return to Scraped Openings
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={resetToLauncher}
                    className="px-4 py-2 rounded-lg bg-[#1E4D3B] hover:bg-[#163A2C] text-white text-sm font-medium"
                  >
                    Evaluate Another Role
                  </button>
                )}
                <button
                  type="button"
                  onClick={onNavigateToTracker}
                  className="px-4 py-2 rounded-lg border border-[#E6E2DA] hover:bg-[#FAF9F7] text-sm font-medium text-[#1C1917]"
                >
                  View Job Tracker
                </button>
              </div>
            </div>
          )}

          {/* Completed State */}
          {phase === 'completed' && loggedRecord && (
            <div className="bg-[#FFFFFF] border border-[#E6E2DA] rounded-xl p-8 space-y-6">
              <div className="flex items-start gap-3">
                <CheckCircle2 className="h-5 w-5 text-[#15803D] shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <h2 className="text-lg font-bold text-[#1C1917]">
                    Application Submitted &amp; Stored in{' '}
                    {loggedRecord.source === 'notion_live' ? 'Notion' : 'Job Tracker'}
                  </h2>
                  <p className="text-sm text-[#57534E] leading-relaxed">
                    {loggedRecord.source === 'notion_live'
                      ? 'Playwright MCP completed the application package with your tailored ATS PDF, and Notion MCP stored the application row, submitted form answers, and tailored resume bullets in your live Notion database.'
                      : 'Saved to Local Staging with submitted form answers and tailored resume markdown body. Configure NOTION_TOKEN & NOTION_DATABASE_ID in Settings > Secrets for live Notion sync.'}
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 py-4 border-y border-[#E6E2DA] text-xs">
                <div>
                  <div className="text-[#78716C]">Role</div>
                  <div className="font-medium text-[#1C1917] mt-0.5">{loggedRecord.role}</div>
                </div>
                <div>
                  <div className="text-[#78716C]">Match Score</div>
                  <div className="font-mono tabular-nums font-semibold text-[#15803D] mt-0.5">
                    {loggedRecord.matchScore}%
                  </div>
                </div>
                <div>
                  <div className="text-[#78716C]">Status</div>
                  <div className="font-medium text-[#1C1917] mt-0.5">{loggedRecord.status}</div>
                </div>
                {executionResult && (
                  <div>
                    <div className="text-[#78716C]">Fields Submitted</div>
                    <div className="font-mono tabular-nums font-medium text-[#1C1917] mt-0.5">
                      {executionResult.filledFieldsCount} ({executionResult.portalType})
                    </div>
                  </div>
                )}
              </div>

              {executionResult && (
                <div className="p-4 rounded-lg bg-[#FAF9F7] border border-[#E6E2DA] space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-[#1C1917]">
                      Step 6 · Playwright MCP Application Execution
                    </span>
                    <span className="font-mono text-[#1E4D3B]">{executionResult.pdfSavedPath}</span>
                  </div>
                  <ul className="space-y-1.5 text-xs text-[#57534E]">
                    {executionResult.executionSteps.map((step, idx) => (
                      <li key={idx} className="flex items-start gap-2">
                        <CheckCircle2 className="h-3.5 w-3.5 text-[#15803D] shrink-0 mt-0.5" />
                        <span>
                          <span className="font-mono text-[#1C1917]">{step.tool}</span> —{' '}
                          {step.detail}
                        </span>
                      </li>
                    ))}
                  </ul>
                  <p className="text-xs text-[#57534E] leading-relaxed pt-2 border-t border-[#E6E2DA]">
                    {executionResult.submissionNote}
                  </p>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={handleDownloadPdf}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-[#E6E2DA] hover:bg-[#FAF9F7] text-sm font-medium text-[#1C1917]"
                >
                  <Download className="h-4 w-4 text-[#1E4D3B]" />
                  <span>Download Tailored PDF</span>
                </button>
                {getSafeExternalUrl(job.jobUrl) && (
                  <a
                    href={getSafeExternalUrl(job.jobUrl)!}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-[#E6E2DA] hover:bg-[#FAF9F7] text-sm font-medium text-[#1C1917]"
                  >
                    <span>Open Live Portal</span>
                    <ExternalLink className="h-4 w-4 text-[#57534E]" />
                  </a>
                )}
                {getSafeExternalUrl(loggedRecord.notionUrl) && (
                  <a
                    href={getSafeExternalUrl(loggedRecord.notionUrl)!}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-[#E6E2DA] hover:bg-[#FAF9F7] text-sm font-medium text-[#1E4D3B]"
                  >
                    <span>Open Notion Page</span>
                    <ExternalLink className="h-4 w-4" />
                  </a>
                )}
                <button
                  type="button"
                  onClick={onNavigateToTracker}
                  className="px-4 py-2 rounded-lg border border-[#E6E2DA] hover:bg-[#FAF9F7] text-sm font-medium text-[#1C1917]"
                >
                  Open Job Tracker
                </button>
                {scrapeResult ? (
                  <button
                    type="button"
                    onClick={handleReturnToPortalResults}
                    className="px-4 py-2 rounded-lg bg-[#1E4D3B] hover:bg-[#163A2C] text-white text-sm font-medium"
                  >
                    Score Next Scraped Opening
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={resetToLauncher}
                    className="px-4 py-2 rounded-lg bg-[#1E4D3B] hover:bg-[#163A2C] text-white text-sm font-medium"
                  >
                    Start Another Run
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
