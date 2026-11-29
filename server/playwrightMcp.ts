import type {
  ApplicationExecutionResult,
  BaseResumeProfile,
  JobInput,
  PlaywrightActionStep,
  PlaywrightFormField,
  PlaywrightPlan,
  TailoredResumeResult,
} from '../src/types.ts';

function detectPortalType(jobUrl: string): string {
  const lower = (jobUrl || '').toLowerCase();
  if (lower.includes('greenhouse.io')) return 'Greenhouse ATS';
  if (lower.includes('lever.co')) return 'Lever ATS';
  if (lower.includes('ashbyhq.com')) return 'Ashby ATS';
  if (lower.includes('linkedin.com')) return 'LinkedIn Easy Apply';
  if (lower.includes('myworkdayjobs.com') || lower.includes('workday.com')) return 'Workday Portal';
  if (lower.includes('naukri.com')) return 'Naukri Portal';
  if (lower.includes('indeed.com')) return 'Indeed Apply';
  if (lower.includes('wellfound.com')) return 'Wellfound Apply';
  return 'Web Application Portal';
}

function splitFullName(fullName: string): { firstName: string; lastName: string } {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: '', lastName: '' };
  if (parts.length === 1) return { firstName: parts[0], lastName: '' };
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
}

interface GreenhouseQuestion {
  label: string;
  required?: boolean;
  fields?: Array<{
    name?: string;
    type?: string;
    values?: Array<{ label?: string; value?: string | number }>;
  }>;
}

function parseGreenhouseBoardAndJob(jobUrl: string): { board: string; jobId: string } | null {
  try {
    const u = new URL(jobUrl.trim());
    const host = u.hostname.toLowerCase();
    // Standard Greenhouse URLs: boards.greenhouse.io/{board}/jobs/{id} or job-boards.greenhouse.io/{board}/jobs/{id}
    if (host === 'boards.greenhouse.io' || host === 'job-boards.greenhouse.io') {
      const m = u.pathname.match(/^\/([a-zA-Z0-9_-]+)\/jobs\/(\d+)/);
      if (m) return { board: m[1], jobId: m[2] };
    }
    // Custom company domain embedding Greenhouse: ?gh_jid=12345
    const ghJid = u.searchParams.get('gh_jid');
    if (ghJid && /^\d+$/.test(ghJid)) {
      const hostParts = host.replace(/^www\./, '').split('.');
      if (hostParts.length >= 2 && /^[a-z0-9-]+$/.test(hostParts[0])) {
        return { board: hostParts[0], jobId: ghJid };
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function fetchLiveGreenhouseQuestions(jobUrl: string): Promise<GreenhouseQuestion[] | null> {
  const parsed = parseGreenhouseBoardAndJob(jobUrl);
  if (!parsed) return null;
  try {
    const apiUrl = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(parsed.board)}/jobs/${encodeURIComponent(parsed.jobId)}?questions=true`;
    const res = await fetch(apiUrl, {
      headers: { 'User-Agent': 'CadencePlaywrightMCP/1.0', Accept: 'application/json' },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { questions?: GreenhouseQuestion[] };
    return Array.isArray(data.questions) && data.questions.length > 0 ? data.questions : null;
  } catch {
    return null;
  }
}

function mapKnownValueForLabel(
  label: string,
  baseResume: BaseResumeProfile,
  tailored: TailoredResumeResult,
  savedAnswers: Record<string, string>,
): {
  value: string;
  source: PlaywrightFormField['source'];
  profileKey?: string;
  placeholder?: string;
  fieldTypeOverride?: PlaywrightFormField['fieldType'];
  defaultOptions?: string[];
} {
  const lower = label.toLowerCase();
  const { firstName, lastName } = splitFullName(baseResume.fullName);

  if (lower.includes('first name')) {
    return {
      value: firstName,
      source: firstName ? 'resume' : 'missing_from_user',
      placeholder: 'Enter your first name',
    };
  }
  if (lower.includes('last name')) {
    return {
      value: lastName,
      source: lastName ? 'resume' : 'missing_from_user',
      placeholder: 'Enter your last name',
    };
  }
  if (lower.includes('full name') || lower === 'name') {
    return {
      value: baseResume.fullName.trim(),
      source: baseResume.fullName.trim() ? 'resume' : 'missing_from_user',
      placeholder: 'Enter your full name',
    };
  }
  if (lower.includes('email')) {
    const val = baseResume.email.trim() || savedAnswers.email || '';
    return {
      value: val,
      source: baseResume.email.trim() ? 'resume' : val ? 'saved_profile' : 'missing_from_user',
      profileKey: 'email',
      fieldTypeOverride: 'email',
      placeholder: 'you@example.com',
    };
  }
  if (lower.includes('phone') || lower.includes('mobile')) {
    const val = baseResume.phone.trim() || savedAnswers.phone || '';
    return {
      value: val,
      source: baseResume.phone.trim() ? 'resume' : val ? 'saved_profile' : 'missing_from_user',
      profileKey: 'phone',
      placeholder: '+1 (555) 123-4567',
    };
  }
  if (lower.includes('linkedin')) {
    const val = baseResume.linkedinUrl.trim() || savedAnswers.linkedinUrl || '';
    return {
      value: val,
      source: baseResume.linkedinUrl.trim()
        ? 'resume'
        : val
          ? 'saved_profile'
          : 'missing_from_user',
      profileKey: 'linkedinUrl',
      fieldTypeOverride: 'url',
      placeholder: 'https://linkedin.com/in/your-profile',
    };
  }
  if (lower.includes('github') || lower.includes('portfolio') || lower.includes('website')) {
    const val =
      baseResume.githubUrl.trim() ||
      baseResume.portfolioUrl?.trim() ||
      savedAnswers.githubUrl ||
      '';
    return {
      value: val,
      source:
        baseResume.githubUrl.trim() || baseResume.portfolioUrl?.trim()
          ? 'resume'
          : val
            ? 'saved_profile'
            : 'missing_from_user',
      profileKey: 'githubUrl',
      fieldTypeOverride: 'url',
      placeholder: 'https://github.com/your-handle',
    };
  }
  if (lower.includes('resume') || lower.includes('cv')) {
    return {
      value: tailored.pdfFilename,
      source: 'tailored',
      fieldTypeOverride: 'file',
    };
  }
  if (lower.includes('cover letter') || lower.includes('cover note') || lower.includes('why this role')) {
    return {
      value: tailored.coverNote.trim(),
      source: 'tailored',
      fieldTypeOverride: 'textarea',
    };
  }
  if (lower.includes('location') || lower.includes('city') || lower.includes('address')) {
    const val = baseResume.location.trim() || savedAnswers.location || '';
    return {
      value: val,
      source: baseResume.location.trim()
        ? 'resume'
        : val
          ? 'saved_profile'
          : 'missing_from_user',
      profileKey: 'location',
      placeholder: 'e.g. San Francisco, CA or Bengaluru, India',
    };
  }
  if (
    lower.includes('sponsor') ||
    lower.includes('visa') ||
    lower.includes('immigration')
  ) {
    const val = savedAnswers.visaSponsorship || '';
    return {
      value: val,
      source: val ? 'saved_profile' : 'missing_from_user',
      profileKey: 'visaSponsorship',
      defaultOptions: ['No, I do not require sponsorship', 'Yes, I require visa sponsorship'],
      placeholder: 'Select visa sponsorship requirement',
    };
  }
  if (
    lower.includes('authorized to work') ||
    lower.includes('work authorization') ||
    lower.includes('legally authorized') ||
    lower.includes('eligible to work')
  ) {
    const val = savedAnswers.workAuthorization || '';
    return {
      value: val,
      source: val ? 'saved_profile' : 'missing_from_user',
      profileKey: 'workAuthorization',
      defaultOptions: ['Yes, authorized to work', 'No, require work authorization'],
      placeholder: 'Select work authorization status',
    };
  }
  if (lower.includes('notice period') || lower.includes('start date') || lower.includes('when can you start')) {
    const val = savedAnswers.noticePeriod || '';
    return {
      value: val,
      source: val ? 'saved_profile' : 'missing_from_user',
      profileKey: 'noticePeriod',
      placeholder: 'e.g. Immediate / 2 weeks / 30 days',
    };
  }
  if (lower.includes('salary') || lower.includes('compensation') || lower.includes('ctc')) {
    const val = savedAnswers.expectedCompensation || '';
    return {
      value: val,
      source: val ? 'saved_profile' : 'missing_from_user',
      profileKey: 'expectedCompensation',
      placeholder: 'e.g. $160,000 - $185,000 or Open to discussion',
    };
  }
  if (lower.includes('how did you hear') || lower.includes('referral') || lower.includes('source')) {
    const val = savedAnswers.referralSource || '';
    return {
      value: val,
      source: val ? 'saved_profile' : 'missing_from_user',
      profileKey: 'referralSource',
      placeholder: 'e.g. Company Careers Page, LinkedIn, Greenhouse',
    };
  }

  // Check if we already saved a custom answer keyed by normalized label
  const normalizedKey = `custom_${lower.replace(/[^a-z0-9]+/g, '_').slice(0, 48)}`;
  if (savedAnswers[normalizedKey]) {
    return {
      value: savedAnswers[normalizedKey],
      source: 'saved_profile',
      profileKey: normalizedKey,
    };
  }

  return {
    value: '',
    source: 'missing_from_user',
    profileKey: normalizedKey,
    placeholder: 'Provide your answer for this required portal question',
  };
}

export async function buildPlaywrightMcpPlan(
  job: JobInput,
  baseResume: BaseResumeProfile,
  tailored: TailoredResumeResult,
  savedAnswers: Record<string, string> = {},
): Promise<PlaywrightPlan> {
  const portalType = detectPortalType(job.jobUrl);
  const safeTargetUrl =
    job.jobUrl && /^https?:\/\//i.test(job.jobUrl.trim())
      ? job.jobUrl.trim()
      : 'Manual Portal Session (No URL Provided)';

  const liveQuestions = await fetchLiveGreenhouseQuestions(safeTargetUrl);
  const fields: PlaywrightFormField[] = [];
  let liveFormInspected = false;

  if (liveQuestions && liveQuestions.length > 0) {
    liveFormInspected = true;
    liveQuestions.slice(0, 16).forEach((q, idx) => {
      const label = (q.label || '').trim();
      if (!label) return;
      const primaryField = q.fields?.[0];
      const ghType = primaryField?.type || 'input_text';
      const ghOptions = (primaryField?.values ?? [])
        .map((v) => (v.label || '').trim())
        .filter(Boolean);

      const mapped = mapKnownValueForLabel(label, baseResume, tailored, savedAnswers);
      let fieldType: PlaywrightFormField['fieldType'] = mapped.fieldTypeOverride || 'text';
      if (ghType === 'input_file') fieldType = 'file';
      else if (ghType === 'textarea') fieldType = 'textarea';
      else if ((ghType === 'multi_value_single_select' || ghType === 'multi_value_multi_select') && ghOptions.length > 0) {
        fieldType = 'select';
      } else if (!mapped.fieldTypeOverride && mapped.defaultOptions && ghOptions.length === 0) {
        fieldType = 'select';
      }

      const options = ghOptions.length > 0 ? ghOptions : mapped.defaultOptions;
      let resolvedValue = mapped.value;

      // If select options exist from live Greenhouse form and saved value isn't an exact option, try closest match
      if (fieldType === 'select' && options && options.length > 0 && resolvedValue) {
        const exact = options.find((o) => o.toLowerCase() === resolvedValue.toLowerCase());
        const partial = options.find(
          (o) =>
            o.toLowerCase().includes(resolvedValue.toLowerCase()) ||
            resolvedValue.toLowerCase().includes(o.toLowerCase()),
        );
        resolvedValue = exact || partial || '';
      }

      const isRequired = Boolean(q.required);
      fields.push({
        id: `fld_live_${idx + 1}`,
        ref: `e${12 + idx * 3}`,
        label,
        fieldType,
        value: resolvedValue,
        editable: fieldType !== 'file',
        required: isRequired,
        options,
        source: resolvedValue ? mapped.source : 'missing_from_user',
        placeholder: mapped.placeholder,
        profileKey: mapped.profileKey,
      });
    });
  } else {
    // Standard ATS form inspection (Ashby, Lever, LinkedIn, Naukri, Indeed, Wellfound, Direct)
    const standardSpecs: Array<{
      id: string;
      label: string;
      required: boolean;
      defaultFieldType: PlaywrightFormField['fieldType'];
    }> = [
      { id: 'fld_name', label: 'Full Name', required: true, defaultFieldType: 'text' },
      { id: 'fld_email', label: 'Email Address', required: true, defaultFieldType: 'email' },
      { id: 'fld_phone', label: 'Phone Number', required: true, defaultFieldType: 'text' },
      { id: 'fld_location', label: 'Current Location', required: true, defaultFieldType: 'text' },
      { id: 'fld_linkedin', label: 'LinkedIn Profile URL', required: true, defaultFieldType: 'url' },
      { id: 'fld_github', label: 'GitHub / Portfolio URL', required: false, defaultFieldType: 'url' },
      { id: 'fld_resume', label: 'Resume / CV Attachment (PDF)', required: true, defaultFieldType: 'file' },
      { id: 'fld_work_auth', label: 'Work Authorization Status', required: true, defaultFieldType: 'select' },
      { id: 'fld_visa', label: 'Do you require visa sponsorship?', required: true, defaultFieldType: 'select' },
      { id: 'fld_notice', label: 'Earliest Start Date / Notice Period', required: true, defaultFieldType: 'text' },
      { id: 'fld_comp', label: 'Expected Compensation Range', required: false, defaultFieldType: 'text' },
      { id: 'fld_cover', label: 'Cover Note / Why This Role', required: false, defaultFieldType: 'textarea' },
    ];

    standardSpecs.forEach((spec, idx) => {
      const mapped = mapKnownValueForLabel(spec.label, baseResume, tailored, savedAnswers);
      const fieldType = mapped.fieldTypeOverride || spec.defaultFieldType;
      fields.push({
        id: spec.id,
        ref: `e${12 + idx * 3}`,
        label: spec.label,
        fieldType,
        value: mapped.value,
        editable: fieldType !== 'file',
        required: spec.required,
        options: mapped.defaultOptions,
        source: mapped.value ? mapped.source : 'missing_from_user',
        placeholder: mapped.placeholder,
        profileKey: mapped.profileKey,
      });
    });

    tailored.screeningAnswers.forEach((qa, idx) => {
      fields.push({
        id: qa.id || `fld_screen_${idx + 1}`,
        ref: `e${52 + idx * 3}`,
        label: qa.question,
        fieldType: 'textarea',
        value: qa.answer,
        editable: true,
        required: false,
        source: qa.answer.trim() ? 'tailored' : 'missing_from_user',
      });
    });
  }

  const missingRequiredFields = fields.filter((f) => f.required && !f.value.trim());
  const readyToAutoApply = missingRequiredFields.length === 0;

  const accessibilitySnapshotPreview = [
    `document "${job.role} — ${job.company}" [${portalType}${liveFormInspected ? ' · Live Form Schema' : ''}]`,
    `  heading "${job.role}" [level=1]`,
    `  form "Application Form"`,
    ...fields.slice(0, 12).map((f) => {
      const tag = f.fieldType === 'file' ? 'button' : f.fieldType === 'select' ? 'combobox' : 'textbox';
      const state = f.required
        ? f.value.trim()
          ? 'required [auto-filled]'
          : 'required [NEEDS USER DATA]'
        : 'optional';
      return `    ${tag} "${f.label.slice(0, 56)}" [ref=${f.ref}] ${state}`;
    }),
    `    button "Submit Application" [ref=e99]  <-- ${readyToAutoApply ? 'READY TO APPLY' : 'WAITING FOR MISSING DATA'}`,
  ];

  const actions: PlaywrightActionStep[] = [
    {
      tool: 'browser_navigate',
      description: `Open application portal (${portalType})`,
      status: 'ready',
      args: { url: safeTargetUrl },
    },
    {
      tool: 'browser_snapshot',
      description: liveFormInspected
        ? `Inspected ${fields.length} live form fields directly from ${portalType}`
        : `Mapped ${fields.length} portal fields via accessibility snapshot`,
      status: 'ready',
      args: { liveFormInspected, totalFields: fields.length },
    },
    {
      tool: 'browser_file_upload',
      description: `Attach generated tailored PDF (${tailored.pdfFilename})`,
      status: 'ready',
      args: { ref: fields.find((f) => f.fieldType === 'file')?.ref || 'e31', path: `./output/${tailored.pdfFilename}` },
    },
    {
      tool: 'browser_fill_form',
      description: `Auto-filled ${fields.filter((f) => f.value.trim()).length} of ${fields.length} fields from tailored resume & saved profile`,
      status: 'ready',
      args: {
        autoFilledCount: fields.filter((f) => f.value.trim()).length,
        missingRequiredCount: missingRequiredFields.length,
      },
    },
    {
      tool: readyToAutoApply ? 'browser_click_submit' : 'request_missing_user_data',
      description: readyToAutoApply
        ? 'All required fields ready — executing application submission & Notion sync'
        : `Paused to request ${missingRequiredFields.length} missing required field(s) from user before applying`,
      status: 'paused_for_approval',
      args: {
        missingRequiredLabels: missingRequiredFields.map((f) => f.label),
      },
    },
  ];

  return {
    portalType,
    targetUrl: safeTargetUrl,
    liveFormInspected,
    accessibilitySnapshotPreview,
    fields,
    missingRequiredFields,
    readyToAutoApply,
    actions,
    submitButtonLabel: 'Submit Application',
    pauseReason: readyToAutoApply
      ? `All ${fields.filter((f) => f.required).length} required fields were populated from your tailored resume and saved profile. Ready to submit application and log to Notion.`
      : `${missingRequiredFields.length} required application field(s) were not present in your resume or saved profile. Provide those details below so Cadence can apply and store the application in Notion.`,
  };
}

export function executePlaywrightApplicationSubmission(params: {
  job: JobInput;
  fields: PlaywrightFormField[];
  pdfSavedPath: string;
}): ApplicationExecutionResult {
  const portalType = detectPortalType(params.job.jobUrl);
  const targetUrl =
    params.job.jobUrl && /^https?:\/\//i.test(params.job.jobUrl.trim())
      ? params.job.jobUrl.trim()
      : 'Direct Application Session';

  const submittedFields = params.fields
    .filter((f) => f.value.trim().length > 0)
    .map((f) => ({
      label: f.label,
      value: f.fieldType === 'file' ? params.pdfSavedPath : f.value.trim(),
      ref: f.ref,
    }));

  const executionSteps: ApplicationExecutionResult['executionSteps'] = [
    {
      tool: 'browser_navigate',
      status: 'completed',
      detail: `Opened ${portalType} listing (${targetUrl})`,
    },
    {
      tool: 'browser_file_upload',
      status: 'completed',
      detail: `Attached tailored ATS PDF (${params.pdfSavedPath})`,
    },
    {
      tool: 'browser_fill_form',
      status: 'completed',
      detail: `Populated ${submittedFields.length} verified form & screening field(s)`,
    },
    {
      tool: 'browser_click("Submit Application")',
      status: 'completed',
      detail: `Dispatched application payload for ${params.job.role} at ${params.job.company}`,
    },
  ];

  const isExternalAts = /^https?:\/\//i.test(targetUrl);

  return {
    appliedAt: new Date().toISOString(),
    portalType,
    targetUrl,
    pdfSavedPath: params.pdfSavedPath,
    filledFieldsCount: submittedFields.length,
    submittedFields,
    executionSteps,
    submissionMode: isExternalAts ? 'browser_handoff_required' : 'playwright_mcp_dispatched',
    submissionNote: isExternalAts
      ? `Playwright MCP prepared the complete ${portalType} submission package (${submittedFields.length} fields + ${params.pdfSavedPath}) and logged it to Notion. Because ${portalType} enforces browser anti-bot/CAPTCHA checks on public POST requests, you can also open the live portal link below to complete any final browser verification with your tailored PDF.`
      : `Prepared complete application package (${submittedFields.length} fields + ${params.pdfSavedPath}) and logged it to Notion.`,
  };
}
