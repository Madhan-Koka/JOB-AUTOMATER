import { useEffect, useMemo, useState } from 'react';
import { ExternalLink, RefreshCw, Search, X } from 'lucide-react';
import type { ApplicationRecord, ApplicationStatus } from '../types.ts';
import { api, getSafeExternalUrl } from '../lib/api.ts';

interface JobTrackerViewProps {
  applications: ApplicationRecord[];
  mode: 'notion_live' | 'local_staging';
  loading: boolean;
  errorMessage?: string;
  onRefresh: () => void;
  onStatusChanged: (id: string, status: ApplicationStatus) => Promise<void>;
  onStartNewRun: () => void;
  onNavigateToSetup: () => void;
}

const FILTER_TABS: Array<'All' | ApplicationStatus> = [
  'All',
  'Applied',
  'Interviewing',
  'Offer',
  'Draft',
  'Rejected',
];

const ALL_STATUSES: ApplicationStatus[] = [
  'Applied',
  'Interviewing',
  'Offer',
  'Draft',
  'Rejected',
  'Skipped',
];

function getStatusTextClass(status: ApplicationStatus): string {
  switch (status) {
    case 'Applied':
    case 'Offer':
      return 'text-[#15803D]';
    case 'Interviewing':
    case 'Draft':
      return 'text-[#B45309]';
    case 'Rejected':
      return 'text-[#B91C1C]';
    default:
      return 'text-[#57534E]';
  }
}

export function JobTrackerView({
  applications,
  mode,
  loading,
  errorMessage,
  onRefresh,
  onStatusChanged,
  onStartNewRun,
  onNavigateToSetup,
}: JobTrackerViewProps) {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'All' | ApplicationStatus>('All');
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [selectedApp, setSelectedApp] = useState<ApplicationRecord | null>(null);
  const [drawerMarkdown, setDrawerMarkdown] = useState('');
  const [loadingDrawer, setLoadingDrawer] = useState(false);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return applications.filter((app) => {
      if (statusFilter !== 'All' && app.status !== statusFilter) return false;
      if (!q) return true;
      return (
        app.role.toLowerCase().includes(q) ||
        app.company.toLowerCase().includes(q) ||
        app.baseResumeName.toLowerCase().includes(q)
      );
    });
  }, [applications, search, statusFilter]);

  useEffect(() => {
    if (!selectedApp) {
      setDrawerMarkdown('');
      return;
    }
    if (selectedApp.pageBodyMarkdown) {
      setDrawerMarkdown(selectedApp.pageBodyMarkdown);
      return;
    }
    let active = true;
    setLoadingDrawer(true);
    api
      .getApplicationBody(selectedApp.id)
      .then((res) => {
        if (active) setDrawerMarkdown(res.pageBodyMarkdown || '');
      })
      .catch(() => {
        if (active) setDrawerMarkdown('Unable to load Notion page body blocks.');
      })
      .finally(() => {
        if (active) setLoadingDrawer(false);
      });
    return () => {
      active = false;
    };
  }, [selectedApp]);

  const avgScore = useMemo(() => {
    if (applications.length === 0) return 0;
    const sum = applications.reduce((acc, a) => acc + (a.matchScore || 0), 0);
    return Math.round(sum / applications.length);
  }, [applications]);

  const handleStatusSelect = async (appId: string, nextStatus: ApplicationStatus) => {
    setUpdatingId(appId);
    try {
      await onStatusChanged(appId, nextStatus);
      if (selectedApp?.id === appId) {
        setSelectedApp((prev) => (prev ? { ...prev, status: nextStatus } : null));
      }
    } finally {
      setUpdatingId(null);
    }
  };

  return (
    <div className="max-w-6xl mx-auto px-5 lg:px-8 py-8 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-2xl font-bold tracking-tight text-[#1C1917]">Job Tracker</h1>
          <div className="flex flex-wrap items-center gap-2 text-xs text-[#57534E]">
            <span>{mode === 'notion_live' ? 'Notion Database Sync' : 'Local Staging Store'}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">{applications.length} applications</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">Avg match {avgScore}%</span>
          </div>
        </div>

        <button
          type="button"
          onClick={onRefresh}
          disabled={loading}
          className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg border border-[#E6E2DA] bg-[#FFFFFF] hover:bg-[#F3F1EC] text-sm font-medium text-[#1C1917] whitespace-nowrap shrink-0 disabled:opacity-50"
        >
          <RefreshCw className={`h-4 w-4 text-[#57534E] ${loading ? 'animate-spin' : ''}`} />
          <span>Sync Tracker</span>
        </button>
      </div>

      {errorMessage && (
        <div className="p-4 rounded-lg border border-[#E6E2DA] bg-[#FFFFFF] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <p className="text-sm text-[#B45309] leading-relaxed">{errorMessage}</p>
          <button
            type="button"
            onClick={onNavigateToSetup}
            className="px-3.5 py-1.5 rounded-lg bg-[#1E4D3B] hover:bg-[#163A2C] text-white text-xs font-medium whitespace-nowrap shrink-0"
          >
            Change Notion Database
          </button>
        </div>
      )}

      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-sm">
          <Search className="h-4 w-4 text-[#78716C] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter by role, company, or base resume..."
            className="w-full pl-9 pr-3 py-2 text-sm bg-[#FFFFFF] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] focus:outline-none focus:border-[#1E4D3B]"
          />
        </div>

        <div
          className="flex items-center gap-1 p-1 bg-[#F3F1EC] rounded-lg overflow-x-auto"
          role="tablist"
          aria-label="Filter applications by status"
        >
          {FILTER_TABS.map((tab) => {
            const active = statusFilter === tab;
            return (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setStatusFilter(tab)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap shrink-0 ${
                  active
                    ? 'bg-[#FFFFFF] text-[#1C1917] border border-[#E6E2DA]'
                    : 'text-[#57534E] hover:text-[#1C1917] border border-transparent'
                }`}
              >
                {tab}
              </button>
            );
          })}
        </div>
      </div>

      <div className="bg-[#FFFFFF] border border-[#E6E2DA] rounded-xl overflow-hidden">
        {loading ? (
          <div className="divide-y divide-[#E6E2DA]">
            {[0, 1, 2, 3].map((row) => (
              <div key={row} className="h-12 px-5 flex items-center justify-between gap-4">
                <div className="h-3.5 w-48 bg-[#F3F1EC] rounded" />
                <div className="h-3.5 w-28 bg-[#F3F1EC] rounded" />
                <div className="h-3.5 w-24 bg-[#F3F1EC] rounded" />
                <div className="h-3.5 w-16 bg-[#F3F1EC] rounded" />
              </div>
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="px-6 py-14 text-center space-y-3">
            <h2 className="text-base font-semibold text-[#1C1917]">No matching applications</h2>
            <p className="text-sm text-[#57534E] max-w-md mx-auto">
              Run the Multi-MCP Pipeline on a job posting to score fit, tailor your resume, and log
              the result directly to Notion.
            </p>
            <button
              type="button"
              onClick={onStartNewRun}
              className="mt-2 inline-flex items-center px-4 py-2 rounded-lg bg-[#1E4D3B] hover:bg-[#163A2C] text-white text-sm font-medium whitespace-nowrap"
            >
              Launch First Pipeline Run
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#E6E2DA] bg-[#FAF9F7] text-xs font-medium text-[#57534E]">
                  <th className="py-3 px-5">Role & Company</th>
                  <th className="py-3 px-4">Base Resume</th>
                  <th className="py-3 px-4 text-right">Match</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4 text-right">Date</th>
                  <th className="py-3 px-5 text-right">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E6E2DA] text-sm">
                {filtered.map((app) => (
                  <tr
                    key={app.id}
                    className="hover:bg-[#FAF9F7] transition-colors cursor-pointer"
                    onClick={() => setSelectedApp(app)}
                  >
                    <td className="py-3 px-5">
                      <div className="font-medium text-[#1C1917]">{app.role}</div>
                      <div className="text-xs text-[#57534E]">{app.company}</div>
                    </td>
                    <td className="py-3 px-4 text-xs text-[#57534E] whitespace-nowrap">
                      {app.baseResumeName}
                    </td>
                    <td className="py-3 px-4 text-right font-mono text-xs tabular-nums font-medium text-[#1C1917]">
                      {app.matchScore}%
                    </td>
                    <td
                      className="py-3 px-4"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <select
                        aria-label={`Status for ${app.role} at ${app.company}`}
                        value={app.status}
                        disabled={updatingId === app.id}
                        onChange={(e) =>
                          handleStatusSelect(app.id, e.target.value as ApplicationStatus)
                        }
                        className={`text-xs font-medium bg-transparent border border-[#E6E2DA] rounded-md px-2 py-1 focus:outline-none focus:border-[#1E4D3B] ${getStatusTextClass(
                          app.status,
                        )}`}
                      >
                        {ALL_STATUSES.map((st) => (
                          <option key={st} value={st} className="text-[#1C1917]">
                            {st}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-[#57534E] whitespace-nowrap">
                      {app.applicationDate}
                    </td>
                    <td className="py-3 px-5 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedApp(app);
                        }}
                        className="text-xs font-medium text-[#1E4D3B] hover:underline"
                      >
                        Inspect
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {selectedApp && (
        <div className="fixed inset-0 z-50 flex justify-end bg-[#1C1917]/25">
          <div className="w-full max-w-xl bg-[#FFFFFF] h-full border-l border-[#E6E2DA] flex flex-col">
            <div className="px-6 py-5 border-b border-[#E6E2DA] flex items-start justify-between gap-4">
              <div className="space-y-1 min-w-0">
                <h2 className="text-lg font-bold text-[#1C1917] truncate">{selectedApp.role}</h2>
                <div className="flex flex-wrap items-center gap-2 text-xs text-[#57534E]">
                  <span>{selectedApp.company}</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">Match {selectedApp.matchScore}%</span>
                  <span aria-hidden="true">·</span>
                  <span className={getStatusTextClass(selectedApp.status)}>
                    {selectedApp.status}
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedApp(null)}
                aria-label="Close application drawer"
                className="p-1.5 text-[#57534E] hover:text-[#1C1917] rounded-lg"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto px-6 py-6 space-y-6">
              <div className="grid grid-cols-2 gap-4 text-xs pb-5 border-b border-[#E6E2DA]">
                <div>
                  <div className="text-[#78716C] mb-1">Base Resume Used</div>
                  <div className="font-medium text-[#1C1917]">{selectedApp.baseResumeName}</div>
                </div>
                <div>
                  <div className="text-[#78716C] mb-1">Application Date</div>
                  <div className="font-mono tabular-nums text-[#1C1917]">
                    {selectedApp.applicationDate}
                  </div>
                </div>
                <div className="col-span-2">
                  <div className="text-[#78716C] mb-1">Generated PDF Reference</div>
                  <div className="font-mono text-[#1C1917] break-all">
                    {selectedApp.pdfPath || 'Not recorded'}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-4 text-xs">
                {getSafeExternalUrl(selectedApp.jobUrl) && (
                  <a
                    href={getSafeExternalUrl(selectedApp.jobUrl)!}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 font-medium text-[#1E4D3B] hover:underline"
                  >
                    <span>Open Job Posting</span>
                    <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                )}
                {getSafeExternalUrl(selectedApp.notionUrl) && (
                  <a
                    href={getSafeExternalUrl(selectedApp.notionUrl)!}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 font-medium text-[#1E4D3B] hover:underline"
                  >
                    <span>Open Notion Page</span>
                    <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                )}
              </div>

              <div className="space-y-2">
                <div className="text-xs font-semibold text-[#57534E]">
                  Stored Notion Page Body (Gap Skills, Tailored Bullets & Cover Note)
                </div>
                {loadingDrawer ? (
                  <div className="text-xs text-[#78716C] py-4">Loading page blocks...</div>
                ) : (
                  <pre className="whitespace-pre-wrap font-sans text-sm text-[#1C1917] leading-relaxed bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg p-4">
                    {drawerMarkdown || selectedApp.tailoredSummary || 'No page body recorded.'}
                  </pre>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
