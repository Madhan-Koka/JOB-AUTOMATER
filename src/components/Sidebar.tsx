import { Briefcase, FileJson2, GitBranch, Plug, X } from 'lucide-react';
import type { NotionStatusInfo } from '../types.ts';

export type WorkspaceView = 'pipeline' | 'tracker' | 'resumes' | 'setup';

interface SidebarProps {
  activeView: WorkspaceView;
  onSelectView: (view: WorkspaceView) => void;
  notionStatus: NotionStatusInfo | null;
  resumeCount: number;
  applicationCount: number;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

const NAV_ITEMS: Array<{
  id: WorkspaceView;
  label: string;
  icon: typeof GitBranch;
}> = [
  { id: 'pipeline', label: 'Pipeline', icon: GitBranch },
  { id: 'tracker', label: 'Job Tracker', icon: Briefcase },
  { id: 'resumes', label: 'Resume Library', icon: FileJson2 },
  { id: 'setup', label: 'MCP & Setup', icon: Plug },
];

export function Sidebar({
  activeView,
  onSelectView,
  notionStatus,
  resumeCount,
  applicationCount,
  mobileOpen,
  onCloseMobile,
}: SidebarProps) {
  const navContent = (
    <div className="flex h-full flex-col bg-[#F3F1EC] border-r border-[#E6E2DA]">
      <div className="flex h-14 items-center justify-between px-5 border-b border-[#E6E2DA]">
        <button
          type="button"
          onClick={() => {
            onSelectView('pipeline');
            onCloseMobile();
          }}
          className="font-display text-lg font-bold tracking-tight text-[#1C1917] whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1E4D3B] rounded"
        >
          Cadence
        </button>
        <button
          type="button"
          onClick={onCloseMobile}
          aria-label="Close navigation menu"
          className="lg:hidden p-1.5 text-[#57534E] hover:text-[#1C1917] rounded"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <nav className="flex-1 px-3 py-5 space-y-1" aria-label="Workspace navigation">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const isActive = activeView === item.id;
          const count =
            item.id === 'resumes'
              ? resumeCount
              : item.id === 'tracker'
                ? applicationCount
                : null;

          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                onSelectView(item.id);
                onCloseMobile();
              }}
              className={`w-full flex items-center justify-between px-3 py-2.5 rounded-lg text-sm font-medium whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1E4D3B] ${
                isActive
                  ? 'bg-[#FFFFFF] text-[#1C1917] border border-[#E6E2DA]'
                  : 'text-[#57534E] hover:text-[#1C1917] hover:bg-[#EAE7E0]/60 border border-transparent'
              }`}
            >
              <span className="flex items-center gap-2.5 truncate">
                <Icon
                  className={`h-4 w-4 shrink-0 ${isActive ? 'text-[#1E4D3B]' : 'text-[#78716C]'}`}
                />
                <span className="truncate">{item.label}</span>
              </span>
              {count !== null && (
                <span className="font-mono text-xs tabular-nums text-[#78716C]">{count}</span>
              )}
            </button>
          );
        })}
      </nav>

      <div className="px-4 py-4 border-t border-[#E6E2DA] space-y-2">
        <div className="text-xs font-medium text-[#57534E]">Primary Store</div>
        {notionStatus?.connected ? (
          <div className="space-y-1">
            <div className="text-xs font-medium text-[#15803D]">Notion Sync Active</div>
            <div className="text-xs text-[#57534E] truncate">
              {notionStatus.databaseTitle || 'Job Applications'}
            </div>
          </div>
        ) : (
          <div className="space-y-1.5">
            <div className="text-xs font-medium text-[#B45309]">Local Staging Mode</div>
            <p className="text-xs text-[#57534E] leading-relaxed">
              Add Notion secrets in Settings to enable live Notion database sync.
            </p>
            <button
              type="button"
              onClick={() => {
                onSelectView('setup');
                onCloseMobile();
              }}
              className="text-xs font-medium text-[#1E4D3B] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1E4D3B] rounded"
            >
              View Notion setup guide
            </button>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <>
      <aside className="hidden lg:block w-64 shrink-0 h-screen sticky top-0">{navContent}</aside>
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="w-64 h-full">{navContent}</div>
          <div
            className="flex-1 bg-[#1C1917]/30"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
        </div>
      )}
    </>
  );
}
