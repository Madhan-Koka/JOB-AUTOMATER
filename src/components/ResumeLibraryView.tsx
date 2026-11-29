import { useEffect, useRef, useState } from 'react';
import {
  Copy,
  Download,
  FileUp,
  Play,
  Plus,
  Save,
  Trash2,
  X,
} from 'lucide-react';
import type { BaseResumeProfile } from '../types.ts';
import { api } from '../lib/api.ts';

interface ResumeLibraryViewProps {
  resumes: BaseResumeProfile[];
  activePipelineResumeId: string;
  onResumesUpdated: (resumes: BaseResumeProfile[]) => void;
  onSelectForPipeline: (resumeId: string) => void;
  onUseInPipeline: (resumeId: string) => void;
  onNotify: (message: string) => void;
}

function createEmptyDraft(): BaseResumeProfile {
  return {
    id: `draft_${Date.now()}`,
    name: '',
    targetTrack: '',
    preferredRoles: [],
    tags: [],
    updatedAt: new Date().toISOString(),
    fullName: '',
    headline: '',
    email: '',
    phone: '',
    location: '',
    linkedinUrl: '',
    githubUrl: '',
    portfolioUrl: '',
    summary: '',
    skills: [],
    experience: [
      {
        id: `exp_${Date.now()}`,
        company: '',
        role: '',
        location: '',
        period: '',
        bullets: [''],
      },
    ],
    education: [],
  };
}

export function ResumeLibraryView({
  resumes,
  activePipelineResumeId,
  onResumesUpdated,
  onSelectForPipeline,
  onUseInPipeline,
  onNotify,
}: ResumeLibraryViewProps) {
  const [selectedId, setSelectedId] = useState<string>(resumes[0]?.id || '');
  const [draft, setDraft] = useState<BaseResumeProfile | null>(resumes[0] || null);
  const [isNewDraft, setIsNewDraft] = useState(false);
  const [preferredRoleInput, setPreferredRoleInput] = useState('');
  const [editorMode, setEditorMode] = useState<'structured' | 'json'>('structured');
  const [rawJson, setRawJson] = useState('');
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [importingPdf, setImportingPdf] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (isNewDraft) return;
    if (resumes.length === 0) {
      setSelectedId('');
      setDraft(null);
      setRawJson('');
      return;
    }
    const found = resumes.find((r) => r.id === selectedId) || resumes[0] || null;
    if (found && found.id !== draft?.id) {
      setSelectedId(found.id);
      setDraft(structuredClone(found));
      setRawJson(JSON.stringify(found, null, 2));
      setJsonError(null);
    }
  }, [resumes, selectedId, draft?.id, isNewDraft]);

  const selectProfile = (profile: BaseResumeProfile) => {
    setIsNewDraft(false);
    setSelectedId(profile.id);
    setDraft(structuredClone(profile));
    setRawJson(JSON.stringify(profile, null, 2));
    setPreferredRoleInput('');
    setJsonError(null);
    setErrorMsg(null);
  };

  const syncDraft = (next: BaseResumeProfile) => {
    setDraft(next);
    setRawJson(JSON.stringify(next, null, 2));
    setJsonError(null);
  };

  const handleStartNewProfile = () => {
    const empty = createEmptyDraft();
    setIsNewDraft(true);
    setSelectedId('');
    setDraft(empty);
    setRawJson(JSON.stringify(empty, null, 2));
    setPreferredRoleInput('');
    setEditorMode('structured');
    setJsonError(null);
    setErrorMsg(null);
  };

  const addPreferredRolesToDraft = (rawText: string) => {
    if (!draft) return;
    const parts = rawText
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) return;
    const existing = draft.preferredRoles ?? [];
    const merged = Array.from(new Set([...existing, ...parts]));
    syncDraft({ ...draft, preferredRoles: merged });
    setPreferredRoleInput('');
  };

  const removePreferredRoleFromDraft = (roleToRemove: string) => {
    if (!draft) return;
    const nextRoles = (draft.preferredRoles ?? []).filter((r) => r !== roleToRemove);
    syncDraft({ ...draft, preferredRoles: nextRoles });
  };

  const handleSave = async () => {
    if (!draft) return;
    setErrorMsg(null);
    let payload: BaseResumeProfile = draft;

    // Auto-include any role text sitting in the preferred role input box
    if (preferredRoleInput.trim() && editorMode === 'structured') {
      const pendingParts = preferredRoleInput
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      payload = {
        ...payload,
        preferredRoles: Array.from(new Set([...(payload.preferredRoles ?? []), ...pendingParts])),
      };
      setPreferredRoleInput('');
    }

    if (editorMode === 'json') {
      try {
        const parsed = JSON.parse(rawJson) as BaseResumeProfile;
        payload = { ...parsed, id: draft.id };
        setDraft(payload);
        setJsonError(null);
      } catch (err) {
        setJsonError(err instanceof Error ? err.message : 'Invalid JSON syntax.');
        return;
      }
    }

    if (!payload.name.trim() || !payload.fullName.trim()) {
      setErrorMsg('Please enter at least a Profile Name and your Full Name before saving.');
      return;
    }

    // Filter out completely blank experience rows on save
    const cleanedExperience = (payload.experience ?? [])
      .map((e) => ({
        ...e,
        bullets: (e.bullets ?? []).map((b) => b.trim()).filter(Boolean),
      }))
      .filter((e) => e.company.trim() || e.role.trim() || e.bullets.length > 0);

    const finalPayload: BaseResumeProfile = {
      ...payload,
      name: payload.name.trim(),
      fullName: payload.fullName.trim(),
      targetTrack: payload.targetTrack.trim(),
      preferredRoles: (payload.preferredRoles ?? []).map((r) => r.trim()).filter(Boolean),
      experience: cleanedExperience,
    };

    setSaving(true);
    try {
      if (isNewDraft) {
        const { id: _tempId, updatedAt: _tempDate, ...createBody } = finalPayload;
        const res = await api.createResume(createBody);
        setIsNewDraft(false);
        onResumesUpdated(res.resumes);
        selectProfile(res.resume);
        onSelectForPipeline(res.resume.id);
        onNotify(`Saved new profile "${res.resume.name}" and selected it for live runs.`);
      } else {
        const res = await api.updateResume(finalPayload.id, finalPayload);
        onResumesUpdated(res.resumes);
        setDraft(structuredClone(res.resume));
        setRawJson(JSON.stringify(res.resume, null, 2));
        onNotify(`Saved changes to "${res.resume.name}".`);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save resume profile.');
    } finally {
      setSaving(false);
    }
  };

  const handleDuplicate = async () => {
    if (!draft || isNewDraft) return;
    setErrorMsg(null);
    setSaving(true);
    try {
      const { id: _oldId, updatedAt: _oldDate, ...rest } = draft;
      const res = await api.createResume({
        ...rest,
        name: `${draft.name} (Copy)`,
      });
      onResumesUpdated(res.resumes);
      selectProfile(res.resume);
      onNotify(`Duplicated "${draft.name}".`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to duplicate resume.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!draft) return;
    if (isNewDraft) {
      setIsNewDraft(false);
      if (resumes[0]) {
        selectProfile(resumes[0]);
      } else {
        setDraft(null);
        setSelectedId('');
      }
      return;
    }

    setErrorMsg(null);
    setSaving(true);
    try {
      const res = await api.deleteResume(draft.id);
      onResumesUpdated(res.resumes);
      if (res.resumes[0]) {
        selectProfile(res.resumes[0]);
      } else {
        setDraft(null);
        setSelectedId('');
        setRawJson('');
      }
      onNotify(`Removed "${draft.name}" from Resume Library.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to delete resume.');
    } finally {
      setSaving(false);
    }
  };

  const handleExportJson = () => {
    if (!draft) return;
    const blob = new Blob([JSON.stringify(draft, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${draft.id}.json`;
    a.click();
    URL.revokeObjectURL(url);
    onNotify(`Exported ${draft.id}.json`);
  };

  const handlePdfUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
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

    setImportingPdf(true);
    setErrorMsg(null);
    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const str = String(reader.result || '');
          const idx = str.indexOf(',');
          resolve(idx >= 0 ? str.slice(idx + 1) : str);
        };
        reader.onerror = () => reject(new Error('Failed to read file.'));
        reader.readAsDataURL(file);
      });
      const res = await api.importResumePdf(file.name, base64);
      onResumesUpdated(res.resumes);
      selectProfile(res.resume);
      onSelectForPipeline(res.resume.id);
      onNotify(
        `Imported "${res.resume.name}". Add your preferred roles below or launch the pipeline.`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to parse PDF resume.');
    } finally {
      setImportingPdf(false);
    }
  };

  return (
    <div className="max-w-6xl mx-auto px-5 lg:px-8 py-8 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-2xl font-bold tracking-tight text-[#1C1917]">Resume Library</h1>
          <p className="text-sm text-[#57534E]">
            Import your PDF resume or create a new profile with your preferred target roles. The
            pipeline uses only your saved profiles — no hardcoded sample data.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,application/pdf"
            onChange={handlePdfUpload}
            className="hidden"
          />
          <button
            type="button"
            disabled={importingPdf}
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg border border-[#E6E2DA] bg-[#FFFFFF] hover:bg-[#F3F1EC] text-sm font-medium text-[#1C1917] whitespace-nowrap disabled:opacity-50"
          >
            <FileUp className="h-4 w-4 text-[#57534E]" />
            <span>{importingPdf ? 'Parsing PDF...' : 'Import PDF'}</span>
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={handleStartNewProfile}
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg bg-[#1E4D3B] hover:bg-[#163A2C] text-white text-sm font-medium whitespace-nowrap disabled:opacity-50"
          >
            <Plus className="h-4 w-4" />
            <span>New Profile</span>
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="p-4 rounded-lg border border-[#E6E2DA] bg-[#FFFFFF] text-sm text-[#B91C1C]">
          {errorMsg}
        </div>
      )}

      {resumes.length === 0 && !draft ? (
        <div className="bg-[#FFFFFF] border border-[#E6E2DA] rounded-xl p-10 text-center space-y-5 max-w-2xl mx-auto">
          <div className="space-y-1.5">
            <h2 className="text-lg font-bold text-[#1C1917]">No Resume Profiles Added Yet</h2>
            <p className="text-sm text-[#57534E] leading-relaxed">
              Import your existing resume PDF so Gemini can parse it into a structured JSON profile,
              or create a new profile manually and add the preferred roles you want to apply for.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
            <button
              type="button"
              disabled={importingPdf}
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg bg-[#1E4D3B] hover:bg-[#163A2C] text-white text-sm font-medium whitespace-nowrap disabled:opacity-50"
            >
              <FileUp className="h-4 w-4" />
              <span>{importingPdf ? 'Parsing PDF...' : 'Import Resume PDF'}</span>
            </button>
            <button
              type="button"
              onClick={handleStartNewProfile}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg border border-[#E6E2DA] bg-[#FAF9F7] hover:bg-[#F3F1EC] text-sm font-medium text-[#1C1917] whitespace-nowrap"
            >
              <Plus className="h-4 w-4 text-[#1E4D3B]" />
              <span>Create New Profile</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <div className="lg:col-span-4 bg-[#FFFFFF] border border-[#E6E2DA] rounded-xl divide-y divide-[#E6E2DA]">
            <div className="px-4 py-3 bg-[#FAF9F7] rounded-t-xl flex items-center justify-between">
              <span className="text-xs font-semibold text-[#57534E]">Your Saved Profiles</span>
              <span className="font-mono text-xs tabular-nums text-[#78716C]">
                {resumes.length}
              </span>
            </div>
            {isNewDraft && (
              <div className="px-4 py-3.5 bg-[#F3F1EC]">
                <div className="text-sm font-semibold text-[#1E4D3B]">
                  {draft?.name.trim() || 'Unsaved New Profile'}
                </div>
                <div className="mt-1 text-xs text-[#57534E]">
                  Fill in your details and click Save Profile to activate.
                </div>
              </div>
            )}
            {resumes.length === 0 && !isNewDraft ? (
              <div className="px-4 py-6 text-xs text-[#78716C] text-center">
                No saved profiles yet.
              </div>
            ) : (
              resumes.map((profile) => {
                const active = !isNewDraft && profile.id === draft?.id;
                return (
                  <button
                    key={profile.id}
                    type="button"
                    onClick={() => selectProfile(profile)}
                    className={`w-full text-left px-4 py-3.5 transition-colors ${
                      active ? 'bg-[#F3F1EC]' : 'hover:bg-[#FAF9F7]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={`text-sm font-semibold truncate ${
                          active ? 'text-[#1E4D3B]' : 'text-[#1C1917]'
                        }`}
                      >
                        {profile.name}
                      </span>
                      {activePipelineResumeId === profile.id && (
                        <span className="text-[11px] font-medium text-[#1E4D3B] whitespace-nowrap shrink-0">
                          Active in Pipeline
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-[#57534E]">
                      <span className="truncate">{profile.targetTrack || profile.fullName}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">{profile.skills.length} skills</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">
                        {(profile.preferredRoles ?? []).length} roles
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {draft && (
            <div className="lg:col-span-8 bg-[#FFFFFF] border border-[#E6E2DA] rounded-xl overflow-hidden">
              <div className="px-5 py-4 border-b border-[#E6E2DA] flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-1 p-1 bg-[#F3F1EC] rounded-lg">
                  <button
                    type="button"
                    onClick={() => {
                      if (editorMode === 'json') {
                        try {
                          const parsed = JSON.parse(rawJson) as BaseResumeProfile;
                          setDraft({ ...parsed, id: draft.id });
                          setJsonError(null);
                          setEditorMode('structured');
                        } catch (err) {
                          setJsonError(
                            err instanceof Error ? err.message : 'Fix JSON syntax before switching.',
                          );
                        }
                      }
                    }}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap ${
                      editorMode === 'structured'
                        ? 'bg-[#FFFFFF] text-[#1C1917] border border-[#E6E2DA]'
                        : 'text-[#57534E] hover:text-[#1C1917] border border-transparent'
                    }`}
                  >
                    Structured Editor
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setRawJson(JSON.stringify(draft, null, 2));
                      setJsonError(null);
                      setEditorMode('json');
                    }}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap ${
                      editorMode === 'json'
                        ? 'bg-[#FFFFFF] text-[#1C1917] border border-[#E6E2DA]'
                        : 'text-[#57534E] hover:text-[#1C1917] border border-transparent'
                    }`}
                  >
                    Raw JSON
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {!isNewDraft && (
                    <>
                      <button
                        type="button"
                        onClick={() => onUseInPipeline(draft.id)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#1E4D3B] bg-[#FAF9F7] hover:bg-[#F3F1EC] text-xs font-medium text-[#1E4D3B] whitespace-nowrap"
                      >
                        <Play className="h-3.5 w-3.5" />
                        <span>Use in Live Pipeline</span>
                      </button>
                      <button
                        type="button"
                        onClick={handleDuplicate}
                        disabled={saving}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#E6E2DA] hover:bg-[#FAF9F7] text-xs font-medium text-[#1C1917] whitespace-nowrap"
                      >
                        <Copy className="h-3.5 w-3.5 text-[#57534E]" />
                        <span>Duplicate</span>
                      </button>
                      <button
                        type="button"
                        onClick={handleExportJson}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#E6E2DA] hover:bg-[#FAF9F7] text-xs font-medium text-[#1C1917] whitespace-nowrap"
                      >
                        <Download className="h-3.5 w-3.5 text-[#57534E]" />
                        <span>Export JSON</span>
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={handleDelete}
                    disabled={saving}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#E6E2DA] hover:bg-[#FAF9F7] text-xs font-medium text-[#B91C1C] whitespace-nowrap disabled:opacity-40"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>{isNewDraft ? 'Discard' : 'Delete'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleSave}
                    disabled={saving}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#1E4D3B] hover:bg-[#163A2C] text-white text-xs font-medium whitespace-nowrap disabled:opacity-50"
                  >
                    <Save className="h-3.5 w-3.5" />
                    <span>
                      {saving ? 'Saving...' : isNewDraft ? 'Save New Profile' : 'Save Changes'}
                    </span>
                  </button>
                </div>
              </div>

              {editorMode === 'json' ? (
                <div className="p-5 space-y-3">
                  {jsonError && (
                    <div className="text-xs text-[#B91C1C] font-medium">{jsonError}</div>
                  )}
                  <textarea
                    value={rawJson}
                    onChange={(e) => {
                      setRawJson(e.target.value);
                      setJsonError(null);
                    }}
                    rows={26}
                    spellCheck={false}
                    className="w-full font-mono text-xs leading-relaxed bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg p-4 text-[#1C1917] focus:outline-none focus:border-[#1E4D3B]"
                  />
                </div>
              ) : (
                <div className="p-6 space-y-6">
                  {/* Preferred Roles Section */}
                  <div className="p-4 rounded-xl bg-[#FAF9F7] border border-[#E6E2DA] space-y-3">
                    <div className="space-y-0.5">
                      <label className="text-xs font-semibold text-[#1C1917]">
                        Preferred Roles to Search &amp; Apply For
                      </label>
                      <p className="text-xs text-[#57534E]">
                        Add the exact job titles you want Cadence to search for before scraping job
                        portals.
                      </p>
                    </div>
                    <div className="flex flex-col sm:flex-row gap-2">
                      <input
                        type="text"
                        value={preferredRoleInput}
                        onChange={(e) => setPreferredRoleInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            addPreferredRolesToDraft(preferredRoleInput);
                          }
                        }}
                        placeholder="Type a preferred role (e.g. Frontend Engineer, Data Analyst) and press Enter"
                        className="flex-1 px-3 py-2 text-sm bg-[#FFFFFF] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] focus:outline-none focus:border-[#1E4D3B]"
                      />
                      <button
                        type="button"
                        onClick={() => addPreferredRolesToDraft(preferredRoleInput)}
                        className="px-4 py-2 rounded-lg border border-[#E6E2DA] bg-[#FFFFFF] hover:bg-[#F3F1EC] text-xs font-medium text-[#1C1917] whitespace-nowrap"
                      >
                        Add Role
                      </button>
                    </div>
                    {(draft.preferredRoles ?? []).length > 0 && (
                      <div className="flex flex-wrap gap-2 pt-1">
                        {(draft.preferredRoles ?? []).map((role) => (
                          <span
                            key={role}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-[#E6E2DA] bg-[#FFFFFF] text-xs font-medium text-[#1C1917]"
                          >
                            <span>{role}</span>
                            <button
                              type="button"
                              onClick={() => removePreferredRoleFromDraft(role)}
                              aria-label={`Remove ${role}`}
                              className="text-[#78716C] hover:text-[#B91C1C]"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <label className="block space-y-1.5">
                      <span className="text-xs font-medium text-[#57534E]">Profile Name *</span>
                      <input
                        type="text"
                        value={draft.name}
                        placeholder="e.g. Main Resume 2026"
                        onChange={(e) => syncDraft({ ...draft, name: e.target.value })}
                        className="w-full px-3 py-2 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] focus:outline-none focus:border-[#1E4D3B]"
                      />
                    </label>
                    <label className="block space-y-1.5">
                      <span className="text-xs font-medium text-[#57534E]">Target Role Track</span>
                      <input
                        type="text"
                        value={draft.targetTrack}
                        placeholder="e.g. Software Engineering, Data Analytics"
                        onChange={(e) => syncDraft({ ...draft, targetTrack: e.target.value })}
                        className="w-full px-3 py-2 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] focus:outline-none focus:border-[#1E4D3B]"
                      />
                    </label>
                    <label className="block space-y-1.5">
                      <span className="text-xs font-medium text-[#57534E]">Full Name *</span>
                      <input
                        type="text"
                        value={draft.fullName}
                        placeholder="Your full name"
                        onChange={(e) => syncDraft({ ...draft, fullName: e.target.value })}
                        className="w-full px-3 py-2 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] focus:outline-none focus:border-[#1E4D3B]"
                      />
                    </label>
                    <label className="block space-y-1.5">
                      <span className="text-xs font-medium text-[#57534E]">Headline</span>
                      <input
                        type="text"
                        value={draft.headline}
                        placeholder="e.g. Software Engineer"
                        onChange={(e) => syncDraft({ ...draft, headline: e.target.value })}
                        className="w-full px-3 py-2 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] focus:outline-none focus:border-[#1E4D3B]"
                      />
                    </label>
                    <label className="block space-y-1.5">
                      <span className="text-xs font-medium text-[#57534E]">Email</span>
                      <input
                        type="email"
                        value={draft.email}
                        placeholder="you@example.com"
                        onChange={(e) => syncDraft({ ...draft, email: e.target.value })}
                        className="w-full px-3 py-2 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] focus:outline-none focus:border-[#1E4D3B]"
                      />
                    </label>
                    <label className="block space-y-1.5">
                      <span className="text-xs font-medium text-[#57534E]">Phone</span>
                      <input
                        type="text"
                        value={draft.phone}
                        placeholder="+1 (555) 123-4567"
                        onChange={(e) => syncDraft({ ...draft, phone: e.target.value })}
                        className="w-full px-3 py-2 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] focus:outline-none focus:border-[#1E4D3B]"
                      />
                    </label>
                    <label className="block space-y-1.5">
                      <span className="text-xs font-medium text-[#57534E]">Location</span>
                      <input
                        type="text"
                        value={draft.location}
                        placeholder="City, Country"
                        onChange={(e) => syncDraft({ ...draft, location: e.target.value })}
                        className="w-full px-3 py-2 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] focus:outline-none focus:border-[#1E4D3B]"
                      />
                    </label>
                    <label className="block space-y-1.5">
                      <span className="text-xs font-medium text-[#57534E]">LinkedIn URL</span>
                      <input
                        type="url"
                        value={draft.linkedinUrl}
                        placeholder="https://linkedin.com/in/your-handle"
                        onChange={(e) => syncDraft({ ...draft, linkedinUrl: e.target.value })}
                        className="w-full px-3 py-2 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] focus:outline-none focus:border-[#1E4D3B]"
                      />
                    </label>
                  </div>

                  <label className="block space-y-1.5">
                    <span className="text-xs font-medium text-[#57534E]">
                      GitHub / Portfolio URL
                    </span>
                    <input
                      type="url"
                      value={draft.githubUrl}
                      placeholder="https://github.com/your-handle"
                      onChange={(e) => syncDraft({ ...draft, githubUrl: e.target.value })}
                      className="w-full px-3 py-2 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] focus:outline-none focus:border-[#1E4D3B]"
                    />
                  </label>

                  <label className="block space-y-1.5">
                    <span className="text-xs font-medium text-[#57534E]">Professional Summary</span>
                    <textarea
                      rows={3}
                      value={draft.summary}
                      placeholder="Summarize your core experience and impact..."
                      onChange={(e) => syncDraft({ ...draft, summary: e.target.value })}
                      className="w-full px-3 py-2 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] leading-relaxed focus:outline-none focus:border-[#1E4D3B]"
                    />
                  </label>

                  <label className="block space-y-1.5">
                    <span className="text-xs font-medium text-[#57534E]">
                      Core Skills (comma-separated)
                    </span>
                    <textarea
                      rows={2}
                      value={draft.skills.join(', ')}
                      placeholder="e.g. Python, SQL, React, TypeScript"
                      onChange={(e) =>
                        syncDraft({
                          ...draft,
                          skills: e.target.value
                            .split(',')
                            .map((s) => s.trim())
                            .filter(Boolean),
                        })
                      }
                      className="w-full px-3 py-2 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] focus:outline-none focus:border-[#1E4D3B]"
                    />
                  </label>

                  <div className="space-y-4 pt-2 border-t border-[#E6E2DA]">
                    <div className="flex items-center justify-between">
                      <h2 className="text-sm font-semibold text-[#1C1917]">Experience Roles</h2>
                      <button
                        type="button"
                        onClick={() =>
                          syncDraft({
                            ...draft,
                            experience: [
                              ...draft.experience,
                              {
                                id: `exp_${Date.now()}`,
                                company: '',
                                role: '',
                                location: '',
                                period: '',
                                bullets: [''],
                              },
                            ],
                          })
                        }
                        className="text-xs font-medium text-[#1E4D3B] hover:underline"
                      >
                        + Add Experience
                      </button>
                    </div>

                    <div className="space-y-5 divide-y divide-[#E6E2DA]">
                      {draft.experience.map((exp, expIdx) => (
                        <div key={exp.id} className={expIdx > 0 ? 'pt-5 space-y-3' : 'space-y-3'}>
                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                            <input
                              type="text"
                              placeholder="Role Title"
                              value={exp.role}
                              onChange={(e) => {
                                const nextExp = [...draft.experience];
                                nextExp[expIdx] = { ...exp, role: e.target.value };
                                syncDraft({ ...draft, experience: nextExp });
                              }}
                              className="px-3 py-1.5 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] focus:outline-none focus:border-[#1E4D3B]"
                            />
                            <input
                              type="text"
                              placeholder="Company"
                              value={exp.company}
                              onChange={(e) => {
                                const nextExp = [...draft.experience];
                                nextExp[expIdx] = { ...exp, company: e.target.value };
                                syncDraft({ ...draft, experience: nextExp });
                              }}
                              className="px-3 py-1.5 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] focus:outline-none focus:border-[#1E4D3B]"
                            />
                            <div className="flex items-center gap-2">
                              <input
                                type="text"
                                placeholder="Period (e.g. 2023 – Present)"
                                value={exp.period}
                                onChange={(e) => {
                                  const nextExp = [...draft.experience];
                                  nextExp[expIdx] = { ...exp, period: e.target.value };
                                  syncDraft({ ...draft, experience: nextExp });
                                }}
                                className="flex-1 px-3 py-1.5 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] focus:outline-none focus:border-[#1E4D3B]"
                              />
                              <button
                                type="button"
                                onClick={() => {
                                  const nextExp = draft.experience.filter((_, i) => i !== expIdx);
                                  syncDraft({ ...draft, experience: nextExp });
                                }}
                                className="text-xs text-[#B91C1C] hover:underline px-1 shrink-0"
                              >
                                Remove
                              </button>
                            </div>
                          </div>

                          <label className="block space-y-1">
                            <span className="text-xs text-[#78716C]">
                              Impact Bullets (one bullet per line)
                            </span>
                            <textarea
                              rows={Math.max(3, exp.bullets.length)}
                              value={exp.bullets.join('\n')}
                              placeholder="Describe your concrete achievements and outcomes..."
                              onChange={(e) => {
                                const nextExp = [...draft.experience];
                                nextExp[expIdx] = {
                                  ...exp,
                                  bullets: e.target.value.split('\n'),
                                };
                                syncDraft({ ...draft, experience: nextExp });
                              }}
                              className="w-full px-3 py-2 text-sm bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] leading-relaxed focus:outline-none focus:border-[#1E4D3B]"
                            />
                          </label>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
