import type { Task } from '@a2a-js/sdk';
import {
  extractSafeGithubRawSqlUrls,
  extractSqlFromText,
  extractTextFromAdf,
  type AuditReport,
  type HumanDecision,
} from '@locksmith/core';
import type { VerifiedForgeContext } from './fit-auth.js';

export const ISSUE_STATE_PROPERTY_KEY = 'locksmith-a2a-state';
const MAX_SQL_FILE_BYTES = 256 * 1024;
const MAX_PROPERTY_BYTES = 30_000;

export interface PersistedIssueState {
  version: 1;
  taskId: string;
  contextId: string;
  tenantId: string;
  issueKey: string;
  projectKey: string;
  stage: 'awaiting_sql' | 'awaiting_decision' | 'completed' | 'canceled';
  decision?: HumanDecision;
  sourceName: string;
  migrationSql: string;
  schemaSql?: string;
  report?: AuditReport;
  createdSubtasks: { key: string; summary: string }[];
  waiverActor?: string;
  updatedAt: string;
  serializedTask?: Task;
}

export interface IssueSqlExtractionResult {
  issueKey: string;
  projectKey: string;
  summary: string;
  migrationSql: string;
  schemaSql?: string;
  sourceName: string;
  attachmentsRead: string[];
  githubUrlsFetched: string[];
}

export interface JiraClient {
  fetchIssueSqlContext(
    issueKey: string,
    extraMessageText?: string,
  ): Promise<IssueSqlExtractionResult | null>;
  saveIssueState(issueKey: string, state: PersistedIssueState): Promise<boolean>;
  loadIssueState(issueKey: string): Promise<PersistedIssueState | null>;
  findIssueKeyByTaskId(taskId: string): Promise<string | null>;
  createExpandContractSubtasks(
    issueKey: string,
    projectKey: string,
    report: AuditReport,
  ): Promise<{ key: string; summary: string }[]>;
  postIssueAuditComment(issueKey: string, heading: string, bodyText: string, sqlBlock?: string): Promise<boolean>;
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

function trimStateForPropertyLimit(state: PersistedIssueState): PersistedIssueState {
  const clone: PersistedIssueState = { ...state };
  let encoded = JSON.stringify(clone);
  if (Buffer.byteLength(encoded, 'utf8') <= MAX_PROPERTY_BYTES) {
    return clone;
  }

  // First trim serializedTask history/artifacts to keep compact status
  if (clone.serializedTask) {
    clone.serializedTask = {
      ...clone.serializedTask,
      history: [],
      artifacts: [],
    };
  }
  encoded = JSON.stringify(clone);
  if (Buffer.byteLength(encoded, 'utf8') <= MAX_PROPERTY_BYTES) {
    return clone;
  }

  // Trim raw schemaSql / migrationSql if huge
  if (clone.schemaSql && clone.schemaSql.length > 4000) {
    clone.schemaSql = clone.schemaSql.slice(0, 4000);
  }
  if (clone.migrationSql.length > 6000) {
    clone.migrationSql = clone.migrationSql.slice(0, 6000);
  }
  return clone;
}

export function createJiraClient(
  forge: VerifiedForgeContext,
  fetchImpl: typeof fetch = fetch,
): JiraClient {
  const baseUrl = forge.apiBaseUrl.replace(/\/+$/, '');
  const primaryToken = forge.userToken ?? forge.systemToken ?? '';
  const systemOrUserToken = forge.systemToken ?? forge.userToken ?? '';

  const jiraRequest = async (
    path: string,
    init: RequestInit = {},
    preferSystem = false,
  ): Promise<Response | null> => {
    const token = preferSystem ? systemOrUserToken : primaryToken;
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
        const res = await fetchImpl(url, { signal: controller.signal });
        if (!res.ok) return null;
        const text = await res.text();
        return text.slice(0, MAX_SQL_FILE_BYTES);
      } finally {
        clearTimeout(timeout);
      }
    } catch {
      return null;
    }
  };

  return {
    async fetchIssueSqlContext(
      issueKey: string,
      extraMessageText = '',
    ): Promise<IssueSqlExtractionResult | null> {
      const res = await jiraRequest(
        `/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=summary,description,attachment,comment,project,issuetype,labels`,
        { method: 'GET' },
      );

      let resolvedIssueKey = issueKey;
      let summary = '';
      let projectKey = issueKey.includes('-') ? issueKey.split('-')[0] : '';
      let descriptionText = '';
      let commentText = '';
      const attachmentsRead: string[] = [];
      const githubUrlsFetched: string[] = [];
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
        // Read recent comments (last 5) in case developer pasted SQL in a comment
        commentText = comments
          .slice(-5)
          .map((c) => extractTextFromAdf(asRecord(c).body))
          .filter(Boolean)
          .join('\n\n');

        const attachments = Array.isArray(fields.attachment) ? fields.attachment : [];
        const sqlAttachments = attachments
          .map(asRecord)
          .filter(
            (att) =>
              typeof att.filename === 'string' &&
              att.filename.toLowerCase().endsWith('.sql') &&
              (typeof att.size !== 'number' || att.size <= MAX_SQL_FILE_BYTES),
          )
          .slice(0, 5);

        for (const att of sqlAttachments) {
          const attId = typeof att.id === 'string' ? att.id : '';
          const filename = String(att.filename);
          if (!attId) continue;
          const attRes = await jiraRequest(
            `/rest/api/3/attachment/content/${encodeURIComponent(attId)}`,
            { method: 'GET', headers: { Accept: '*/*' } },
          );
          if (attRes && attRes.ok) {
            const sqlBody = (await attRes.text()).slice(0, MAX_SQL_FILE_BYTES);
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
      } else if (!extraMessageText) {
        return null;
      }

      // Priority: 1. Attached .sql files -> 2. Message text SQL -> 3. Description/Comments SQL -> 4. GitHub raw SQL URLs
      const fromMessage = extractSqlFromText(extraMessageText);
      const fromIssueBody = extractSqlFromText(`${descriptionText}\n\n${commentText}`);

      let migrationSql =
        attachmentMigrationSql ||
        fromMessage.migrationSql ||
        fromIssueBody.migrationSql ||
        '';
      let schemaSql =
        attachmentSchemaSql ||
        fromMessage.schemaSql ||
        fromIssueBody.schemaSql ||
        undefined;
      let sourceName =
        attachmentMigrationName ||
        (fromMessage.migrationSql ? 'jira-message.sql' : `${resolvedIssueKey}-description.sql`);

      const candidateUrls = Array.from(
        new Set([
          ...extractSafeGithubRawSqlUrls(extraMessageText),
          ...extractSafeGithubRawSqlUrls(descriptionText),
          ...extractSafeGithubRawSqlUrls(commentText),
        ]),
      ).slice(0, 3);

      for (const ghUrl of candidateUrls) {
        const fetched = await fetchSafeGithubSql(ghUrl);
        if (!fetched) continue;
        githubUrlsFetched.push(ghUrl);
        const urlFilename = ghUrl.split('/').pop()?.split('?')[0] || 'github.sql';
        if (/schema/i.test(urlFilename) && !schemaSql) {
          schemaSql = fetched;
        } else if (!migrationSql) {
          migrationSql = fetched;
          sourceName = urlFilename;
        }
      }

      return {
        issueKey: resolvedIssueKey,
        projectKey: projectKey || (resolvedIssueKey.includes('-') ? resolvedIssueKey.split('-')[0] : ''),
        summary,
        migrationSql: migrationSql.trim(),
        schemaSql: schemaSql?.trim() || undefined,
        sourceName,
        attachmentsRead,
        githubUrlsFetched,
      };
    },

    async saveIssueState(issueKey: string, state: PersistedIssueState): Promise<boolean> {
      const payload = trimStateForPropertyLimit(state);
      const res = await jiraRequest(
        `/rest/api/3/issue/${encodeURIComponent(issueKey)}/properties/${ISSUE_STATE_PROPERTY_KEY}`,
        {
          method: 'PUT',
          body: JSON.stringify(payload),
        },
        false,
      );
      if (res?.ok) return true;
      // Fallback to system token if user token lacked write permission
      if (forge.systemToken && forge.systemToken !== forge.userToken) {
        const sysRes = await jiraRequest(
          `/rest/api/3/issue/${encodeURIComponent(issueKey)}/properties/${ISSUE_STATE_PROPERTY_KEY}`,
          {
            method: 'PUT',
            body: JSON.stringify(payload),
          },
          true,
        );
        return Boolean(sysRes?.ok);
      }
      return false;
    },

    async loadIssueState(issueKey: string): Promise<PersistedIssueState | null> {
      const res = await jiraRequest(
        `/rest/api/3/issue/${encodeURIComponent(issueKey)}/properties/${ISSUE_STATE_PROPERTY_KEY}`,
        { method: 'GET' },
        false,
      );
      const finalRes =
        res && res.ok
          ? res
          : forge.systemToken
            ? await jiraRequest(
                `/rest/api/3/issue/${encodeURIComponent(issueKey)}/properties/${ISSUE_STATE_PROPERTY_KEY}`,
                { method: 'GET' },
                true,
              )
            : null;

      if (!finalRes || !finalRes.ok) return null;
      const body = asRecord(await finalRes.json());
      const value = asRecord(body.value);
      if (typeof value.taskId !== 'string') return null;
      return value as unknown as PersistedIssueState;
    },

    async findIssueKeyByTaskId(taskId: string): Promise<string | null> {
      if (!/^[a-zA-Z0-9_-]{4,128}$/.test(taskId)) return null;
      const res = await jiraRequest(
        '/rest/api/3/search/jql',
        {
          method: 'POST',
          body: JSON.stringify({
            jql: `locksmithTaskId = "${taskId}"`,
            fields: ['summary'],
            maxResults: 1,
          }),
        },
        true,
      );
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
    ): Promise<{ key: string; summary: string }[]> {
      // Ensure we have real issue key + project key even if caller passed numeric issue id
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
      if (!resolvedProjectKey) return [];

      // Discover valid sub-task issue type dynamically for this project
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

      const created: { key: string; summary: string }[] = [];

      for (const phase of report.plan.phases) {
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
            created.push({ key: createdObj.key, summary: phase.subtaskSummary });
          }
        } else if (createRes && !createRes.ok && fallbackTaskTypeId && subtaskTypeId) {
          // Retry without parent as standalone linked Task if project restricts sub-tasks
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
              created.push({ key: createdObj.key, summary: phase.subtaskSummary });
            }
          }
        }
      }

      return created;
    },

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
