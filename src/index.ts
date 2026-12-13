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

interface PanelStoredState {
  version: 1;
  taskId: string;
  contextId: string;
  tenantId: string;
  issueKey: string;
  projectKey: string;
  stage: 'awaiting_sql' | 'awaiting_decision' | 'completed' | 'canceled';
  decision?: 'A' | 'B' | 'C' | 'UNKNOWN';
  sourceName: string;
  migrationSql: string;
  schemaSql?: string;
  report?: AuditReport;
  createdSubtasks: { key: string; summary: string }[];
  waiverActor?: string;
  updatedAt: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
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
    content.push({
      type: 'codeBlock',
      attrs: { language: 'sql' },
      content: [{ type: 'text', text: sqlBlock.trim().slice(0, 16_000) }],
    });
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
  if (clone.schemaSql && clone.schemaSql.length > 4000) {
    clone.schemaSql = clone.schemaSql.slice(0, 4000);
  }
  if (clone.migrationSql.length > 6000) {
    clone.migrationSql = clone.migrationSql.slice(0, 6000);
  }
  return clone;
}

async function saveIssueProperty(issueKey: string, state: PanelStoredState): Promise<void> {
  await api.asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}/properties/${ISSUE_STATE_PROPERTY_KEY}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(trimStateForProperty(state)),
    },
  );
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
  return val as unknown as PanelStoredState;
}

async function readIssueSqlAttachments(issueKey: string): Promise<{
  projectKey: string;
  summary: string;
  migrationSql: string;
  schemaSql?: string;
  sourceName: string;
  attachmentNames: string[];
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
  const sqlAtts = attachments
    .map(asRecord)
    .filter(
      (att) =>
        typeof att.filename === 'string' &&
        att.filename.toLowerCase().endsWith('.sql') &&
        (typeof att.size !== 'number' || att.size <= 256 * 1024),
    )
    .slice(0, 5);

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
  };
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
  const rawVersion = Number(payload?.pgVersion ?? 16);
  const pgVersion: PgVersion =
    rawVersion === 14 || rawVersion === 15 || rawVersion === 16 || rawVersion === 17
      ? rawVersion
      : 16;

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
  const sourceName = typeof payload?.sourceName === 'string' && payload.sourceName.trim()
    ? payload.sourceName.trim()
    : 'migration.sql';
  const rawVer = Number(payload?.pgVersion ?? 16);
  const pgVersion: PgVersion =
    rawVer === 14 || rawVer === 15 || rawVer === 16 || rawVer === 17 ? rawVer : 16;

  if (!migrationSql.trim()) {
    return { ok: false, error: 'Migration SQL is empty.' };
  }

  const report = analyzeMigration(migrationSql, { pgVersion, schemaSql, sourceName });

  const existing = issueKey ? await loadIssueProperty(issueKey).catch(() => null) : null;
  const stored: PanelStoredState = {
    version: 1,
    taskId: existing?.taskId || `panel-${Date.now()}`,
    contextId: existing?.contextId || `panel-ctx-${issueKey || 'local'}`,
    tenantId: String(context.cloudId ?? 'local'),
    issueKey,
    projectKey,
    stage: report.requiresHumanGate ? 'awaiting_decision' : 'completed',
    sourceName,
    migrationSql,
    schemaSql,
    report,
    createdSubtasks: existing?.createdSubtasks ?? [],
    updatedAt: new Date().toISOString(),
  };

  if (issueKey) {
    await saveIssueProperty(issueKey, stored).catch(() => {});
  }

  return { ok: true, report, savedState: stored };
});

resolver.define('createExpandContractSubtasks', async ({ payload, context }: ForgeResolverRequest) => {
  const issueKey = String(context.extension?.issue?.key ?? payload?.issueKey ?? '');
  const projectKey = String(context.extension?.project?.key ?? (issueKey.split('-')[0] || 'PROJ'));
  const migrationSql = typeof payload?.migrationSql === 'string' ? payload.migrationSql : '';
  const schemaSql = typeof payload?.schemaSql === 'string' ? payload.schemaSql : undefined;
  const sourceName = typeof payload?.sourceName === 'string' ? payload.sourceName : 'migration.sql';
  const rawVer = Number(payload?.pgVersion ?? 16);
  const pgVersion: PgVersion =
    rawVer === 14 || rawVer === 15 || rawVer === 16 || rawVer === 17 ? rawVer : 16;

  if (!issueKey) {
    return { ok: false, error: 'Missing Jira issue context.' };
  }

  // Idempotency guard: avoid creating duplicate sub-tasks if already created for this exact SQL
  const existingBefore = await loadIssueProperty(issueKey).catch(() => null);
  if (
    existingBefore &&
    existingBefore.createdSubtasks &&
    existingBefore.createdSubtasks.length >= 3 &&
    existingBefore.migrationSql.trim() === migrationSql.trim()
  ) {
    return {
      ok: true,
      alreadyExisted: true,
      createdSubtasks: existingBefore.createdSubtasks,
      savedState: existingBefore,
    };
  }

  const report = analyzeMigration(migrationSql, { pgVersion, schemaSql, sourceName });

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

  const createdSubtasks: { key: string; summary: string }[] = [];

  for (const phase of report.plan.phases) {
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
        createdSubtasks.push({ key: created.key, summary: phase.subtaskSummary });
      }
    }
  }

  const existing = await loadIssueProperty(issueKey).catch(() => null);
  const stored: PanelStoredState = {
    version: 1,
    taskId: existing?.taskId || `panel-${Date.now()}`,
    contextId: existing?.contextId || `panel-ctx-${issueKey}`,
    tenantId: String(context.cloudId ?? 'local'),
    issueKey,
    projectKey,
    stage: 'completed',
    decision: 'A',
    sourceName,
    migrationSql,
    schemaSql,
    report,
    createdSubtasks,
    updatedAt: new Date().toISOString(),
  };
  await saveIssueProperty(issueKey, stored).catch(() => {});

  return { ok: true, createdSubtasks, savedState: stored };
});

resolver.define('applyDecisionAction', async ({ payload, context }: ForgeResolverRequest) => {
  const issueKey = String(context.extension?.issue?.key ?? payload?.issueKey ?? '');
  const projectKey = String(context.extension?.project?.key ?? (issueKey.split('-')[0] || 'PROJ'));
  const decision = payload?.decision === 'B' || payload?.decision === 'C' ? payload.decision : 'B';
  const migrationSql = typeof payload?.migrationSql === 'string' ? payload.migrationSql : '';
  const schemaSql = typeof payload?.schemaSql === 'string' ? payload.schemaSql : undefined;
  const sourceName = typeof payload?.sourceName === 'string' ? payload.sourceName : 'migration.sql';
  const rawVer = Number(payload?.pgVersion ?? 16);
  const pgVersion: PgVersion =
    rawVer === 14 || rawVer === 15 || rawVer === 16 || rawVer === 17 ? rawVer : 16;

  if (!issueKey) {
    return { ok: false, error: 'Missing Jira issue context.' };
  }

  // Idempotency guard: avoid creating duplicate sub-tasks if already created for this exact SQL
  const existingBefore = await loadIssueProperty(issueKey).catch(() => null);
  if (
    existingBefore &&
    existingBefore.createdSubtasks &&
    existingBefore.createdSubtasks.length >= 3 &&
    existingBefore.migrationSql.trim() === migrationSql.trim()
  ) {
    return {
      ok: true,
      alreadyExisted: true,
      createdSubtasks: existingBefore.createdSubtasks,
      savedState: existingBefore,
    };
  }

  const report = analyzeMigration(migrationSql, { pgVersion, schemaSql, sourceName });
  const actor = String(context.accountId ?? 'jira-user');

  if (decision === 'B') {
    await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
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
    });
  } else {
    await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        body: makeAdfDoc(
          'LockSmith Option C: Accountable DBA Maintenance-Window Waiver Logged',
          [
            `Recorded by ${actor} at ${new Date().toISOString()}.`,
            ...report.plan.waiverTemplate.split('\n'),
          ],
        ),
      }),
    });
  }

  const existing = await loadIssueProperty(issueKey).catch(() => null);
  const stored: PanelStoredState = {
    version: 1,
    taskId: existing?.taskId || `panel-${Date.now()}`,
    contextId: existing?.contextId || `panel-ctx-${issueKey}`,
    tenantId: String(context.cloudId ?? 'local'),
    issueKey,
    projectKey,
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
  await saveIssueProperty(issueKey, stored).catch(() => {});

  return { ok: true, decision, savedState: stored };
});

export const panelResolver = resolver.getDefinitions();
