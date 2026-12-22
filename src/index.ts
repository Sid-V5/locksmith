import api, { route } from '@forge/api';
import Resolver from '@forge/resolver';
import {
  analyzeMigration,
  BUILTIN_SAMPLES,
  extractSqlFromText,
  extractTextFromAdf,
  isLockSmithComment,
  renderAuditMarkdown,
  type AuditReport,
  type PgVersion,
} from '@locksmith/core';

const ISSUE_STATE_PROPERTY_KEY = 'locksmith-a2a-state';
// Checks run by hand in the panel. Kept apart, so trying a sample never replaces the agent's result.
const PANEL_STATE_PROPERTY_KEY = 'locksmith-panel-state';
const MAX_PROPERTY_BYTES = 30_000;
const MAX_SQL_FILE_BYTES = 256 * 1024;

interface CreatedSubtaskRef {
  phaseNumber?: number;
  key: string;
  summary: string;
}

interface PanelStoredState {
  version: 1;
  taskId: string;
  contextId: string;
  tenantId: string;
  issueKey: string;
  projectKey: string;
  pgVersion?: PgVersion;
  stage: 'awaiting_sql' | 'awaiting_decision' | 'completed' | 'canceled';
  decision?: 'A' | 'B' | 'C' | 'UNKNOWN';
  sourceName: string;
  migrationSql: string;
  migrationSqlTruncated?: boolean;
  schemaSql?: string;
  report?: AuditReport;
  createdSubtasks: CreatedSubtaskRef[];
  waiverActor?: string;
  updatedAt: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function normalizePgVersion(raw: unknown): PgVersion {
  const n = Number(raw ?? 16);
  return n === 14 || n === 15 || n === 16 || n === 17 ? n : 16;
}

function makeAdfDoc(heading: string, paragraphs: string[], sqlBlock?: string): Record<string, unknown> {
  const content: Record<string, unknown>[] = [
    {
      type: 'heading',
      attrs: { level: 3 },
      content: [{ type: 'text', text: heading }],
    },
    ...paragraphs
      .filter((p) => p.trim().length > 0)
      .map((text) => ({
        type: 'paragraph',
        content: [{ type: 'text', text }],
      })),
  ];

  if (sqlBlock && sqlBlock.trim().length > 0) {
    const trimmed = sqlBlock.trim();
    const CHUNK_SIZE = 15_000;
    for (let offset = 0; offset < trimmed.length; offset += CHUNK_SIZE) {
      content.push({
        type: 'codeBlock',
        attrs: { language: 'sql' },
        content: [{ type: 'text', text: trimmed.slice(offset, offset + CHUNK_SIZE) }],
      });
    }
  }

  return {
    type: 'doc',
    version: 1,
    content,
  };
}

function trimStateForProperty(state: PanelStoredState): PanelStoredState {
  const clone: PanelStoredState = { ...state };
  if (Buffer.byteLength(JSON.stringify(clone), 'utf8') <= MAX_PROPERTY_BYTES) {
    return clone;
  }
  // Omit report first since it is 100% deterministically recomputed from migrationSql + schemaSql
  delete clone.report;
  if (Buffer.byteLength(JSON.stringify(clone), 'utf8') <= MAX_PROPERTY_BYTES) {
    return clone;
  }
  if (clone.schemaSql && clone.schemaSql.length > 6000) {
    clone.schemaSql = clone.schemaSql.slice(0, 6000);
    clone.migrationSqlTruncated = true;
  }
  if (clone.migrationSql.length > 10000) {
    clone.migrationSql = clone.migrationSql.slice(0, 10000);
    clone.migrationSqlTruncated = true;
  }
  return clone;
}

function rehydrateStoredReport(state: PanelStoredState): PanelStoredState {
  if (state.migrationSqlTruncated) {
    const sanitized = {
      ...state,
      createdSubtasks: Array.isArray(state.createdSubtasks) ? state.createdSubtasks : [],
    };
    delete sanitized.report;
    return sanitized;
  }
  if (typeof state.migrationSql === 'string' && state.migrationSql.trim().length > 0) {
    const pgVersion = normalizePgVersion(state.pgVersion ?? state.report?.pgVersion);
    return {
      ...state,
      pgVersion,
      report: analyzeMigration(state.migrationSql, {
        pgVersion,
        schemaSql: typeof state.schemaSql === 'string' ? state.schemaSql : undefined,
        sourceName: state.sourceName || 'migration.sql',
      }),
      createdSubtasks: Array.isArray(state.createdSubtasks) ? state.createdSubtasks : [],
    };
  }
  const sanitized = {
    ...state,
    createdSubtasks: Array.isArray(state.createdSubtasks) ? state.createdSubtasks : [],
  };
  delete sanitized.report;
  return sanitized;
}

async function writeProperty(issueKey: string, propertyKey: string, value: unknown): Promise<boolean> {
  const res = await api.asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}/properties/${propertyKey}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
    },
  );
  return Boolean(res?.ok);
}

async function savePanelState(issueKey: string, state: PanelStoredState): Promise<boolean> {
  return writeProperty(issueKey, PANEL_STATE_PROPERTY_KEY, trimStateForProperty(state)).catch(
    () => false,
  );
}

async function readProperty(
  issueKey: string,
  propertyKey: string,
): Promise<Record<string, unknown> | null> {
  const res = await api.asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}/properties/${propertyKey}`,
    { method: 'GET', headers: { Accept: 'application/json' } },
  );
  if (!res?.ok) return null;
  const val = asRecord(asRecord(await res.json()).value);
  return typeof val.issueKey === 'string' || typeof val.taskId === 'string' ? val : null;
}

/** The agent's result and the last check run by hand in the panel. */
async function loadStates(
  issueKey: string,
): Promise<{ agent: PanelStoredState | null; panel: PanelStoredState | null }> {
  const [agent, panel] = await Promise.all(
    [ISSUE_STATE_PROPERTY_KEY, PANEL_STATE_PROPERTY_KEY].map(async (key) => {
      const val = await readProperty(issueKey, key).catch(() => null);
      return val ? rehydrateStoredReport(val as unknown as PanelStoredState) : null;
    }),
  );
  return { agent, panel };
}

/** True when this is the check the agent made: same SQL, same schema, same PostgreSQL version. */
function isAgentCheck(
  agent: PanelStoredState | null,
  check: { migrationSql: string; schemaSql?: string; pgVersion?: PgVersion },
): boolean {
  return (
    agent !== null &&
    !String(agent.taskId ?? '').startsWith('panel-') &&
    Boolean(agent.migrationSql?.trim()) &&
    agent.migrationSql.trim() === check.migrationSql.trim() &&
    (agent.schemaSql ?? '').trim() === (check.schemaSql ?? '').trim() &&
    normalizePgVersion(agent.pgVersion) === normalizePgVersion(check.pgVersion)
  );
}

/** Sub-tasks this SQL already has, whether the agent or the panel created them. */
function subtasksForSql(
  states: { agent: PanelStoredState | null; panel: PanelStoredState | null },
  migrationSql: string,
): CreatedSubtaskRef[] {
  const byKey = new Map<string, CreatedSubtaskRef>();
  for (const state of [states.agent, states.panel]) {
    if (!state?.migrationSql?.trim() || state.migrationSql.trim() !== migrationSql.trim()) continue;
    for (const subtask of state.createdSubtasks) byKey.set(subtask.key, subtask);
  }
  return [...byKey.values()];
}

/** Leaves out sub-tasks that have been deleted since. */
async function keepExistingSubtasks(subtasks: CreatedSubtaskRef[]): Promise<CreatedSubtaskRef[]> {
  const checked = await Promise.all(
    subtasks.map(async (subtask) => {
      const res = await api
        .asUser()
        .requestJira(route`/rest/api/3/issue/${subtask.key}?fields=parent`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
        });
      return res?.status === 404 ? null : subtask;
    }),
  );
  return checked.filter((s): s is CreatedSubtaskRef => s !== null);
}

async function readIssueSqlAttachments(issueKey: string): Promise<{
  projectKey: string;
  summary: string;
  migrationSql: string;
  schemaSql?: string;
  sourceName: string;
  attachmentNames: string[];
  skippedAttachments: string[];
}> {
  const res = await api.asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}?fields=summary,description,attachment,comment,project`,
    { method: 'GET', headers: { Accept: 'application/json' } },
  );
  if (!res.ok) {
    return {
      projectKey: issueKey.split('-')[0] || 'PROJ',
      summary: '',
      migrationSql: '',
      sourceName: `${issueKey}.sql`,
      attachmentNames: [],
      skippedAttachments: [],
    };
  }

  const issue = asRecord(await res.json());
  const fields = asRecord(issue.fields);
  const projectKey =
    typeof asRecord(fields.project).key === 'string'
      ? String(asRecord(fields.project).key)
      : issueKey.split('-')[0] || 'PROJ';
  const summary = typeof fields.summary === 'string' ? fields.summary : '';
  const descriptionText = extractTextFromAdf(fields.description);
  const commentsArr = Array.isArray(asRecord(fields.comment).comments)
    ? (asRecord(fields.comment).comments as unknown[])
    : [];
  const commentsText = commentsArr
    .map((c) => extractTextFromAdf(asRecord(c).body))
    .filter((text) => text && !isLockSmithComment(text))
    .slice(-5)
    .join('\n\n');

  const attachments = Array.isArray(fields.attachment) ? fields.attachment : [];
  const allSqlAtts = attachments
    .map(asRecord)
    .filter(
      (att) =>
        typeof att.filename === 'string' &&
        att.filename.toLowerCase().endsWith('.sql'),
    );

  const sqlAtts: Record<string, unknown>[] = [];
  const skippedAttachments: string[] = [];
  for (const att of allSqlAtts) {
    const filename = String(att.filename);
    if (typeof att.size === 'number' && att.size > MAX_SQL_FILE_BYTES) {
      skippedAttachments.push(`${filename} (>256KB limit)`);
    } else if (sqlAtts.length >= 5) {
      skippedAttachments.push(`${filename} (exceeds 5-file limit)`);
    } else {
      sqlAtts.push(att);
    }
  }

  let attMigration = '';
  let attSchema = '';
  let attName = '';
  const attachmentNames: string[] = [];

  for (const att of sqlAtts) {
    const id = typeof att.id === 'string' ? att.id : '';
    const filename = String(att.filename);
    const contentRes = id
      ? await api.asUser().requestJira(route`/rest/api/3/attachment/content/${id}`, { method: 'GET' })
      : null;
    if (!contentRes?.ok) {
      skippedAttachments.push(`${filename} (could not be read)`);
    } else {
      const sqlBody = await contentRes.text();
      if (Buffer.byteLength(sqlBody, 'utf8') > MAX_SQL_FILE_BYTES) {
        skippedAttachments.push(`${filename} (>256KB limit)`);
        continue;
      }
      attachmentNames.push(filename);
      if (/schema/i.test(filename) && !attSchema) {
        attSchema = sqlBody;
      } else if (!attMigration) {
        attMigration = sqlBody;
        attName = filename;
      } else {
        attMigration += `\n\n-- ${filename}\n${sqlBody}`;
      }
    }
  }

  const fromBody = extractSqlFromText(`${descriptionText}\n\n${commentsText}`);

  return {
    projectKey,
    summary,
    migrationSql: (attMigration || fromBody.migrationSql).trim(),
    schemaSql: (attSchema || fromBody.schemaSql || '').trim() || undefined,
    sourceName: attName || (fromBody.migrationSql ? `${issueKey}-description.sql` : 'migration.sql'),
    attachmentNames,
    skippedAttachments,
  };
}

function findExistingPhaseSubtask(
  existing: CreatedSubtaskRef[],
  phaseNumber: number,
  expectedSummary: string,
): CreatedSubtaskRef | undefined {
  return existing.find(
    (s) =>
      s.phaseNumber === phaseNumber ||
      s.summary === expectedSummary ||
      s.summary.includes(`Phase ${phaseNumber}/3`),
  );
}

/**
 * Reusable Rovo Action (`audit-migration-sql`, verb GET).
 * Deterministic PostgreSQL 14-17 DDL lock auditor invocable by any Rovo Studio agent.
 */
export async function auditMigrationAction(payload: {
  migrationSql?: string;
  schemaSql?: string;
  pgVersion?: number;
}) {
  const migrationSql = typeof payload?.migrationSql === 'string' ? payload.migrationSql.trim() : '';
  const schemaSql = typeof payload?.schemaSql === 'string' ? payload.schemaSql.trim() : undefined;
  const pgVersion = normalizePgVersion(payload?.pgVersion);

  if (!migrationSql) {
    return {
      ok: false,
      error: 'Provide non-empty PostgreSQL DDL in migrationSql.',
    };
  }

  const report = analyzeMigration(migrationSql, {
    pgVersion,
    schemaSql,
    sourceName: 'rovo-action-input.sql',
  });

  return {
    ok: true,
    verdict: report.verdict,
    safetyScore: report.safetyScore,
    pgVersion: report.pgVersion,
    highestLock: report.highestLock,
    failClosed: report.failClosed,
    planApplicable: report.plan.applicable,
    requiresHumanGate: report.requiresHumanGate,
    metrics: report.metrics,
    directlyLockedTables: report.cascadeGraph.directlyLockedTables,
    cascadedTables: report.cascadeGraph.cascadedTables,
    findings: report.findings.map((f) => ({
      id: f.id,
      ruleCode: f.ruleCode,
      severity: f.severity,
      lockLevel: f.lockLevel,
      tableName: f.tableName,
      lineStart: f.lineStart,
      title: f.title,
      tableRewrite: f.tableRewrite,
      rollingDeployBreak: f.rollingDeployBreak,
      requiresManualDbaReview: f.requiresManualDbaReview,
      recommendation: f.recommendation,
    })),
    expandContractPhases: report.plan.phases.map((p) => ({
      phaseNumber: p.phaseNumber,
      filename: p.filename,
      title: p.title,
      lockLevel: p.lockLevel,
      runInTransaction: p.runInTransaction,
      deployOrderNote: p.deployOrderNote,
      sql: p.sql,
    })),
    guardedWrapperSql: report.plan.guardedWrapperSql,
    markdownSummary: renderAuditMarkdown(report),
  };
}

// =============================================================================
// Jira Issue Panel Custom UI Resolver (Standalone Fallback + Live Sync)
// =============================================================================

const resolver = new Resolver();

interface ForgeResolverRequest {
  payload?: Record<string, unknown>;
  context: {
    cloudId?: string;
    accountId?: string;
    extension?: {
      issue?: { key?: string };
      project?: { key?: string };
    };
  };
}

resolver.define('getPanelContext', async ({ context }: ForgeResolverRequest) => {
  const issueKey = String(context.extension?.issue?.key ?? '');
  const projectKey = String(context.extension?.project?.key ?? (issueKey.split('-')[0] || 'PROJ'));

  const [states, issueSql] = issueKey
    ? await Promise.all([
        loadStates(issueKey),
        readIssueSqlAttachments(issueKey).catch(() => null),
      ])
    : [{ agent: null, panel: null }, null];

  // Show the newest result. If the panel only repeated the agent's check, show the agent's.
  const { agent, panel } = states;
  const showPanel =
    panel?.report !== undefined &&
    !isAgentCheck(agent, panel) &&
    (!agent?.report || String(panel.updatedAt) > String(agent.updatedAt));
  const shown = showPanel ? panel : (agent ?? panel);

  return {
    issueKey,
    projectKey: issueSql?.projectKey || projectKey,
    savedState: shown?.report
      ? { ...shown, createdSubtasks: subtasksForSql(states, shown.migrationSql) }
      : shown,
    synced: shown?.report !== undefined && isAgentCheck(agent, shown),
    detectedSql: issueSql
      ? {
          migrationSql: issueSql.migrationSql,
          schemaSql: issueSql.schemaSql ?? '',
          sourceName: issueSql.sourceName,
          attachmentNames: issueSql.attachmentNames,
          skippedAttachments: issueSql.skippedAttachments,
        }
      : null,
    samples: BUILTIN_SAMPLES,
  };
});

resolver.define('runAudit', async ({ payload, context }: ForgeResolverRequest) => {
  const issueKey = String(context.extension?.issue?.key ?? payload?.issueKey ?? '');
  const projectKey = String(context.extension?.project?.key ?? (issueKey.split('-')[0] || 'PROJ'));
  const migrationSql = typeof payload?.migrationSql === 'string' ? payload.migrationSql : '';
  const schemaSql = typeof payload?.schemaSql === 'string' ? payload.schemaSql : undefined;
  const sourceName =
    typeof payload?.sourceName === 'string' && payload.sourceName.trim()
      ? payload.sourceName.trim()
      : 'migration.sql';
  const pgVersion = normalizePgVersion(payload?.pgVersion);

  if (!migrationSql.trim()) {
    return { ok: false, error: 'Migration SQL is empty.' };
  }

  const report = analyzeMigration(migrationSql, { pgVersion, schemaSql, sourceName });

  const states = issueKey ? await loadStates(issueKey) : { agent: null, panel: null };
  const stored: PanelStoredState = {
    version: 1,
    taskId: `panel-${Date.now()}`,
    contextId: `panel-ctx-${issueKey || 'local'}`,
    tenantId: String(context.cloudId ?? 'local'),
    issueKey,
    projectKey,
    pgVersion,
    stage: report.requiresHumanGate ? 'awaiting_decision' : 'completed',
    sourceName,
    migrationSql,
    schemaSql,
    report,
    createdSubtasks: subtasksForSql(states, migrationSql),
    updatedAt: new Date().toISOString(),
  };

  if (issueKey) {
    await savePanelState(issueKey, stored);
  }

  return {
    ok: true,
    report,
    savedState: stored,
    synced: isAgentCheck(states.agent, { migrationSql, schemaSql, pgVersion }),
  };
});

resolver.define('createExpandContractSubtasks', async ({ payload, context }: ForgeResolverRequest) => {
  const issueKey = String(context.extension?.issue?.key ?? payload?.issueKey ?? '');
  const projectKey = String(context.extension?.project?.key ?? (issueKey.split('-')[0] || 'PROJ'));
  const migrationSql = typeof payload?.migrationSql === 'string' ? payload.migrationSql : '';
  const schemaSql = typeof payload?.schemaSql === 'string' ? payload.schemaSql : undefined;
  const sourceName = typeof payload?.sourceName === 'string' ? payload.sourceName : 'migration.sql';
  const pgVersion = normalizePgVersion(payload?.pgVersion);

  if (!issueKey) {
    return { ok: false, error: 'Missing Jira issue context.' };
  }

  const report = analyzeMigration(migrationSql, { pgVersion, schemaSql, sourceName });

  // Hard server-side gate: never publish Option A subtasks for inapplicable or fail-closed plans
  if (!report.plan.applicable || report.failClosed) {
    return {
      ok: false,
      error:
        'Automated 3-phase Expand-Contract sub-task creation is disabled because this migration requires manual DBA review (fail-closed). Use Option B or Option C.',
    };
  }

  // Per-phase idempotency guard: reuse already created phases for the same SQL
  const states = await loadStates(issueKey);
  const existingForSameSql = await keepExistingSubtasks(subtasksForSql(states, migrationSql));

  if (existingForSameSql.length >= report.plan.phases.length) {
    return { ok: true, alreadyExisted: true, createdSubtasks: existingForSameSql };
  }

  // Discover sub-task issue type dynamically
  let subtaskTypeId: string | undefined;
  let fallbackTaskTypeId: string | undefined;

  const metaRes = await api.asUser().requestJira(
    route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`,
    { method: 'GET', headers: { Accept: 'application/json' } },
  );
  if (metaRes.ok) {
    const meta = asRecord(await metaRes.json());
    const types = Array.isArray(meta.issueTypes)
      ? meta.issueTypes
      : Array.isArray(meta.values)
        ? meta.values
        : [];
    for (const item of types) {
      const rec = asRecord(item);
      if (
        (rec.subtask === true || rec.hierarchyLevel === -1) &&
        typeof rec.id === 'string' &&
        !subtaskTypeId
      ) {
        subtaskTypeId = rec.id;
      }
      if (
        rec.subtask !== true &&
        typeof rec.name === 'string' &&
        rec.name.toLowerCase() === 'task' &&
        typeof rec.id === 'string'
      ) {
        fallbackTaskTypeId = rec.id;
      }
    }
  }

  const createdSubtasks: CreatedSubtaskRef[] = [...existingForSameSql];
  const failedPhases: number[] = [];

  for (const phase of report.plan.phases) {
    if (findExistingPhaseSubtask(createdSubtasks, phase.phaseNumber, phase.subtaskSummary)) {
      continue;
    }

    const fields: Record<string, unknown> = {
      project: { key: projectKey },
      summary: phase.subtaskSummary,
      description: makeAdfDoc(
        `${phase.title} (${phase.filename})`,
        [
          phase.subtaskDescription,
          `Deploy order: ${phase.deployOrderNote}`,
          `Target lock level: ${phase.lockLevel} | Run in transaction: ${phase.runInTransaction ? 'Yes' : 'No (execute outside BEGIN/COMMIT)'}`,
          `Parent ticket: ${issueKey}`,
        ],
        phase.sql,
      ),
      labels: ['locksmith', `locksmith-phase-${phase.phaseNumber}`],
    };

    if (subtaskTypeId) {
      fields.issuetype = { id: subtaskTypeId };
      fields.parent = { key: issueKey };
    } else if (fallbackTaskTypeId) {
      fields.issuetype = { id: fallbackTaskTypeId };
    } else {
      fields.issuetype = { name: 'Sub-task' };
      fields.parent = { key: issueKey };
    }

    const res = await api.asUser().requestJira(route`/rest/api/3/issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ fields }),
    });
    if (res.ok) {
      const created = asRecord(await res.json());
      if (typeof created.key === 'string') {
        createdSubtasks.push({
          phaseNumber: phase.phaseNumber,
          key: created.key,
          summary: phase.subtaskSummary,
        });
        continue;
      }
    }
    failedPhases.push(phase.phaseNumber);
  }

  const stored: PanelStoredState = {
    version: 1,
    taskId: `panel-${Date.now()}`,
    contextId: `panel-ctx-${issueKey}`,
    tenantId: String(context.cloudId ?? 'local'),
    issueKey,
    projectKey,
    pgVersion,
    stage: failedPhases.length === 0 ? 'completed' : 'awaiting_decision',
    decision: failedPhases.length === 0 ? 'A' : undefined,
    sourceName,
    migrationSql,
    schemaSql,
    report,
    createdSubtasks,
    updatedAt: new Date().toISOString(),
  };
  await savePanelState(issueKey, stored);

  if (failedPhases.length > 0) {
    return {
      ok: false,
      partial: createdSubtasks.length > 0,
      createdSubtasks,
      failedPhases,
      savedState: stored,
      error: `Created ${createdSubtasks.length}/${report.plan.phases.length} sub-tasks; phase(s) ${failedPhases.join(', ')} failed. Click Option A again to retry only the missing phase(s).`,
    };
  }

  return { ok: true, createdSubtasks, savedState: stored };
});

resolver.define('applyDecisionAction', async ({ payload, context }: ForgeResolverRequest) => {
  const issueKey = String(context.extension?.issue?.key ?? payload?.issueKey ?? '');
  const projectKey = String(context.extension?.project?.key ?? (issueKey.split('-')[0] || 'PROJ'));
  const decision = payload?.decision === 'B' || payload?.decision === 'C' ? payload.decision : 'B';
  const migrationSql = typeof payload?.migrationSql === 'string' ? payload.migrationSql : '';
  const schemaSql = typeof payload?.schemaSql === 'string' ? payload.schemaSql : undefined;
  const sourceName = typeof payload?.sourceName === 'string' ? payload.sourceName : 'migration.sql';
  const pgVersion = normalizePgVersion(payload?.pgVersion);

  if (!issueKey) {
    return { ok: false, error: 'Missing Jira issue context.' };
  }

  const report = analyzeMigration(migrationSql, { pgVersion, schemaSql, sourceName });
  const actor = String(context.accountId ?? 'jira-user');

  const commentRes =
    decision === 'B'
      ? await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            body: makeAdfDoc(
              'LockSmith Option B: Maintenance Timeout Guardrails Applied',
              [
                `Applied lock_timeout (2s) and statement_timeout (30s) wrapper for ${sourceName}.`,
                `Recorded by ${actor} at ${new Date().toISOString()}.`,
              ],
              report.plan.guardedWrapperSql,
            ),
          }),
        })
      : await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            body: makeAdfDoc(
              'LockSmith Option C: Accountable DBA Maintenance-Window Waiver',
              [
                `Initiated by ${actor} at ${new Date().toISOString()}. Complete maintenance window, DBA approver, and rollback fields before execution.`,
                ...report.plan.waiverTemplate.split('\n'),
              ],
            ),
          }),
        });

  if (!commentRes.ok) {
    return {
      ok: false,
      error: `Jira rejected the Option ${decision} comment write (HTTP ${commentRes.status}). Check project comment permissions and try again.`,
    };
  }

  const states = await loadStates(issueKey);
  const stored: PanelStoredState = {
    version: 1,
    taskId: `panel-${Date.now()}`,
    contextId: `panel-ctx-${issueKey}`,
    tenantId: String(context.cloudId ?? 'local'),
    issueKey,
    projectKey,
    pgVersion,
    stage: 'completed',
    decision,
    sourceName,
    migrationSql,
    schemaSql,
    report,
    createdSubtasks: subtasksForSql(states, migrationSql),
    waiverActor: decision === 'C' ? actor : undefined,
    updatedAt: new Date().toISOString(),
  };
  await savePanelState(issueKey, stored);

  return { ok: true, decision, savedState: stored };
});

export const panelResolver = resolver.getDefinitions();
