import type { Task } from '@a2a-js/sdk';
import {
  extractSafeGithubRawSqlUrls,
  extractSqlFromText,
  extractTextFromAdf,
  isLockSmithComment,
  type AuditReport,
  type ExtractedSqlInput,
  type HumanDecision,
  type PgVersion,
} from '@locksmith/core';
import type { VerifiedForgeContext } from './fit-auth.js';
import { detectPgVersion } from './invocation.js';

export const ISSUE_STATE_PROPERTY_KEY = 'locksmith-a2a-state';
/** Checks that someone ran by hand in the panel. Kept apart, so they never replace the agent's own. */
export const PANEL_STATE_PROPERTY_KEY = 'locksmith-panel-state';
const MAX_SQL_FILE_BYTES = 256 * 1024;
const MAX_GITHUB_LINKS = 5;
const MAX_PROPERTY_BYTES = 30_000;

export interface CreatedSubtaskRef {
  phaseNumber?: number;
  key: string;
  summary: string;
}

export interface SubtaskCreationOutcome {
  created: CreatedSubtaskRef[];
  failedPhases: number[];
}

export interface PersistedIssueState {
  version: 1;
  taskId: string;
  contextId: string;
  tenantId: string;
  ownerPrincipal?: string;
  issueKey: string;
  projectKey: string;
  pgVersion?: PgVersion;
  stage: 'awaiting_sql' | 'awaiting_decision' | 'completed' | 'canceled';
  decision?: HumanDecision;
  sourceName: string;
  migrationSql: string;
  migrationSqlTruncated?: boolean;
  schemaSql?: string;
  report?: AuditReport;
  createdSubtasks: CreatedSubtaskRef[];
  waiverActor?: string;
  updatedAt: string;
  serializedTask?: Task;
}

/** What the user wrote, next to what is on the ticket. SQL in the message comes first. */
export interface MessageSql {
  text: string;
  sql: ExtractedSqlInput;
}

export interface IssueSqlExtractionResult {
  /** False when Jira would not show the ticket. */
  found: boolean;
  issueKey: string;
  projectKey: string;
  summary: string;
  migrationSql: string;
  schemaSql?: string;
  /** Set when the ticket itself names a version. */
  pgVersion?: PgVersion;
  sourceName: string;
  attachmentsRead: string[];
  skippedAttachments: string[];
  githubUrlsFetched: string[];
  skippedGithubUrls: string[];
  /** The message had links to SQL files, and none of them could be read. */
  sentLinkFailed: boolean;
}

export interface JiraClient {
  canAccessIssue(issueKey: string): Promise<boolean>;
  fetchIssueSqlContext(issueKey: string, message: MessageSql): Promise<IssueSqlExtractionResult>;
  /** Drops sub-tasks that were deleted or belong to another ticket. */
  keepExistingSubtasks(issueKey: string, subtasks: CreatedSubtaskRef[]): Promise<CreatedSubtaskRef[]>;
  saveIssueState(issueKey: string, state: PersistedIssueState): Promise<boolean>;
  loadIssueState(issueKey: string): Promise<PersistedIssueState | null>;
  loadPanelState(issueKey: string): Promise<PersistedIssueState | null>;
  findIssueKeyByTaskId(taskId: string): Promise<string | null>;
  createExpandContractSubtasks(
    issueKey: string,
    projectKey: string,
    report: AuditReport,
    existingSubtasks?: CreatedSubtaskRef[],
  ): Promise<CreatedSubtaskRef[]>;
  createExpandContractSubtasksDetailed(
    issueKey: string,
    projectKey: string,
    report: AuditReport,
    existingSubtasks?: CreatedSubtaskRef[],
  ): Promise<SubtaskCreationOutcome>;
  postIssueAuditComment(
    issueKey: string,
    heading: string,
    bodyText: string,
    sqlBlock?: string,
  ): Promise<boolean>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function makeAdfParagraph(text: string): Record<string, unknown> {
  return {
    type: 'paragraph',
    content: [{ type: 'text', text }],
  };
}

function makeAdfDoc(heading: string, lines: string[], sqlBlock?: string): Record<string, unknown> {
  const content: Record<string, unknown>[] = [
    {
      type: 'heading',
      attrs: { level: 3 },
      content: [{ type: 'text', text: heading }],
    },
    ...lines.filter((l) => l.trim().length > 0).map(makeAdfParagraph),
  ];

  if (sqlBlock && sqlBlock.trim().length > 0) {
    const trimmed = sqlBlock.trim();
    const CHUNK_SIZE = 15_000;
    // Chunk large SQL cleanly across consecutive ADF codeBlocks instead of silently truncating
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

export function trimStateForPropertyLimit(state: PersistedIssueState): PersistedIssueState {
  const clone: PersistedIssueState = { ...state };
  if (Buffer.byteLength(JSON.stringify(clone), 'utf8') <= MAX_PROPERTY_BYTES) {
    return clone;
  }

  // 1. Trim serializedTask history/artifacts
  if (clone.serializedTask) {
    clone.serializedTask = {
      ...clone.serializedTask,
      history: [],
      artifacts: [],
    };
  }
  if (Buffer.byteLength(JSON.stringify(clone), 'utf8') <= MAX_PROPERTY_BYTES) {
    return clone;
  }

  // 2. Omit deterministic report (recomputed from migrationSql + schemaSql on load!)
  delete clone.report;
  if (Buffer.byteLength(JSON.stringify(clone), 'utf8') <= MAX_PROPERTY_BYTES) {
    return clone;
  }

  // 3. Trim serializedTask status message if still large
  if (clone.serializedTask?.status?.message) {
    clone.serializedTask = {
      ...clone.serializedTask,
      status: {
        ...clone.serializedTask.status,
        message: undefined,
      },
    };
  }
  if (Buffer.byteLength(JSON.stringify(clone), 'utf8') <= MAX_PROPERTY_BYTES) {
    return clone;
  }

  // 4. Trim raw SQL payload bounds and flag truncation so cold-start NEVER silently re-audits a prefix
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

async function readResponseWithByteCap(res: Response, maxBytes: number): Promise<string | null> {
  const contentLength = Number(res.headers.get('content-length') ?? '0');
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return null;
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
      return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
    } catch {
      return null;
    }
  }

  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    return null;
  }
  return text;
}

export function createJiraClient(
  forge: VerifiedForgeContext,
  fetchImpl: typeof fetch = fetch,
): JiraClient {
  const baseUrl = forge.apiBaseUrl.replace(/\/+$/, '');
  const hasUserToken = Boolean(forge.userToken);
  const effectiveToken = forge.userToken ?? forge.systemToken ?? '';

  /**
   * Executes an authenticated Jira REST call.
   * When x-forge-oauth-user is present, NEVER escalates to x-forge-oauth-system on 401/403/404,
   * preserving strict per-issue Jira authorization boundaries.
   */
  const jiraRequest = async (
    path: string,
    init: RequestInit = {},
    tokenOverride?: string,
  ): Promise<Response | null> => {
    const token = tokenOverride ?? effectiveToken;
    if (!baseUrl || !token) return null;
    try {
      return await fetchImpl(`${baseUrl}${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
          ...(init.headers ?? {}),
        },
      });
    } catch {
      return null;
    }
  };

  const readState = async (
    issueKey: string,
    propertyKey: string,
  ): Promise<PersistedIssueState | null> => {
    // Enforce caller authorization: never bypass 403/404 user denial via systemToken
    const res = await jiraRequest(
      `/rest/api/3/issue/${encodeURIComponent(issueKey)}/properties/${propertyKey}`,
      { method: 'GET' },
    );
    if (!res || !res.ok) return null;
    const value = asRecord(asRecord(await res.json()).value);
    return typeof value.taskId === 'string' ? (value as unknown as PersistedIssueState) : null;
  };

  const fetchSafeGithubSql = async (url: string): Promise<string | null> => {
    try {
      const parsed = new URL(url);
      if (
        parsed.protocol !== 'https:' ||
        (parsed.hostname !== 'raw.githubusercontent.com' &&
          parsed.hostname !== 'gist.githubusercontent.com')
      ) {
        return null;
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      try {
        // Disable redirects to prevent open-redirect bypass to non-allowlisted hosts
        const res = await fetchImpl(url, {
          signal: controller.signal,
          redirect: 'error',
        });
        if (!res.ok) return null;
        return await readResponseWithByteCap(res, MAX_SQL_FILE_BYTES);
      } finally {
        clearTimeout(timeout);
      }
    } catch {
      return null;
    }
  };

  const createExpandContractSubtasksDetailed = async (
    issueKey: string,
    projectKey: string,
    report: AuditReport,
    existingSubtasks: CreatedSubtaskRef[] = [],
  ): Promise<SubtaskCreationOutcome> => {
    // Hard server-side safety guard: never create subtasks for inapplicable/fail-closed plans
    if (!report.plan.applicable || report.failClosed) {
      return {
        created: [...existingSubtasks],
        failedPhases: report.plan.phases.map((p) => p.phaseNumber),
      };
    }

    let resolvedIssueKey = issueKey;
    let resolvedProjectKey = projectKey;
    if (!resolvedIssueKey.includes('-') || !resolvedProjectKey || /^\d+$/.test(resolvedProjectKey)) {
      const lookup = await jiraRequest(
        `/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=project`,
        { method: 'GET' },
      );
      if (lookup && lookup.ok) {
        const data = asRecord(await lookup.json());
        if (typeof data.key === 'string') resolvedIssueKey = data.key;
        const proj = asRecord(asRecord(data.fields).project);
        if (typeof proj.key === 'string') resolvedProjectKey = proj.key;
      }
    }
    if (!resolvedProjectKey && resolvedIssueKey.includes('-')) {
      resolvedProjectKey = resolvedIssueKey.split('-')[0];
    }
    if (!resolvedProjectKey) {
      return {
        created: [...existingSubtasks],
        failedPhases: report.plan.phases.map((p) => p.phaseNumber),
      };
    }

    let subtaskTypeId: string | undefined;
    let fallbackTaskTypeId: string | undefined;

    const metaRes = await jiraRequest(
      `/rest/api/3/issue/createmeta/${encodeURIComponent(resolvedProjectKey)}/issuetypes`,
      { method: 'GET' },
    );
    if (metaRes && metaRes.ok) {
      const meta = asRecord(await metaRes.json());
      const types = Array.isArray(meta.issueTypes)
        ? meta.issueTypes
        : Array.isArray(meta.values)
          ? meta.values
          : [];
      for (const t of types) {
        const rec = asRecord(t);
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

    if (!subtaskTypeId) {
      const globalTypesRes = await jiraRequest('/rest/api/3/issuetype', { method: 'GET' });
      if (globalTypesRes && globalTypesRes.ok) {
        const allTypes = await globalTypesRes.json();
        if (Array.isArray(allTypes)) {
          for (const t of allTypes) {
            const rec = asRecord(t);
            if (
              (rec.subtask === true || rec.hierarchyLevel === -1) &&
              typeof rec.id === 'string' &&
              !subtaskTypeId
            ) {
              subtaskTypeId = rec.id;
            }
          }
        }
      }
    }

    const created: CreatedSubtaskRef[] = [...existingSubtasks];
    const failedPhases: number[] = [];

    for (const phase of report.plan.phases) {
      // Per-phase idempotency: skip phases already created on an earlier attempt
      if (findExistingPhaseSubtask(created, phase.phaseNumber, phase.subtaskSummary)) {
        continue;
      }

      const fields: Record<string, unknown> = {
        project: { key: resolvedProjectKey },
        summary: phase.subtaskSummary,
        description: makeAdfDoc(
          `${phase.title} (${phase.filename})`,
          [
            phase.subtaskDescription,
            `Deploy order: ${phase.deployOrderNote}`,
            `Target lock level: ${phase.lockLevel} | Run in transaction: ${phase.runInTransaction ? 'Yes' : 'No (must execute outside BEGIN/COMMIT)'}`,
            `Parent audit ticket: ${resolvedIssueKey}`,
          ],
          phase.sql,
        ),
        labels: ['locksmith', `locksmith-phase-${phase.phaseNumber}`],
      };

      if (subtaskTypeId) {
        fields.issuetype = { id: subtaskTypeId };
        fields.parent = { key: resolvedIssueKey };
      } else if (fallbackTaskTypeId) {
        fields.issuetype = { id: fallbackTaskTypeId };
      } else {
        fields.issuetype = { name: 'Sub-task' };
        fields.parent = { key: resolvedIssueKey };
      }

      const createRes = await jiraRequest('/rest/api/3/issue', {
        method: 'POST',
        body: JSON.stringify({ fields }),
      });

      if (createRes && createRes.ok) {
        const createdObj = asRecord(await createRes.json());
        if (typeof createdObj.key === 'string') {
          created.push({
            phaseNumber: phase.phaseNumber,
            key: createdObj.key,
            summary: phase.subtaskSummary,
          });
          continue;
        }
      } else if (createRes && !createRes.ok && fallbackTaskTypeId && subtaskTypeId) {
        const fallbackFields: Record<string, unknown> = {
          ...fields,
          issuetype: { id: fallbackTaskTypeId },
        };
        delete fallbackFields.parent;
        const retryRes = await jiraRequest('/rest/api/3/issue', {
          method: 'POST',
          body: JSON.stringify({ fields: fallbackFields }),
        });
        if (retryRes && retryRes.ok) {
          const createdObj = asRecord(await retryRes.json());
          if (typeof createdObj.key === 'string') {
            created.push({
              phaseNumber: phase.phaseNumber,
              key: createdObj.key,
              summary: phase.subtaskSummary,
            });
            continue;
          }
        }
      }

      failedPhases.push(phase.phaseNumber);
    }

    return { created, failedPhases };
  };

  return {
    async canAccessIssue(issueKey: string): Promise<boolean> {
      if (!hasUserToken) return true;
      const res = await jiraRequest(
        `/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=key`,
        { method: 'GET' },
        forge.userToken,
      );
      return Boolean(res?.ok);
    },

    async keepExistingSubtasks(
      issueKey: string,
      subtasks: CreatedSubtaskRef[],
    ): Promise<CreatedSubtaskRef[]> {
      const checked = await Promise.all(
        subtasks
          .filter((s) => typeof s?.key === 'string' && /^[A-Z][A-Z0-9_]*-\d+$/.test(s.key))
          .map(async (s) => {
            const res = await jiraRequest(
              `/rest/api/3/issue/${encodeURIComponent(s.key)}?fields=parent,labels`,
              { method: 'GET' },
            );
            if (!res) return s;
            if (!res.ok) return res.status === 404 ? null : s;
            const fields = asRecord(asRecord(await res.json()).fields);
            const labels = Array.isArray(fields.labels) ? fields.labels : [];
            return asRecord(fields.parent).key === issueKey || labels.includes('locksmith') ? s : null;
          }),
      );
      return checked.filter((s): s is CreatedSubtaskRef => s !== null);
    },

    async fetchIssueSqlContext(
      issueKey: string,
      message: MessageSql,
    ): Promise<IssueSqlExtractionResult> {
      const res = issueKey
        ? await jiraRequest(
            `/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=summary,description,attachment,comment,project,issuetype,labels`,
            { method: 'GET' },
          )
        : null;

      let resolvedIssueKey = issueKey;
      let summary = '';
      let projectKey = issueKey.includes('-') ? issueKey.split('-')[0] : '';
      let descriptionText = '';
      let commentText = '';
      const attachmentsRead: string[] = [];
      const skippedAttachments: string[] = [];
      const githubUrlsFetched: string[] = [];
      const skippedGithubUrls: string[] = [];
      let attachmentMigrationSql = '';
      let attachmentMigrationName = '';
      let attachmentSchemaSql = '';

      if (res && res.ok) {
        const issue = asRecord(await res.json());
        if (typeof issue.key === 'string' && issue.key.trim().length > 0) {
          resolvedIssueKey = issue.key.trim();
        }
        const fields = asRecord(issue.fields);
        summary = typeof fields.summary === 'string' ? fields.summary : '';
        const project = asRecord(fields.project);
        if (typeof project.key === 'string' && project.key.trim().length > 0) {
          projectKey = project.key.trim();
        } else if (resolvedIssueKey.includes('-')) {
          projectKey = resolvedIssueKey.split('-')[0];
        }
        descriptionText = extractTextFromAdf(fields.description);

        const commentObj = asRecord(fields.comment);
        const comments = Array.isArray(commentObj.comments) ? commentObj.comments : [];
        commentText = comments
          .map((c) => extractTextFromAdf(asRecord(c).body))
          .filter((text) => text && !isLockSmithComment(text))
          .slice(-5)
          .join('\n\n');

        const attachments = Array.isArray(fields.attachment) ? fields.attachment : [];
        const allSqlAttachments = attachments
          .map(asRecord)
          .filter(
            (att) =>
              typeof att.filename === 'string' &&
              att.filename.toLowerCase().endsWith('.sql'),
          );

        const eligibleSqlAttachments: Record<string, unknown>[] = [];
        for (const att of allSqlAttachments) {
          const filename = String(att.filename);
          if (typeof att.size === 'number' && att.size > MAX_SQL_FILE_BYTES) {
            skippedAttachments.push(`${filename} (>256KB limit)`);
          } else if (eligibleSqlAttachments.length >= 5) {
            skippedAttachments.push(`${filename} (exceeds 5-file limit)`);
          } else {
            eligibleSqlAttachments.push(att);
          }
        }

        for (const att of eligibleSqlAttachments) {
          const attId = typeof att.id === 'string' ? att.id : '';
          const filename = String(att.filename);
          const attRes = attId
            ? await jiraRequest(`/rest/api/3/attachment/content/${encodeURIComponent(attId)}`, {
                method: 'GET',
                headers: { Accept: '*/*' },
              })
            : null;
          if (!attRes?.ok) {
            skippedAttachments.push(`${filename} (could not be read)`);
          } else {
            const sqlBody = await readResponseWithByteCap(attRes, MAX_SQL_FILE_BYTES);
            if (sqlBody === null) {
              skippedAttachments.push(`${filename} (>256KB limit)`);
              continue;
            }
            attachmentsRead.push(filename);
            if (/schema/i.test(filename) && !attachmentSchemaSql) {
              attachmentSchemaSql = sqlBody;
            } else if (!attachmentMigrationSql) {
              attachmentMigrationSql = sqlBody;
              attachmentMigrationName = filename;
            } else {
              attachmentMigrationSql += `\n\n-- ${filename}\n${sqlBody}`;
            }
          }
        }
      }

      const fromMessage = message.sql;
      const fromIssueBody = extractSqlFromText(`${descriptionText}\n\n${commentText}`);

      let migrationSql =
        fromMessage.migrationSql ||
        attachmentMigrationSql ||
        fromIssueBody.migrationSql ||
        '';
      let schemaSql =
        fromMessage.schemaSql ||
        attachmentSchemaSql ||
        fromIssueBody.schemaSql ||
        undefined;
      let sourceName = fromMessage.migrationSql
        ? 'jira-message.sql'
        : attachmentMigrationName || `${resolvedIssueKey}-description.sql`;

      // Links the user has just sent replace the ticket's SQL. Links on the ticket itself are only
      // needed when it has no SQL of its own.
      const sentUrls = message.sql.githubRawUrls;
      const isSchemaFile = (name: string) => /schema/i.test(name);
      const links = [
        ...new Set([
          ...sentUrls,
          ...extractSafeGithubRawSqlUrls(`${message.text}\n${descriptionText}\n${commentText}`),
        ]),
      ]
        .map((url) => ({
          url,
          sent: sentUrls.includes(url),
          name: url.split('/').pop()?.split('?')[0] || 'github.sql',
        }))
        .filter((link) => link.sent || !(isSchemaFile(link.name) ? schemaSql : migrationSql));
      skippedGithubUrls.push(
        ...links.slice(MAX_GITHUB_LINKS).map((l) => `${l.url} (exceeds ${MAX_GITHUB_LINKS}-link limit)`),
      );

      const files: { name: string; sent: boolean; sql: string }[] = [];
      const wanted = links.slice(0, MAX_GITHUB_LINKS);
      const contents = await Promise.all(wanted.map((link) => fetchSafeGithubSql(link.url)));
      wanted.forEach(({ url, name, sent }, i) => {
        const sql = contents[i];
        if (sql) {
          githubUrlsFetched.push(url);
          files.push({ name, sent, sql });
        } else {
          skippedGithubUrls.push(`${url} (could not be read)`);
        }
      });
      const used = files.some((file) => file.sent) ? files.filter((file) => file.sent) : files;
      const migrations = used.filter((file) => !isSchemaFile(file.name));
      const schemas = used.filter((file) => isSchemaFile(file.name));
      if (migrations.length > 0 && !fromMessage.migrationSql) {
        sourceName = migrations[0].name;
        migrationSql = migrations
          .map((file, i) => (i === 0 ? file.sql : `-- ${file.name}\n${file.sql}`))
          .join('\n\n');
      }
      if (schemas.length > 0 && !fromMessage.schemaSql) {
        schemaSql = schemas.map((file) => file.sql).join('\n\n');
      }
      // A link that can't be read must not end in a report about some other SQL.
      const sentLinkFailed =
        sentUrls.length > 0 && !fromMessage.migrationSql && !files.some((file) => file.sent);
      if (sentLinkFailed) migrationSql = '';

      return {
        found: Boolean(res?.ok),
        issueKey: resolvedIssueKey,
        projectKey:
          projectKey || (resolvedIssueKey.includes('-') ? resolvedIssueKey.split('-')[0] : ''),
        pgVersion: detectPgVersion(`${summary}\n${descriptionText}`),
        summary,
        migrationSql: migrationSql.trim(),
        schemaSql: schemaSql?.trim() || undefined,
        sourceName,
        attachmentsRead,
        skippedAttachments,
        githubUrlsFetched,
        skippedGithubUrls,
        sentLinkFailed,
      };
    },

    async saveIssueState(issueKey: string, state: PersistedIssueState): Promise<boolean> {
      const payload = trimStateForPropertyLimit(state);
      // Enforce caller authorization: never escalate to systemToken when userToken is present and denied
      const res = await jiraRequest(
        `/rest/api/3/issue/${encodeURIComponent(issueKey)}/properties/${ISSUE_STATE_PROPERTY_KEY}`,
        {
          method: 'PUT',
          body: JSON.stringify(payload),
        },
      );
      return Boolean(res?.ok);
    },

    loadIssueState: (issueKey) => readState(issueKey, ISSUE_STATE_PROPERTY_KEY),
    loadPanelState: (issueKey) => readState(issueKey, PANEL_STATE_PROPERTY_KEY),

    async findIssueKeyByTaskId(taskId: string): Promise<string | null> {
      if (!/^[a-zA-Z0-9_-]{4,128}$/.test(taskId)) return null;
      // Uses userToken when present (respecting issue permissions), falling back to systemToken only when absent
      const res = await jiraRequest('/rest/api/3/search/jql', {
        method: 'POST',
        body: JSON.stringify({
          jql: `locksmithTaskId = "${taskId}"`,
          fields: ['summary'],
          maxResults: 1,
        }),
      });
      if (!res || !res.ok) return null;
      const body = asRecord(await res.json());
      const issues = Array.isArray(body.issues) ? body.issues : [];
      if (issues.length === 0) return null;
      const key = asRecord(issues[0]).key;
      return typeof key === 'string' ? key : null;
    },

    async createExpandContractSubtasks(
      issueKey: string,
      projectKey: string,
      report: AuditReport,
      existingSubtasks?: CreatedSubtaskRef[],
    ): Promise<CreatedSubtaskRef[]> {
      const outcome = await createExpandContractSubtasksDetailed(
        issueKey,
        projectKey,
        report,
        existingSubtasks,
      );
      return outcome.created;
    },

    createExpandContractSubtasksDetailed,

    async postIssueAuditComment(
      issueKey: string,
      heading: string,
      bodyText: string,
      sqlBlock?: string,
    ): Promise<boolean> {
      const res = await jiraRequest(
        `/rest/api/3/issue/${encodeURIComponent(issueKey)}/comment`,
        {
          method: 'POST',
          body: JSON.stringify({
            body: makeAdfDoc(heading, bodyText.split(/\r?\n/), sqlBlock),
          }),
        },
      );
      return Boolean(res?.ok);
    },
  };
}
