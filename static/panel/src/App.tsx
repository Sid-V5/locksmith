import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  analyzeMigration,
  BUILTIN_SAMPLES,
  hasUnreadableSql,
  hidesTables,
  SAMPLE_PRODUCTION_OUTAGE,
  type AuditReport,
  type PgVersion,
} from '@locksmith/core';
import { CascadeGraphSvg } from './CascadeGraphSvg';

const MAX_UPLOAD_BYTES = 256 * 1024;

async function invokeForge<T>(fnKey: string, payload?: Record<string, unknown>): Promise<T> {
  const bridge = await import('@forge/bridge');
  return bridge.invoke<T>(fnKey, payload);
}

interface SavedIssueState {
  taskId?: string;
  stage?: string;
  decision?: string;
  sourceName?: string;
  migrationSql?: string;
  schemaSql?: string;
  pgVersion?: PgVersion;
  report?: AuditReport;
  createdSubtasks?: { key: string; summary: string }[];
  waiverActor?: string;
  updatedAt?: string;
}

interface PanelContextResponse {
  issueKey: string;
  projectKey: string;
  savedState: SavedIssueState | null;
  /** True when the result shown is the one the @LockSmith agent made. */
  synced?: boolean;
  detectedSql: {
    migrationSql: string;
    schemaSql: string;
    sourceName: string;
    attachmentNames: string[];
    skippedAttachments?: string[];
  } | null;
}

interface SqlSource {
  migrationSql: string;
  schemaSql: string;
  sourceName: string;
}

const TICKET_SQL = 'ticket';
const OWN_SQL = 'own';

/** Which entry of the SQL list a saved check belongs to. */
function sourceOf(migrationSql: string, ticketSql: SqlSource | null): string {
  if (ticketSql && ticketSql.migrationSql.trim() === migrationSql.trim()) return TICKET_SQL;
  return BUILTIN_SAMPLES.find((s) => s.migrationSql.trim() === migrationSql.trim())?.id ?? OWN_SQL;
}

function isRunningInsideForgeIframe(): boolean {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

function verdictPillClass(verdict: AuditReport['verdict']): string {
  if (verdict === 'BLOCK') return 'ls-pill ls-pill-crimson';
  if (verdict === 'WARN') return 'ls-pill ls-pill-amber';
  return 'ls-pill ls-pill-green';
}

function severityPillClass(severity: string): string {
  if (severity === 'CRITICAL') return 'ls-pill ls-pill-crimson';
  if (severity === 'HIGH') return 'ls-pill ls-pill-amber';
  if (severity === 'MEDIUM') return 'ls-pill ls-pill-blue';
  return 'ls-pill ls-pill-green';
}

export const App: React.FC = () => {
  const [issueKey, setIssueKey] = useState<string>('');
  const [pgVersion, setPgVersion] = useState<PgVersion>(16);
  const [sourceName, setSourceName] = useState<string>('V20261213__billing_orders_upgrade.sql');
  const [migrationSql, setMigrationSql] = useState<string>(SAMPLE_PRODUCTION_OUTAGE.migrationSql);
  const [schemaSql, setSchemaSql] = useState<string>(SAMPLE_PRODUCTION_OUTAGE.schemaSql);
  const [report, setReport] = useState<AuditReport>(() =>
    analyzeMigration(SAMPLE_PRODUCTION_OUTAGE.migrationSql, {
      pgVersion: 16,
      schemaSql: SAMPLE_PRODUCTION_OUTAGE.schemaSql,
      sourceName: 'V20261213__billing_orders_upgrade.sql',
    }),
  );

  const [graphMode, setGraphMode] = useState<'before' | 'after'>('before');
  const [activeTab, setActiveTab] = useState<'findings' | 'phases' | 'input'>('findings');
  const [activePhase, setActivePhase] = useState<'0' | '1' | '2' | 'B' | 'C'>('0');
  const [busy, setBusy] = useState<boolean>(false);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ tone: 'success' | 'error' | 'info'; text: string } | null>(null);
  const [createdSubtasks, setCreatedSubtasks] = useState<{ key: string; summary: string }[]>([]);
  const [a2aSynced, setA2aSynced] = useState<boolean>(false);
  const [copiedPhase, setCopiedPhase] = useState<boolean>(false);
  const [dragActive, setDragActive] = useState<boolean>(false);
  const [selectedSampleId, setSelectedSampleId] = useState<string>(SAMPLE_PRODUCTION_OUTAGE.id);
  const [ticketSql, setTicketSql] = useState<SqlSource | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const inForge = isRunningInsideForgeIframe();
  const [loadingContext, setLoadingContext] = useState<boolean>(() => isRunningInsideForgeIframe());
  const canAutoRewrite = report.plan.applicable && !report.failClosed;
  const hidden = hidesTables(report.findings);
  const unreadable = hasUnreadableSql(report.findings);

  useEffect(() => {
    if (!canAutoRewrite && graphMode === 'after') {
      setGraphMode('before');
    }
  }, [canAutoRewrite, graphMode]);

  useEffect(() => {
    if (!inForge) return;
    let cancelled = false;

    // Synchronize panel theme with host Jira light/dark mode via Forge view.theme
    // plus getContext().theme.colorMode fallback for immediate first-paint sync
    import('@forge/bridge')
      .then(async (bridge) => {
        try {
          await bridge.view?.theme?.enable?.();
        } catch {
          // Fall through to getContext colorMode check
        }
        try {
          const viewCtx = (await bridge.view?.getContext?.()) as
            | { theme?: { colorMode?: string } }
            | undefined;
          const colorMode = viewCtx?.theme?.colorMode;
          if (!cancelled && (colorMode === 'dark' || colorMode === 'light')) {
            if (!document.documentElement.getAttribute('data-color-mode')) {
              document.documentElement.setAttribute('data-color-mode', colorMode);
            }
          }
        } catch {
          // Ignore outside Forge host
        }
      })
      .catch(() => {});

    invokeForge<PanelContextResponse>('getPanelContext')
      .then((ctx) => {
        if (cancelled || !ctx) return;
        setIssueKey(ctx.issueKey || '');
        const onTicket: SqlSource | null = ctx.detectedSql?.migrationSql
          ? {
              migrationSql: ctx.detectedSql.migrationSql,
              schemaSql: ctx.detectedSql.schemaSql ?? '',
              sourceName: ctx.detectedSql.sourceName || 'issue-migration.sql',
            }
          : null;
        setTicketSql(onTicket);
        if (ctx.savedState?.report) {
          const saved = ctx.savedState.migrationSql ?? '';
          setReport(ctx.savedState.report);
          setMigrationSql(saved);
          // Explicitly clear sample schema when the ticket has no schemaSql
          setSchemaSql(ctx.savedState.schemaSql ?? '');
          setSourceName(ctx.savedState.sourceName || 'migration.sql');
          setPgVersion(ctx.savedState.pgVersion ?? 16);
          setCreatedSubtasks(ctx.savedState.createdSubtasks ?? []);
          setSelectedSampleId(sourceOf(saved, onTicket));
          setA2aSynced(ctx.synced === true);
          if (
            onTicket &&
            sourceOf(saved, onTicket) === OWN_SQL &&
            ctx.savedState.sourceName === onTicket.sourceName
          ) {
            setStatusMessage({
              tone: 'info',
              text: `The SQL on ${ctx.issueKey} has changed since this check. Choose "Ticket SQL" in the list to check the new version.`,
            });
          }
          return;
        }
        if (ctx.detectedSql?.migrationSql) {
          setMigrationSql(ctx.detectedSql.migrationSql);
          // Explicitly clear sample schema when the ticket has no schemaSql
          setSchemaSql(ctx.detectedSql.schemaSql ?? '');
          setSourceName(ctx.detectedSql.sourceName || 'issue-migration.sql');
          setSelectedSampleId(TICKET_SQL);
          const nextReport = analyzeMigration(ctx.detectedSql.migrationSql, {
            pgVersion: 16,
            schemaSql: ctx.detectedSql.schemaSql || undefined,
            sourceName: ctx.detectedSql.sourceName || 'issue-migration.sql',
          });
          setReport(nextReport);
          const skipped = ctx.detectedSql.skippedAttachments ?? [];
          setStatusMessage({
            tone: skipped.length > 0 ? 'error' : 'info',
            text:
              ctx.detectedSql.attachmentNames.length > 0
                ? `Loaded attached SQL: ${ctx.detectedSql.attachmentNames.join(', ')}${skipped.length > 0 ? ` (skipped: ${skipped.join(', ')})` : ''}`
                : `Extracted SQL from ${ctx.issueKey} description.`,
          });
        } else if (ctx.issueKey) {
          setStatusMessage({
            tone: 'info',
            text: `No SQL detected on ${ctx.issueKey} yet. Showing built-in sample outage migration so you can test immediately, or upload/paste your own .sql.`,
          });
        }
      })
      .catch(() => {
        // Standalone fallback already initialized with sample data
      })
      .finally(() => {
        if (!cancelled) setLoadingContext(false);
      });

    return () => {
      cancelled = true;
    };
  }, [inForge]);

  const executeAudit = useCallback(
    async (nextMigration: string, nextSchema: string, nextVer: PgVersion, nextSource: string) => {
      if (!nextMigration.trim()) {
        setStatusMessage({ tone: 'error', text: 'Paste or upload PostgreSQL DDL before running analysis.' });
        return;
      }
      setBusy(true);
      setStatusMessage(null);
      try {
        if (inForge) {
          const res = await invokeForge<{
            ok: boolean;
            report?: AuditReport;
            savedState?: SavedIssueState;
            synced?: boolean;
            error?: string;
          }>('runAudit', {
            migrationSql: nextMigration,
            schemaSql: nextSchema,
            pgVersion: nextVer,
            sourceName: nextSource,
          });
          if (res?.ok && res.report) {
            setReport(res.report);
            setCreatedSubtasks(res.savedState?.createdSubtasks ?? []);
            setA2aSynced(res.synced === true);
            setGraphMode('before');
            setStatusMessage({
              tone: res.report.verdict === 'SAFE' ? 'success' : 'info',
              text: `Analyzed ${res.report.statementCount} statement(s) for PostgreSQL ${nextVer}. Saved audit state to ${issueKey || 'ticket'}.`,
            });
            return;
          }
        }
        const localReport = analyzeMigration(nextMigration, {
          pgVersion: nextVer,
          schemaSql: nextSchema || undefined,
          sourceName: nextSource,
        });
        setReport(localReport);
        setGraphMode('before');
        setStatusMessage({
          tone: localReport.verdict === 'SAFE' ? 'success' : 'info',
          text: `Analyzed ${localReport.statementCount} statement(s) deterministically for PostgreSQL ${nextVer}.`,
        });
      } catch (err) {
        setStatusMessage({
          tone: 'error',
          text: err instanceof Error ? err.message : 'Failed to run DDL lock audit.',
        });
      } finally {
        setBusy(false);
      }
    },
    [inForge, issueKey],
  );

  const handleLoadSample = (sampleId: string) => {
    const sample = BUILTIN_SAMPLES.find((s) => s.id === sampleId) ?? SAMPLE_PRODUCTION_OUTAGE;
    setSelectedSampleId(sample.id);
    setMigrationSql(sample.migrationSql);
    setSchemaSql(sample.schemaSql);
    setPgVersion(sample.pgVersion);
    setSourceName(`${sample.id}.sql`);
    setCreatedSubtasks([]);
    void executeAudit(sample.migrationSql, sample.schemaSql, sample.pgVersion, `${sample.id}.sql`);
  };

  const handleLoadTicketSql = () => {
    if (!ticketSql) return;
    setSelectedSampleId(TICKET_SQL);
    setMigrationSql(ticketSql.migrationSql);
    setSchemaSql(ticketSql.schemaSql);
    setSourceName(ticketSql.sourceName);
    void executeAudit(ticketSql.migrationSql, ticketSql.schemaSql, pgVersion, ticketSql.sourceName);
  };

  const handleFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    let nextMigration = migrationSql;
    let nextSchema = schemaSql;
    let nextSource = sourceName;
    const rejected: string[] = [];

    for (const file of Array.from(files).slice(0, 4)) {
      if (file.size > MAX_UPLOAD_BYTES) {
        rejected.push(`${file.name} (>256KB limit)`);
        continue;
      }
      const content = await file.text();
      if (/schema/i.test(file.name)) {
        nextSchema = content;
      } else {
        nextMigration = content;
        nextSource = file.name;
      }
    }

    if (rejected.length > 0) {
      setStatusMessage({
        tone: 'error',
        text: `Skipped oversized SQL file(s): ${rejected.join(', ')}. Split files under 256 KB to guarantee full parsing.`,
      });
      if (nextMigration === migrationSql && nextSchema === schemaSql) return;
    }

    setMigrationSql(nextMigration);
    setSchemaSql(nextSchema);
    setSourceName(nextSource);
    setSelectedSampleId(sourceOf(nextMigration, ticketSql));
    await executeAudit(nextMigration, nextSchema, pgVersion, nextSource);
  };

  const handleCreateSubtasks = async () => {
    if (!canAutoRewrite) {
      setStatusMessage({
        tone: 'error',
        text: 'Option A is disabled for fail-closed or non-rewritable DDL. Use Option B or Option C.',
      });
      return;
    }
    setActionBusy('A');
    setStatusMessage(null);
    try {
      if (inForge) {
        const res = await invokeForge<{
          ok: boolean;
          alreadyExisted?: boolean;
          partial?: boolean;
          createdSubtasks?: { key: string; summary: string }[];
          error?: string;
        }>('createExpandContractSubtasks', {
          migrationSql,
          schemaSql,
          pgVersion,
          sourceName,
        });
        if (res?.createdSubtasks && res.createdSubtasks.length > 0) {
          setCreatedSubtasks(res.createdSubtasks);
        }
        if (res?.ok && res.createdSubtasks && res.createdSubtasks.length > 0) {
          setGraphMode('after');
          setStatusMessage({
            tone: 'success',
            text: res.alreadyExisted
              ? `3 Expand-Contract sub-tasks already exist for this migration: ${res.createdSubtasks.map((s) => s.key).join(', ')}.`
              : `Created ${res.createdSubtasks.length} sequenced Expand-Contract Jira sub-tasks: ${res.createdSubtasks.map((s) => s.key).join(', ')}.`,
          });
          return;
        }
        setStatusMessage({
          tone: 'error',
          text: res?.error || 'Could not create Jira sub-tasks in this project.',
        });
      } else {
        const preview = report.plan.phases.map((p) => ({
          key: `Phase ${p.phaseNumber}/3`,
          summary: p.subtaskSummary,
        }));
        setCreatedSubtasks(preview);
        setStatusMessage({
          tone: 'info',
          text: 'Standalone preview: generated 3 Expand-Contract sub-task payloads. Open inside Jira to create linked sub-tasks.',
        });
      }
    } finally {
      setActionBusy(null);
    }
  };

  const handleDecisionAction = async (decision: 'B' | 'C') => {
    setActionBusy(decision);
    setStatusMessage(null);
    try {
      if (inForge) {
        const res = await invokeForge<{ ok: boolean; error?: string }>('applyDecisionAction', {
          decision,
          migrationSql,
          schemaSql,
          pgVersion,
          sourceName,
        });
        if (res?.ok) {
          setStatusMessage({
            tone: 'success',
            text:
              decision === 'B'
                ? 'Option B applied: posted SET lock_timeout = 2s guardrail SQL comment to this issue.'
                : 'Option C logged: recorded accountable DBA maintenance-window waiver template on this issue.',
          });
          return;
        }
        setStatusMessage({ tone: 'error', text: res?.error || 'Could not record decision on issue.' });
      } else {
        setStatusMessage({
          tone: 'info',
          text:
            decision === 'B'
              ? 'Standalone preview: generated SET lock_timeout = 2s and statement_timeout = 30s guardrail wrapper.'
              : 'Standalone preview: generated accountable DBA maintenance-window waiver template.',
        });
      }
    } finally {
      setActionBusy(null);
    }
  };

  const handleCopySql = async (sql: string) => {
    try {
      await navigator.clipboard.writeText(sql);
      setCopiedPhase(true);
      setTimeout(() => setCopiedPhase(false), 1600);
    } catch {
      // Clipboard blocked in sandbox
    }
  };

  const handleDownloadSql = (filename: string, content: string) => {
    try {
      const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      // Download blocked in sandbox
    }
  };

  const activeArtifact =
    activePhase === 'B'
      ? {
          filename: 'guarded_migration.sql',
          title: 'Option B: Maintenance Timeout Guardrails',
          deployOrderNote: 'Aborts DDL cleanly after 2s instead of amplifying into a connection-pool outage.',
          badgeText: 'lock_timeout=2s | statement_timeout=30s',
          sql: report.plan.guardedWrapperSql,
        }
      : activePhase === 'C'
        ? {
            filename: 'dba_waiver.txt',
            title: 'Option C: Accountable DBA Maintenance-Window Waiver',
            deployOrderNote: 'Recorded on this Jira ticket; DBA approver must complete window and rollback fields.',
            badgeText: 'Audit Trail Template',
            sql: report.plan.waiverTemplate,
          }
        : (() => {
            const p = report.plan.phases[Number(activePhase) as 0 | 1 | 2];
            return {
              filename: p.filename,
              title: p.title,
              deployOrderNote: p.deployOrderNote,
              badgeText: `${p.lockLevel} | ${p.runInTransaction ? 'Transactional' : 'No-Tx Required'}`,
              sql: p.sql,
            };
          })();

  const showingAfter = graphMode === 'after' && canAutoRewrite;
  const displayedVerdict = showingAfter ? report.postRewriteVerdict : report.verdict;
  const displayedScore = showingAfter ? report.postRewriteSafetyScore : report.safetyScore;
  const displayedLock = showingAfter ? report.postRewriteHighestLock : report.highestLock;
  // A safe Phase 1 still takes ACCESS EXCLUSIVE for catalog-only changes such as ADD COLUMN
  const briefLock =
    showingAfter && displayedVerdict === 'SAFE' && displayedLock === 'ACCESS EXCLUSIVE';

  if (loadingContext) {
    return (
      <div className="ls-shell">
        <header className="ls-header">
          <div className="ls-brand">
            <div className="ls-title-group">
              <h1 className="ls-title">LockSmith DDL Audit</h1>
              <span className="ls-subtitle">Syncing PostgreSQL audit state from Jira issue...</span>
            </div>
          </div>
        </header>
        <div className="ls-banner" role="status">
          Loading issue migration context and @LockSmith A2A state...
        </div>
      </div>
    );
  }

  return (
    <div
      className="ls-shell"
      onDragOver={(e) => {
        e.preventDefault();
        setDragActive(true);
      }}
      onDragLeave={() => setDragActive(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragActive(false);
        void handleFiles(e.dataTransfer.files);
      }}
    >
      {/* Header */}
      <header className="ls-header">
        <div className="ls-brand">
          <svg className="ls-logo" viewBox="0 0 128 128" aria-hidden="true">
            <rect width="128" height="128" rx="26" fill="#0C66E4" />
            <ellipse cx="52" cy="40" rx="26" ry="9" fill="none" stroke="#FFFFFF" strokeWidth="6" />
            <path
              d="M26 40v42c0 5 11.6 9 26 9 4.5 0 8.8-.4 12.5-1.1"
              fill="none"
              stroke="#FFFFFF"
              strokeWidth="6"
              strokeLinecap="round"
            />
            <path d="M78 40v17" fill="none" stroke="#FFFFFF" strokeWidth="6" strokeLinecap="round" />
            <rect x="66" y="68" width="38" height="32" rx="7" fill="#FFFFFF" />
            <path d="M75 68v-8a10 10 0 0 1 20 0v8" fill="none" stroke="#FFFFFF" strokeWidth="6" strokeLinecap="round" />
            <circle cx="85" cy="82" r="4.5" fill="#0747A6" />
            <rect x="83" y="84" width="4" height="9" rx="2" fill="#0747A6" />
          </svg>
          <div className="ls-title-group">
            <h1 className="ls-title">LockSmith DDL Audit</h1>
            <span className="ls-subtitle">
              PostgreSQL {pgVersion} MVCC lock cascade auditor &amp; Expand-Contract rewriter
              {issueKey ? ` (${issueKey})` : ''}
            </span>
          </div>
        </div>
        <div className="ls-header-meta">
          {a2aSynced && <span className="ls-pill ls-pill-blue">Synced with @LockSmith</span>}
          <span className={verdictPillClass(displayedVerdict)} data-testid="verdict-badge">
            {showingAfter ? `Phase 1 ${displayedVerdict}` : displayedVerdict}
          </span>
          <span className="ls-pill ls-pill-neutral" data-testid="score-badge">
            {showingAfter
              ? `Score ${report.safetyScore} -> ${displayedScore}/100`
              : `Score ${displayedScore}/100`}
          </span>
          <span
            className={
              briefLock
                ? 'ls-pill ls-pill-neutral'
                : displayedLock === 'ACCESS EXCLUSIVE'
                  ? 'ls-pill ls-pill-crimson'
                  : displayedLock === 'SHARE' || displayedLock === 'SHARE ROW EXCLUSIVE'
                    ? 'ls-pill ls-pill-amber'
                    : 'ls-pill ls-pill-green'
            }
          >
            {briefLock ? 'ACCESS EXCLUSIVE (brief)' : displayedLock}
          </span>
        </div>
      </header>

      {/* Action Toolbar */}
      <div className="ls-toolbar">
        <div className="ls-toolbar-left">
          <button
            type="button"
            className="ls-btn ls-btn-primary"
            disabled={busy}
            onClick={() => {
              void executeAudit(migrationSql, schemaSql, pgVersion, sourceName);
              setActiveTab('phases');
            }}
            data-testid="run-audit-btn"
          >
            {busy ? 'Analyzing...' : 'Analyze & Generate 3-Phase SQL'}
          </button>
          <button
            type="button"
            className="ls-btn"
            onClick={() => handleLoadSample(SAMPLE_PRODUCTION_OUTAGE.id)}
            data-testid="load-sample-btn"
          >
            Load Sample Outage
          </button>
          <button
            type="button"
            className="ls-btn"
            onClick={() => fileInputRef.current?.click()}
          >
            Upload .sql
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".sql,text/plain"
            multiple
            style={{ display: 'none' }}
            onChange={(e) => void handleFiles(e.target.files)}
          />
        </div>

        <div className="ls-toolbar-right">
          <select
            aria-label="Sample migration preset"
            className="ls-select"
            value={selectedSampleId}
            onChange={(e) => {
              if (e.target.value === TICKET_SQL) handleLoadTicketSql();
              else if (e.target.value !== OWN_SQL) handleLoadSample(e.target.value);
            }}
          >
            {ticketSql && <option value={TICKET_SQL}>Ticket SQL ({ticketSql.sourceName})</option>}
            {selectedSampleId === OWN_SQL && <option value={OWN_SQL}>Your SQL ({sourceName})</option>}
            {BUILTIN_SAMPLES.map((s) => (
              <option key={s.id} value={s.id}>
                Preset: {s.label}
              </option>
            ))}
          </select>
          <select
            aria-label="PostgreSQL target version"
            className="ls-select"
            value={pgVersion}
            onChange={(e) => {
              const v = Number(e.target.value) as PgVersion;
              setPgVersion(v);
              void executeAudit(migrationSql, schemaSql, v, sourceName);
            }}
          >
            <option value={17}>PG 17</option>
            <option value={16}>PG 16</option>
            <option value={15}>PG 15</option>
            <option value={14}>PG 14</option>
          </select>
        </div>
      </div>

      {statusMessage && (
        <div
          className={`ls-banner ${
            statusMessage.tone === 'success'
              ? 'ls-banner-success'
              : statusMessage.tone === 'error'
                ? 'ls-banner-error'
                : ''
          }`}
          role="status"
        >
          {statusMessage.text}
        </div>
      )}

      {/* KPI Metrics */}
      <section className="ls-kpi-strip" aria-label="Migration audit summary metrics">
        <div className="ls-kpi">
          <span className="ls-kpi-label">Critical / High Findings</span>
          <span
            className={`ls-kpi-value ${report.metrics.criticalCount > 0 ? 'ls-kpi-value-crimson' : 'ls-kpi-value-green'}`}
          >
            {report.metrics.criticalCount} / {report.metrics.highCount}
          </span>
        </div>
        <div className="ls-kpi">
          <span className="ls-kpi-label">FK Cascade Blast Radius</span>
          <span
            className={`ls-kpi-value ${report.metrics.tablesCascaded > 0 ? 'ls-kpi-value-amber' : hidden ? '' : 'ls-kpi-value-green'}`}
          >
            {hidden && report.metrics.tablesDirectlyLocked === 0
              ? "Can't tell"
              : `${hidden ? 'At least ' : ''}${report.metrics.tablesDirectlyLocked} direct, ${report.metrics.tablesCascaded} cascaded`}
          </span>
        </div>
        <div className="ls-kpi">
          <span className="ls-kpi-label">Full-Table Rewrites</span>
          <span
            className={`ls-kpi-value ${report.metrics.tableRewrites > 0 ? 'ls-kpi-value-crimson' : unreadable ? '' : 'ls-kpi-value-green'}`}
          >
            {unreadable && report.metrics.tableRewrites === 0 ? "Can't tell" : report.metrics.tableRewrites}
          </span>
        </div>
        <div className="ls-kpi">
          <span className="ls-kpi-label">Rolling-Deploy Breaks</span>
          <span
            className={`ls-kpi-value ${report.metrics.rollingDeployBreaks > 0 ? 'ls-kpi-value-crimson' : unreadable ? '' : 'ls-kpi-value-green'}`}
          >
            {unreadable && report.metrics.rollingDeployBreaks === 0 ? "Can't tell" : report.metrics.rollingDeployBreaks}
          </span>
        </div>
      </section>

      {/* Interactive ER Lock Cascade Graph */}
      <section className="ls-section">
        <div className="ls-section-head">
          <h2 className="ls-section-title">Interactive ER Lock Cascade Graph</h2>
          <div className="ls-segmented" role="group" aria-label="Lock cascade graph state">
            <button
              type="button"
              className="ls-seg-btn"
              aria-pressed={!showingAfter}
              onClick={() => setGraphMode('before')}
              data-testid="graph-before-btn"
            >
              Original Migration
            </button>
            <button
              type="button"
              className="ls-seg-btn"
              aria-pressed={showingAfter}
              disabled={!canAutoRewrite}
              title={
                canAutoRewrite
                  ? 'Inspect Phase 1 Expand-Contract lock reduction'
                  : 'Disabled because this migration requires manual DBA review'
              }
              onClick={() => setGraphMode('after')}
              data-testid="graph-after-btn"
            >
              After Expand-Contract (Phase 1)
            </button>
          </div>
        </div>
        <CascadeGraphSvg
          graph={report.cascadeGraph}
          mode={showingAfter ? 'after' : 'before'}
          briefLock={briefLock}
        />
      </section>

      {/* Tabbed Results Workspace */}
      <section className="ls-section">
        <div className="ls-tabs" role="tablist" aria-label="LockSmith audit details">
          <button
            type="button"
            role="tab"
            className="ls-tab"
            aria-selected={activeTab === 'findings'}
            onClick={() => setActiveTab('findings')}
            data-testid="tab-findings"
          >
            Findings ({report.findings.length})
          </button>
          <button
            type="button"
            role="tab"
            className="ls-tab"
            aria-selected={activeTab === 'phases'}
            onClick={() => setActiveTab('phases')}
            data-testid="tab-phases"
          >
            3-Phase Expand-Contract SQL
          </button>
          <button
            type="button"
            role="tab"
            className="ls-tab"
            aria-selected={activeTab === 'input'}
            onClick={() => setActiveTab('input')}
            data-testid="tab-input"
          >
            Migration &amp; Schema SQL ({sourceName})
          </button>
        </div>

        <div className="ls-tab-body">
          {activeTab === 'findings' && (
            <div className="ls-findings-list">
              {report.findings.length === 0 ? (
                <div className="ls-banner ls-banner-success">
                  Zero blocking locks, zero table rewrites, and zero rolling-deploy breakages detected for PostgreSQL {report.pgVersion}.
                </div>
              ) : (
                report.findings.map((f) => (
                  <article key={f.id} className="ls-finding-row">
                    <div className="ls-finding-top">
                      <span className="ls-finding-title">
                        <span className="ls-code-inline">{f.id}</span> L{f.lineStart}: {f.title}
                      </span>
                      <div className="ls-finding-tags">
                        <span className={severityPillClass(f.severity)}>{f.severity}</span>
                        <span className="ls-pill ls-pill-neutral">{f.lockLevel}</span>
                        {f.tableRewrite && <span className="ls-pill ls-pill-crimson">Rewrite</span>}
                        {f.rollingDeployBreak && <span className="ls-pill ls-pill-amber">Breaks N-1</span>}
                        {f.requiresManualDbaReview && (
                          <span className="ls-pill ls-pill-crimson">Manual DBA Review</span>
                        )}
                      </div>
                    </div>
                    <p className="ls-finding-desc">{f.explanation}</p>
                    <p className="ls-finding-fix">
                      <strong>Safe path:</strong> {f.recommendation}
                    </p>
                  </article>
                ))
              )}
            </div>
          )}

          {activeTab === 'phases' && (
            <div>
              {!canAutoRewrite && (
                <div className="ls-banner ls-banner-error" style={{ marginBottom: 10 }}>
                  {report.failClosed
                    ? 'Fail-closed safety gate active: automated Option A 3-phase rewrite is withheld until a DBA reviews the flagged statements. Use Option B (lock_timeout wrapper) or Option C (DBA waiver).'
                    : report.plan.summary}
                </div>
              )}

              <div className="ls-phase-tabs">
                <div className="ls-segmented" role="group" aria-label="Expand-Contract phase selector">
                  {report.plan.phases.map((p, idx) => (
                    <button
                      key={p.filename}
                      type="button"
                      className="ls-seg-btn"
                      aria-pressed={activePhase === String(idx)}
                      onClick={() => setActivePhase(String(idx) as '0' | '1' | '2')}
                      data-testid={`phase-btn-${idx + 1}`}
                    >
                      {p.filename}
                    </button>
                  ))}
                  <button
                    type="button"
                    className="ls-seg-btn"
                    aria-pressed={activePhase === 'B'}
                    onClick={() => setActivePhase('B')}
                    data-testid="phase-btn-b"
                  >
                    Option B Wrapper
                  </button>
                  <button
                    type="button"
                    className="ls-seg-btn"
                    aria-pressed={activePhase === 'C'}
                    onClick={() => setActivePhase('C')}
                    data-testid="phase-btn-c"
                  >
                    Option C Waiver
                  </button>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    type="button"
                    className="ls-btn"
                    disabled={!canAutoRewrite && activePhase !== 'B' && activePhase !== 'C'}
                    onClick={() => void handleCopySql(activeArtifact.sql)}
                  >
                    {copiedPhase ? 'Copied' : `Copy ${activeArtifact.filename}`}
                  </button>
                  <button
                    type="button"
                    className="ls-btn"
                    disabled={!canAutoRewrite && activePhase !== 'B' && activePhase !== 'C'}
                    onClick={() => handleDownloadSql(activeArtifact.filename, activeArtifact.sql)}
                  >
                    Download
                  </button>
                </div>
              </div>

              <div className="ls-phase-meta">
                <span>
                  <strong>{activeArtifact.title}:</strong> {activeArtifact.deployOrderNote}
                </span>
                <span className={canAutoRewrite ? 'ls-pill ls-pill-green' : 'ls-pill ls-pill-amber'}>
                  {activeArtifact.badgeText}
                </span>
              </div>

              <pre className="ls-sql-pre" data-testid="phase-sql-output">
                <code>{activeArtifact.sql}</code>
              </pre>

              <div className="ls-gate-bar">
                <span className="ls-subtitle">
                  Human-in-the-loop remediation (or assign this issue to <strong>@LockSmith</strong>):
                </span>
                <div className="ls-gate-actions">
                  <button
                    type="button"
                    className="ls-btn ls-btn-primary"
                    disabled={actionBusy !== null || !canAutoRewrite}
                    title={
                      canAutoRewrite
                        ? 'Create 3 sequenced Jira sub-tasks for Expand, Backfill, and Contract'
                        : 'Disabled because this migration requires manual DBA review (fail-closed)'
                    }
                    onClick={() => void handleCreateSubtasks()}
                    data-testid="option-a-btn"
                  >
                    {!canAutoRewrite
                      ? 'Option A Disabled (Manual Review)'
                      : actionBusy === 'A'
                        ? 'Creating 3 Sub-Tasks...'
                        : 'Option A: Create 3 Sequenced Sub-Tasks'}
                  </button>
                  <button
                    type="button"
                    className="ls-btn"
                    disabled={actionBusy !== null}
                    onClick={() => void handleDecisionAction('B')}
                    data-testid="option-b-btn"
                  >
                    {actionBusy === 'B' ? 'Applying...' : 'Option B: lock_timeout Guardrails'}
                  </button>
                  <button
                    type="button"
                    className="ls-btn"
                    disabled={actionBusy !== null}
                    onClick={() => void handleDecisionAction('C')}
                    data-testid="option-c-btn"
                  >
                    {actionBusy === 'C' ? 'Logging...' : 'Option C: Log DBA Waiver'}
                  </button>
                </div>
              </div>

              {createdSubtasks.length > 0 && (
                <div className="ls-subtask-list" data-testid="created-subtasks">
                  {createdSubtasks.map((st) => (
                    <div key={st.key} className="ls-subtask-chip">
                      <span className="ls-subtask-key">{st.key}</span>
                      <span>{st.summary}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {activeTab === 'input' && (
            <div className="ls-editor-grid">
              <div>
                <div className="ls-field-label">
                  <span>Migration SQL ({sourceName})</span>
                  <span>Drop any .sql file anywhere on panel (max 256 KB)</span>
                </div>
                <textarea
                  aria-label="Migration SQL"
                  className={`ls-textarea ${dragActive ? 'ls-dropzone-active' : ''}`}
                  value={migrationSql}
                  onChange={(e) => {
                    setMigrationSql(e.target.value);
                    setSelectedSampleId(sourceOf(e.target.value, ticketSql));
                  }}
                  spellCheck={false}
                />
              </div>
              <div>
                <div className="ls-field-label">
                  <span>Optional schema.sql (for FK Cascade Graph &amp; column types)</span>
                  <button
                    type="button"
                    className="ls-btn ls-btn-subtle"
                    onClick={() => void executeAudit(migrationSql, schemaSql, pgVersion, sourceName)}
                  >
                    Re-analyze
                  </button>
                </div>
                <textarea
                  aria-label="Schema SQL"
                  className={`ls-textarea ${dragActive ? 'ls-dropzone-active' : ''}`}
                  value={schemaSql}
                  onChange={(e) => setSchemaSql(e.target.value)}
                  spellCheck={false}
                />
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
};
