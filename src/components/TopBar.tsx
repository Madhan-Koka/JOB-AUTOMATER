import { Menu, Plus } from 'lucide-react';
import type { WorkspaceView } from './Sidebar.tsx';

interface TopBarProps {
  activeView: WorkspaceView;
  onNewRun: () => void;
  onOpenMobileMenu: () => void;
}

const VIEW_TITLES: Record<WorkspaceView, string> = {
  pipeline: 'Pipeline',
  tracker: 'Job Tracker',
  resumes: 'Resume Library',
  setup: 'MCP & Setup',
};

export function TopBar({ activeView, onNewRun, onOpenMobileMenu }: TopBarProps) {
  return (
    <header className="h-14 sticky top-0 z-30 bg-[#FAF9F7]/95 backdrop-blur-sm border-b border-[#E6E2DA] px-5 lg:px-8 flex items-center justify-between gap-8">
      <div className="flex items-center gap-3 min-w-0">
        <button
          type="button"
          onClick={onOpenMobileMenu}
          aria-label="Open navigation menu"
          className="lg:hidden p-2 -ml-2 text-[#57534E] hover:text-[#1C1917] rounded-lg"
        >
          <Menu className="h-4 w-4" />
        </button>
        <div className="flex items-center gap-2 text-sm min-w-0">
          <span className="text-[#78716C] whitespace-nowrap">Workspace</span>
          <span className="text-[#A8A29E]" aria-hidden="true">
            /
          </span>
          <span className="font-display font-semibold text-[#1C1917] truncate">
            {VIEW_TITLES[activeView]}
          </span>
        </div>
      </div>

      <div className="flex items-center shrink-0">
        <button
          type="button"
          onClick={onNewRun}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#1E4D3B] hover:bg-[#163A2C] text-white text-sm font-medium whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[#1E4D3B]"
        >
          <Plus className="h-4 w-4" />
          <span>New Run</span>
        </button>
      </div>
    </header>
  );
}
