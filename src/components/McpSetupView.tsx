import { useEffect, useState } from 'react';
import { Check, Copy, Database, Download, ExternalLink, Plus, RefreshCw } from 'lucide-react';
import type { McpToolSchema, NotionStatusInfo, PythonKitFile } from '../types.ts';
import { api, getSafeExternalUrl } from '../lib/api.ts';

interface McpSetupViewProps {
  notionStatus: NotionStatusInfo | null;
  onRefreshNotion: () => Promise<void> | void;
  onNotify: (message: string) => void;
}

const EXPECTED_SCHEMA_ROWS = [
  { name: 'Role', type: 'Title', purpose: 'Target job title (primary column)' },
  { name: 'Company', type: 'Text (rich_text)', purpose: 'Hiring organization name' },
  { name: 'Base Resume', type: 'Text (rich_text)', purpose: 'Library profile selected by Gemini' },
  { name: 'Status', type: 'Select or Status', purpose: 'Applied, Interviewing, Offer, Draft, Rejected' },
  { name: 'Match Score', type: 'Number', purpose: 'Gemini 0–100 match percentage' },
  { name: 'Application Date', type: 'Date', purpose: 'Date submitted or logged' },
  { name: 'Job URL', type: 'URL', purpose: 'Direct link to original posting' },
  { name: 'PDF Path', type: 'Text (rich_text)', purpose: 'Generated tailored PDF filename' },
];

export function McpSetupView({
  notionStatus,
  onRefreshNotion,
  onNotify,
}: McpSetupViewProps) {
  const [tools, setTools] = useState<McpToolSchema[]>([]);
  const [kitFiles, setKitFiles] = useState<PythonKitFile[]>([]);
  const [activeFile, setActiveFile] = useState<string>('agent.py');
  const [copiedFile, setCopiedFile] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [dbInput, setDbInput] = useState('');
  const [switchingDb, setSwitchingDb] = useState(false);
  const [bootstrapping, setBootstrapping] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    api
      .getMcpTools()
      .then((res) => setTools(res.tools))
      .catch(() => {});
    api
      .getPythonKit()
      .then((res) => {
        setKitFiles(res.files);
        if (res.files[0]) setActiveFile(res.files[0].filename);
      })
      .catch(() => {});
  }, []);

  const currentFile = kitFiles.find((f) => f.filename === activeFile) || kitFiles[0] || null;

  const handleCopy = async (file: PythonKitFile) => {
    await navigator.clipboard.writeText(file.content);
    setCopiedFile(file.filename);
    onNotify(`Copied ${file.filename} to clipboard.`);
    setTimeout(() => setCopiedFile(null), 1800);
  };

  const handleDownload = (file: PythonKitFile) => {
    const blob = new Blob([file.content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = file.filename;
    a.click();
    URL.revokeObjectURL(url);
    onNotify(`Downloaded ${file.filename}.`);
  };

  const handleRecheck = async () => {
    setChecking(true);
    setActionError(null);
    try {
      await onRefreshNotion();
    } finally {
      setChecking(false);
    }
  };

  const handleSwitchDatabase = async (target: string | null) => {
    setSwitchingDb(true);
    setActionError(null);
    try {
      const updated = await api.setNotionDatabase(target);
      await onRefreshNotion();
      setDbInput('');
      if (updated.connected) {
        onNotify(`Connected to Notion database "${updated.databaseTitle || 'Job Applications'}".`);
      } else if (target === null) {
        onNotify('Reset Notion database ID to environment default.');
      } else {
        setActionError(updated.errorMessage || 'Database updated, but Notion could not connect.');
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to switch Notion database.');
    } finally {
      setSwitchingDb(false);
    }
  };

  const handleCreateDatabaseInPage = async (pageId: string) => {
    setBootstrapping(true);
    setActionError(null);
    try {
      const updated = await api.bootstrapNotionDatabase(pageId);
      await onRefreshNotion();
      if (updated.connected) {
        onNotify(`Created and connected "${updated.databaseTitle || 'Job Applications'}" in Notion.`);
      }
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Failed to create Job Applications database in page.',
      );
    } finally {
      setBootstrapping(false);
    }
  };

  return (
    <div className="max-w-6xl mx-auto px-5 lg:px-8 py-8 space-y-10">
      <div className="space-y-1">
        <h1 className="text-2xl font-bold tracking-tight text-[#1C1917]">MCP & Setup</h1>
        <p className="text-sm text-[#57534E]">
          Verify your scoped Notion database connection, inspect registered Notion and Playwright
          MCP tool contracts, and export the standalone Python Multi-MCP repository starter kit.
        </p>
      </div>

      {/* Section 1: Notion Database Diagnostics */}
      <section className="bg-[#FFFFFF] border border-[#E6E2DA] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#E6E2DA] flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-[#1C1917]">
              Notion MCP Primary Store Connection
            </h2>
            <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-[#57534E]">
              <span>Server Environment Secrets</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono">NOTION_TOKEN</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono">NOTION_DATABASE_ID</span>
            </div>
          </div>

          <button
            type="button"
            onClick={handleRecheck}
            disabled={checking}
            className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-lg border border-[#E6E2DA] hover:bg-[#FAF9F7] text-xs font-medium text-[#1C1917] whitespace-nowrap"
          >
            <RefreshCw className={`h-3.5 w-3.5 text-[#57534E] ${checking ? 'animate-spin' : ''}`} />
            <span>Re-verify Connection</span>
          </button>
        </div>

        <div className="p-6 space-y-6">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6 pb-6 border-b border-[#E6E2DA]">
            <div>
              <div className="text-xs text-[#78716C] mb-1">Connection Mode</div>
              <div
                className={`text-sm font-semibold ${
                  notionStatus?.connected ? 'text-[#15803D]' : 'text-[#B45309]'
                }`}
              >
                {notionStatus?.connected ? 'Connected to Notion Database' : 'Local Staging Mode'}
              </div>
              {notionStatus?.databaseTitle && (
                <div className="mt-1 text-xs text-[#57534E]">
                  Database: {notionStatus.databaseTitle}
                </div>
              )}
            </div>

            <div>
              <div className="text-xs text-[#78716C] mb-1">Server Environment Secrets</div>
              <div className="text-xs space-y-1 font-mono">
                <div className={notionStatus?.hasToken ? 'text-[#15803D]' : 'text-[#57534E]'}>
                  NOTION_TOKEN: {notionStatus?.hasToken ? 'Configured' : 'Not set'}
                </div>
                <div className={notionStatus?.hasDatabaseId ? 'text-[#15803D]' : 'text-[#57534E]'}>
                  NOTION_DATABASE_ID: {notionStatus?.hasDatabaseId ? 'Configured' : 'Not set'}
                </div>
              </div>
            </div>

            <div>
              <div className="text-xs text-[#78716C] mb-1">Security Boundary</div>
              <div className="text-xs text-[#57534E] leading-relaxed">
                Tokens stay exclusively on the server via environment secrets. Share only your
                single <span className="font-medium text-[#1C1917]">Job Applications</span> database
                with the integration.
              </div>
              {getSafeExternalUrl(notionStatus?.databaseUrl) && (
                <a
                  href={getSafeExternalUrl(notionStatus?.databaseUrl)!}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-[#1E4D3B] hover:underline"
                >
                  <span>Open Database in Notion</span>
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>
          </div>

          {(notionStatus?.errorMessage || actionError) && (
            <div className="p-4 rounded-lg bg-[#FAF9F7] border border-[#E6E2DA] space-y-3">
              <div className="text-xs text-[#B91C1C] leading-relaxed">
                {actionError || notionStatus?.errorMessage}
              </div>

              {notionStatus?.pageNeedsDatabase && (
                <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[#E6E2DA]">
                  <div className="text-xs text-[#57534E]">
                    Detected accessible Notion page{' '}
                    <span className="font-medium text-[#1C1917]">
                      {notionStatus.pageNeedsDatabase.pageTitle ||
                        notionStatus.pageNeedsDatabase.pageId}
                    </span>
                    . You can create a ready-to-use Job Applications database inside it automatically.
                  </div>
                  <button
                    type="button"
                    disabled={bootstrapping}
                    onClick={() =>
                      handleCreateDatabaseInPage(notionStatus.pageNeedsDatabase!.pageId)
                    }
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#1E4D3B] hover:bg-[#163A2C] text-white text-xs font-medium whitespace-nowrap disabled:opacity-50"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>
                      {bootstrapping
                        ? 'Creating Database...'
                        : 'Create "Job Applications" Database in This Page'}
                    </span>
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Switch Target Notion Database */}
          {notionStatus?.hasToken && (
            <div className="p-4 rounded-lg bg-[#FAF9F7] border border-[#E6E2DA] space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-[#1C1917]">
                    Target Notion Database
                  </h3>
                  <div className="text-xs text-[#57534E] mt-0.5">
                    {notionStatus.activeDatabaseId ? (
                      <>
                        Active ID:{' '}
                        <span className="font-mono text-[#1C1917]">
                          {notionStatus.activeDatabaseId}
                        </span>
                        {notionStatus.resolvedFromPageId && (
                          <span> · Auto-detected inline database from shared page</span>
                        )}
                      </>
                    ) : (
                      'Select a shared Notion database below or paste a Notion database URL / ID.'
                    )}
                  </div>
                </div>
                {notionStatus.usingOverride && (
                  <button
                    type="button"
                    disabled={switchingDb}
                    onClick={() => handleSwitchDatabase(null)}
                    className="text-xs font-medium text-[#57534E] hover:text-[#1C1917] underline"
                  >
                    Reset to Env Default
                  </button>
                )}
              </div>

              {notionStatus.availableDatabases && notionStatus.availableDatabases.length > 0 && (
                <div className="space-y-2">
                  <div className="text-xs font-medium text-[#57534E]">
                    Databases Shared With Your Integration ({notionStatus.availableDatabases.length})
                  </div>
                  <div className="divide-y divide-[#E6E2DA] border border-[#E6E2DA] rounded-lg bg-[#FFFFFF]">
                    {notionStatus.availableDatabases.map((db) => {
                      const isCurrent =
                        notionStatus.activeDatabaseId?.replace(/-/g, '') ===
                        db.id.replace(/-/g, '');
                      return (
                        <div
                          key={db.id}
                          className="px-3.5 py-2.5 flex items-center justify-between gap-3"
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-[#1C1917] truncate flex items-center gap-1.5">
                              <Database className="h-3.5 w-3.5 text-[#1E4D3B] shrink-0" />
                              <span className="truncate">{db.title}</span>
                            </div>
                            <div className="font-mono text-[11px] text-[#78716C] truncate">
                              {db.id}
                            </div>
                          </div>
                          {isCurrent ? (
                            <span className="text-xs font-medium text-[#15803D] whitespace-nowrap">
                              Active
                            </span>
                          ) : (
                            <button
                              type="button"
                              disabled={switchingDb}
                              onClick={() => handleSwitchDatabase(db.id)}
                              className="px-3 py-1 rounded-md border border-[#E6E2DA] hover:bg-[#F3F1EC] text-xs font-medium text-[#1E4D3B] whitespace-nowrap disabled:opacity-50"
                            >
                              Use Database
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  value={dbInput}
                  onChange={(e) => {
                    setDbInput(e.target.value);
                    setActionError(null);
                  }}
                  placeholder="Paste Notion Database URL or 32-char ID (e.g. https://notion.so/...)"
                  className="flex-1 px-3 py-2 text-xs font-mono bg-[#FFFFFF] border border-[#E6E2DA] rounded-lg text-[#1C1917] placeholder:text-[#A8A29E] focus:outline-none focus:border-[#1E4D3B]"
                />
                <button
                  type="button"
                  disabled={switchingDb || !dbInput.trim()}
                  onClick={() => handleSwitchDatabase(dbInput.trim())}
                  className="px-4 py-2 rounded-lg bg-[#1E4D3B] hover:bg-[#163A2C] text-white text-xs font-medium whitespace-nowrap disabled:opacity-50"
                >
                  {switchingDb ? 'Switching...' : 'Switch Database'}
                </button>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-5 space-y-3">
              <h3 className="text-sm font-semibold text-[#1C1917]">
                Scoped Notion Integration Steps
              </h3>
              <ol className="space-y-2.5 text-sm text-[#57534E] list-decimal list-inside leading-relaxed">
                <li>
                  In Notion, open <span className="text-[#1C1917] font-medium">Settings → Connections → Develop or manage integrations</span> and create an internal integration token (<span className="font-mono text-xs text-[#1C1917]">ntn_...</span>).
                </li>
                <li>
                  Open your single <span className="text-[#1C1917] font-medium">Job Applications</span> database page, click the top-right menu → <span className="text-[#1C1917] font-medium">Connect to</span>, and grant access strictly to that database.
                </li>
                <li>
                  Copy the 32-character database ID from the Notion URL and add both{' '}
                  <span className="font-mono text-xs text-[#1C1917]">NOTION_TOKEN</span> and{' '}
                  <span className="font-mono text-xs text-[#1C1917]">NOTION_DATABASE_ID</span> in{' '}
                  <span className="text-[#1C1917] font-medium">Settings → Secrets</span>.
                </li>
                <li>
                  Tailored bullet points, Gap Skills, and cover notes are automatically written into
                  each Notion page body while the PDF filename is stored in the text column.
                </li>
              </ol>
            </div>

            <div className="lg:col-span-7">
              <h3 className="text-sm font-semibold text-[#1C1917] mb-3">
                Recommended Notion Database Columns
              </h3>
              <div className="border border-[#E6E2DA] rounded-lg overflow-hidden">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-[#FAF9F7] border-b border-[#E6E2DA] text-[#57534E]">
                      <th className="py-2 px-3 font-medium">Property</th>
                      <th className="py-2 px-3 font-medium">Type</th>
                      <th className="py-2 px-3 font-medium">Usage</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E6E2DA]">
                    {EXPECTED_SCHEMA_ROWS.map((row) => {
                      const detected = notionStatus?.detectedProperties?.some(
                        (p) => p.toLowerCase() === row.name.toLowerCase(),
                      );
                      return (
                        <tr key={row.name}>
                          <td className="py-2 px-3 font-medium text-[#1C1917]">
                            {row.name}
                            {detected && (
                              <span className="ml-2 font-mono text-[11px] text-[#15803D]">
                                Detected
                              </span>
                            )}
                          </td>
                          <td className="py-2 px-3 font-mono text-[#57534E]">{row.type}</td>
                          <td className="py-2 px-3 text-[#57534E]">{row.purpose}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Section 2: Multi-MCP Tool Registry */}
      <section className="space-y-3">
        <div>
          <h2 className="text-base font-semibold text-[#1C1917]">Registered MCP Tool Contracts</h2>
          <p className="text-xs text-[#57534E]">
            Standardized Model Context Protocol tool definitions orchestrated by Gemini across
            Notion MCP and Playwright MCP.
          </p>
        </div>

        <div className="bg-[#FFFFFF] border border-[#E6E2DA] rounded-xl divide-y divide-[#E6E2DA]">
          {tools.map((tool) => (
            <div key={tool.toolName} className="p-5 flex flex-col md:flex-row md:items-start justify-between gap-4">
              <div className="space-y-1 max-w-xl">
                <div className="flex flex-wrap items-center gap-2 text-xs text-[#57534E]">
                  <span className="font-semibold text-[#1E4D3B]">{tool.server}</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono text-[#1C1917] font-medium">{tool.toolName}</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono">{tool.packageName}</span>
                </div>
                <p className="text-sm text-[#57534E] leading-relaxed">{tool.description}</p>
              </div>
              <pre className="text-xs font-mono bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg p-3 text-[#1C1917] overflow-x-auto md:w-80 shrink-0">
                {JSON.stringify(tool.inputSchema, null, 2)}
              </pre>
            </div>
          ))}
        </div>
      </section>

      {/* Section 3: Python Multi-MCP GitHub Starter Kit */}
      <section className="bg-[#FFFFFF] border border-[#E6E2DA] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#E6E2DA] flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-[#1C1917]">
              Python Multi-MCP Repository Starter Kit
            </h2>
            <p className="text-xs text-[#57534E] mt-0.5">
              Ready-to-commit <span className="font-mono">google-genai</span> +{' '}
              <span className="font-mono">@notionhq/notion-mcp-server</span> +{' '}
              <span className="font-mono">@playwright/mcp</span> kit synced with your current JSON
              Resume Library.
            </p>
          </div>

          {currentFile && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => handleCopy(currentFile)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#E6E2DA] hover:bg-[#FAF9F7] text-xs font-medium text-[#1C1917] whitespace-nowrap"
              >
                {copiedFile === currentFile.filename ? (
                  <Check className="h-3.5 w-3.5 text-[#15803D]" />
                ) : (
                  <Copy className="h-3.5 w-3.5 text-[#57534E]" />
                )}
                <span>{copiedFile === currentFile.filename ? 'Copied' : 'Copy File'}</span>
              </button>
              <button
                type="button"
                onClick={() => handleDownload(currentFile)}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#1E4D3B] hover:bg-[#163A2C] text-white text-xs font-medium whitespace-nowrap"
              >
                <Download className="h-3.5 w-3.5" />
                <span>Download {currentFile.filename}</span>
              </button>
            </div>
          )}
        </div>

        <div className="px-6 pt-4 border-b border-[#E6E2DA] flex items-center gap-1 overflow-x-auto bg-[#FAF9F7]">
          {kitFiles.map((file) => {
            const active = file.filename === currentFile?.filename;
            return (
              <button
                key={file.filename}
                type="button"
                onClick={() => setActiveFile(file.filename)}
                className={`px-3.5 py-2 text-xs font-mono border-b-2 whitespace-nowrap shrink-0 ${
                  active
                    ? 'border-[#1E4D3B] text-[#1C1917] font-medium'
                    : 'border-transparent text-[#57534E] hover:text-[#1C1917]'
                }`}
              >
                {file.filename}
              </button>
            );
          })}
        </div>

        {currentFile && (
          <div className="p-6 space-y-3">
            <div className="text-xs text-[#57534E]">{currentFile.description}</div>
            <pre className="text-xs font-mono leading-relaxed bg-[#FAF9F7] border border-[#E6E2DA] rounded-lg p-4 text-[#1C1917] overflow-x-auto max-h-[460px] overflow-y-auto">
              {currentFile.content}
            </pre>
          </div>
        )}
      </section>
    </div>
  );
}
