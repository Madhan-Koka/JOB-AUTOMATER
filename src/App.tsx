import { useCallback, useEffect, useState } from 'react';
import type { ApplicationRecord, ApplicationStatus, BaseResumeProfile, NotionStatusInfo } from './types.ts';
import { api } from './lib/api.ts';
import { Sidebar, type WorkspaceView } from './components/Sidebar.tsx';
import { TopBar } from './components/TopBar.tsx';
import { PipelineView } from './components/PipelineView.tsx';
import { JobTrackerView } from './components/JobTrackerView.tsx';
import { ResumeLibraryView } from './components/ResumeLibraryView.tsx';
import { McpSetupView } from './components/McpSetupView.tsx';

export default function App() {
  const [activeView, setActiveView] = useState<WorkspaceView>('pipeline');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [pipelineResetSignal, setPipelineResetSignal] = useState(0);

  const [notionStatus, setNotionStatus] = useState<NotionStatusInfo | null>(null);
  const [resumes, setResumes] = useState<BaseResumeProfile[]>([]);
  const [selectedBaseResumeId, setSelectedBaseResumeId] = useState<string>('');
  const [applications, setApplications] = useState<ApplicationRecord[]>([]);
  const [trackerMode, setTrackerMode] = useState<'notion_live' | 'local_staging'>('local_staging');
  const [trackerLoading, setTrackerLoading] = useState(true);
  const [trackerError, setTrackerError] = useState<string | undefined>(undefined);
  const [toast, setToast] = useState<string | null>(null);

  const notify = useCallback((message: string) => {
    setToast(message);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3200);
    return () => clearTimeout(timer);
  }, [toast]);

  const loadNotionStatus = useCallback(async () => {
    try {
      const status = await api.getNotionStatus();
      setNotionStatus(status);
    } catch {
      // keep existing status
    }
  }, []);

  const loadResumes = useCallback(async () => {
    try {
      const res = await api.getResumes();
      setResumes(res.resumes);
    } catch {
      // handled in UI if empty
    }
  }, []);

  const loadApplications = useCallback(async () => {
    setTrackerLoading(true);
    setTrackerError(undefined);
    try {
      const res = await api.getApplications();
      setApplications(res.applications);
      setTrackerMode(res.mode);
      setTrackerError(res.errorMessage);
    } catch (err) {
      setTrackerError(err instanceof Error ? err.message : 'Unable to fetch applications.');
    } finally {
      setTrackerLoading(false);
    }
  }, []);

  useEffect(() => {
    loadNotionStatus();
    loadResumes();
    loadApplications();
  }, [loadNotionStatus, loadResumes, loadApplications]);

  const handleNewRun = () => {
    setActiveView('pipeline');
    setPipelineResetSignal((n) => n + 1);
  };

  const handleUseResumeInPipeline = (resumeId: string) => {
    setSelectedBaseResumeId(resumeId);
    setActiveView('pipeline');
    const chosen = resumes.find((r) => r.id === resumeId);
    if (chosen) {
      notify(`Selected "${chosen.name}" for live pipeline runs.`);
    }
  };

  const handleResumesUpdated = (nextResumes: BaseResumeProfile[]) => {
    setResumes(nextResumes);
    if (selectedBaseResumeId && !nextResumes.some((r) => r.id === selectedBaseResumeId)) {
      setSelectedBaseResumeId('');
    }
  };

  const handleApplicationLogged = (app: ApplicationRecord) => {
    setApplications((prev) => [app, ...prev.filter((a) => a.id !== app.id)]);
  };

  const handleStatusChange = async (id: string, status: ApplicationStatus) => {
    const previous = applications;
    setApplications((prev) => prev.map((a) => (a.id === id ? { ...a, status } : a)));
    try {
      await api.updateApplicationStatus(id, status);
      notify(`Updated application status to ${status}.`);
    } catch (err) {
      setApplications(previous);
      notify(err instanceof Error ? err.message : 'Failed to update status.');
    }
  };

  return (
    <div className="min-h-screen bg-[#FAF9F7] text-[#1C1917] flex">
      <Sidebar
        activeView={activeView}
        onSelectView={setActiveView}
        notionStatus={notionStatus}
        resumeCount={resumes.length}
        applicationCount={applications.length}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
      />

      <div className="flex-1 min-w-0 flex flex-col min-h-screen">
        <TopBar
          activeView={activeView}
          onNewRun={handleNewRun}
          onOpenMobileMenu={() => setMobileMenuOpen(true)}
        />

        <main className="flex-1">
          {activeView === 'pipeline' && (
            <PipelineView
              resumes={resumes}
              selectedBaseResumeId={selectedBaseResumeId}
              onSelectBaseResumeId={setSelectedBaseResumeId}
              onResumesUpdated={handleResumesUpdated}
              notionStatus={notionStatus}
              resetSignal={pipelineResetSignal}
              onApplicationLogged={handleApplicationLogged}
              onNavigateToTracker={() => setActiveView('tracker')}
              onNavigateToResumes={() => setActiveView('resumes')}
              onNotify={notify}
            />
          )}

          {activeView === 'tracker' && (
            <JobTrackerView
              applications={applications}
              mode={trackerMode}
              loading={trackerLoading}
              errorMessage={trackerError}
              onRefresh={loadApplications}
              onStatusChanged={handleStatusChange}
              onStartNewRun={handleNewRun}
              onNavigateToSetup={() => setActiveView('setup')}
            />
          )}

          {activeView === 'resumes' && (
            <ResumeLibraryView
              resumes={resumes}
              activePipelineResumeId={selectedBaseResumeId}
              onResumesUpdated={handleResumesUpdated}
              onSelectForPipeline={setSelectedBaseResumeId}
              onUseInPipeline={handleUseResumeInPipeline}
              onNotify={notify}
            />
          )}

          {activeView === 'setup' && (
            <McpSetupView
              notionStatus={notionStatus}
              onRefreshNotion={async () => {
                await loadNotionStatus();
                await loadApplications();
                notify('Checked Notion MCP connection status.');
              }}
              onNotify={notify}
            />
          )}
        </main>
      </div>

      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-5 right-5 z-50 px-4 py-2.5 rounded-lg bg-[#1C1917] text-[#FAF9F7] text-xs font-medium border border-[#292524]"
        >
          {toast}
        </div>
      )}
    </div>
  );
}
