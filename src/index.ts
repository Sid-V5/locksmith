import api, { route } from '@forge/api';
import Resolver from '@forge/resolver';
import {
  analyzeMigration,
  BUILTIN_SAMPLES,
  extractSqlFromText,
  extractTextFromAdf,
  renderAuditMarkdown,
  type AuditReport,
  type PgVersion,
} from '@locksmith/core';

const ISSUE_STATE_PROPERTY_KEY = 'locksmith-a2a-state';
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

async function saveIssueProperty(issueKey: string, state: PanelStoredState): Promise<boolean> {
  const res = await api.asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}/properties/${ISSUE_STATE_PROPERTY_KEY}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(trimStateForProperty(state)),
    },
  );
  return Boolean(res?.ok);
}

async function loadIssueProperty(issueKey: string): Promise<PanelStoredState | null> {
  const res = await api.asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}/properties/${ISSUE_STATE_PROPERTY_KEY}`,
    { method: 'GET', headers: { Accept: 'application/json' } },
  );
  if (!res.ok) return null;
  const data = asRecord(await res.json());
  const val = asRecord(data.value);
  if (typeof val.issueKey !== 'string' && typeof val.taskId !== 'string') return null;
  return rehydrateStoredReport(val as unknown as PanelStoredState);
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
    .slice(-5)
    .map((c) => extractTextFromAdf(asRecord(c).body))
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
    if (!id) continue;
    const contentRes = await api.asUser().requestJira(
      route`/rest/api/3/attachment/content/${id}`,
      { method: 'GET' },
    );
    if (contentRes.ok) {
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

  const [savedState, issueSql] = issueKey
    ? await Promise.all([
        loadIssueProperty(issueKey).catch(() => null),
        readIssueSqlAttachments(issueKey).catch(() => null),
      ])
    : [null, null];

  return {
    issueKey,
    projectKey: issueSql?.projectKey || projectKey,
    savedState,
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

  const existing = issueKey ? await loadIssueProperty(issueKey).catch(() => null) : null;
  const sameMigration = existing?.migrationSql?.trim() === migrationSql.trim();
  const stored: PanelStoredState = {
    version: 1,
    taskId: existing?.taskId || `panel-${Date.now()}`,
    contextId: existing?.contextId || `panel-ctx-${issueKey || 'local'}`,
    tenantId: String(context.cloudId ?? 'local'),
    issueKey,
    projectKey,
    pgVersion,
    stage: report.requiresHumanGate ? 'awaiting_decision' : 'completed',
    sourceName,
    migrationSql,
    schemaSql,
    report,
    createdSubtasks: sameMigration ? (existing?.createdSubtasks ?? []) : [],
    updatedAt: new Date().toISOString(),
  };

  if (issueKey) {
    await saveIssueProperty(issueKey, stored).catch(() => false);
  }

  return { ok: true, report, savedState: stored };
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
  const existingBefore = await loadIssueProperty(issueKey).catch(() => null);
  const existingForSameSql: CreatedSubtaskRef[] =
    existingBefore &&
    existingBefore.migrationSql.trim() === migrationSql.trim() &&
    Array.isArray(existingBefore.createdSubtasks)
      ? existingBefore.createdSubtasks
      : [];

  if (existingForSameSql.length >= report.plan.phases.length) {
    return {
      ok: true,
      alreadyExisted: true,
      createdSubtasks: existingForSameSql,
      savedState: existingBefore,
    };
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

  const existing = await loadIssueProperty(issueKey).catch(() => null);
  const stored: PanelStoredState = {
    version: 1,
    taskId: existing?.taskId || `panel-${Date.now()}`,
    contextId: existing?.contextId || `panel-ctx-${issueKey}`,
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
  await saveIssueProperty(issueKey, stored).catch(() => false);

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

  const existing = await loadIssueProperty(issueKey).catch(() => null);
  const stored: PanelStoredState = {
    version: 1,
    taskId: existing?.taskId || `panel-${Date.now()}`,
    contextId: existing?.contextId || `panel-ctx-${issueKey}`,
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
    createdSubtasks: existing?.createdSubtasks ?? [],
    waiverActor: decision === 'C' ? actor : undefined,
    updatedAt: new Date().toISOString(),
  };
  await saveIssueProperty(issueKey, stored).catch(() => false);

  return { ok: true, decision, savedState: stored };
});

export const panelResolver = resolver.getDefinitions();
