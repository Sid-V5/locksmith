import crypto from 'node:crypto';
import {
  type Message,
  Role,
  TaskState,
  type TaskStatus,
} from '@a2a-js/sdk';
import {
  AgentEvent,
  type AgentExecutor,
  type ExecutionEventBus,
  type RequestContext,
} from '@a2a-js/sdk/server';
import {
  analyzeMigration,
  extractSqlFromText,
  parseHumanDecision,
  renderAuditMarkdown,
  renderDecisionGateMarkdown,
  renderOptionBMarkdown,
  renderOptionCMarkdown,
  renderPhasePlanMarkdown,
  SAMPLE_PRODUCTION_OUTAGE,
  type AuditReport,
  type PgVersion,
} from '@locksmith/core';
import {
  createJiraClient,
  type CreatedSubtaskRef,
  type PersistedIssueState,
} from './jira-client.js';
import { getActiveRequestScope } from './request-context.js';
import { rehydrateVerifiedIssueState, type LockSmithTaskStore } from './task-store.js';

export interface ParsedJiraInvocation {
  text: string;
  issueKey?: string;
  projectKey?: string;
  invocationType?: string;
  commentBody?: string;
  pgVersion: PgVersion;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function detectPgVersion(text: string): PgVersion {
  const match = /\b(?:pg|postgres(?:ql)?)\s*(14|15|16|17)\b/i.exec(text);
  if (match) return Number(match[1]) as PgVersion;
  return 16;
}

export function extractJiraInvocation(parts: unknown[]): ParsedJiraInvocation {
  const texts: string[] = [];
  let dataPart: unknown;

  for (const rawPart of parts) {
    const part = asRecord(rawPart);
    const content = asRecord(part.content);
    const textVal = part.text ?? (content.$case === 'text' ? content.value : undefined);
    if (typeof textVal === 'string' && textVal.trim().length > 0) {
      texts.push(textVal);
    }
    const dataVal = part.data ?? (content.$case === 'data' ? content.value : undefined);
    if (dataVal !== undefined && dataPart === undefined) {
      dataPart = dataVal;
    }
  }

  const joinedText = texts.join('\n').trim();
  const dataObj = asRecord(dataPart);
  const ctx = asRecord(dataObj.invocationContext ?? dataObj);
  const workItem = asRecord(ctx.workItem ?? ctx.issue);
  const fields = asRecord(workItem.fields);
  const comment = asRecord(ctx.comment);

  const issueKey =
    asString(workItem.key) ??
    asString(workItem.id) ??
    asString(ctx.issueKey) ??
    (/\b([A-Z][A-Z0-9_]+-\d+)\b/.exec(joinedText)?.[1] ?? undefined);

  const project = asRecord(fields.project);
  const projectKey =
    asString(project.key) ??
    (issueKey && issueKey.includes('-') ? issueKey.split('-')[0] : undefined);

  const invocationType =
    asString(ctx.invocationType) ?? asString(ctx.entrySurface);
  const commentBody = asString(comment.body);

  const fullText = [joinedText, commentBody ?? ''].filter(Boolean).join('\n');

  return {
    text: joinedText,
    issueKey,
    projectKey,
    invocationType,
    commentBody,
    pgVersion: detectPgVersion(fullText),
  };
}

function createMarkdownMessage(
  taskId: string,
  contextId: string,
  markdown: string,
): Message {
  return {
    role: Role.ROLE_AGENT,
    parts: [
      {
        content: { $case: 'text', value: markdown },
        filename: '',
        mediaType: 'text/markdown',
        metadata: {},
      },
    ],
    messageId: crypto.randomUUID(),
    taskId,
    contextId,
    metadata: {},
    extensions: [],
    referenceTaskIds: [],
  };
}

function makeStatus(
  state: TaskState,
  taskId: string,
  contextId: string,
  markdown: string,
): TaskStatus {
  return {
    state,
    message: createMarkdownMessage(taskId, contextId, markdown),
    timestamp: new Date().toISOString(),
  };
}

export interface LockSmithExecutorOptions {
  taskStore: LockSmithTaskStore;
  fetchImpl?: typeof fetch;
}

export class LockSmithExecutor implements AgentExecutor {
  private readonly taskStore: LockSmithTaskStore;
  private readonly fetchImpl: typeof fetch;
  private readonly canceledTasks = new Set<string>();

  constructor(options: LockSmithExecutorOptions) {
    this.taskStore = options.taskStore;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async execute(
    requestContext: RequestContext,
    eventBus: ExecutionEventBus,
  ): Promise<void> {
    const { taskId, contextId, task, userMessage } = requestContext;
    const scope = getActiveRequestScope();
    const tenantId = requestContext.context.tenant || scope?.forge.installationId || 'default';
    const invocation = extractJiraInvocation(userMessage.parts);
    const jira = scope?.forge ? createJiraClient(scope.forge, this.fetchImpl) : null;

    if (scope && invocation.issueKey) {
      scope.issueKeyHint = invocation.issueKey;
    }

    let publishedInitialTask = false;
    const emitStatus = (state: TaskState, markdown: string) => {
      const status = makeStatus(state, taskId, contextId, markdown);
      if (!publishedInitialTask) {
        publishedInitialTask = true;
        eventBus.publish(
          AgentEvent.task(
            task
              ? { ...task, status }
              : {
                  id: taskId,
                  contextId,
                  artifacts: [],
                  history: [userMessage],
                  metadata: invocation.issueKey ? { issueKey: invocation.issueKey } : {},
                  status,
                },
          ),
        );
        // SDK closes SSE stream only on a statusUpdate for terminal or input-required states.
        if (
          state === TaskState.TASK_STATE_INPUT_REQUIRED ||
          state === TaskState.TASK_STATE_COMPLETED ||
          state === TaskState.TASK_STATE_FAILED ||
          state === TaskState.TASK_STATE_CANCELED
        ) {
          eventBus.publish(
            AgentEvent.statusUpdate({
              taskId,
              contextId,
              status,
              metadata: {},
            }),
          );
        }
      } else {
        eventBus.publish(
          AgentEvent.statusUpdate({
            taskId,
            contextId,
            status,
            metadata: {},
          }),
        );
      }
    };

    // Load any existing paused session (from warm memory or Jira Issue Property on cold start)
    let priorState: PersistedIssueState | undefined = this.taskStore.getCachedIssueState(
      tenantId,
      taskId,
    );
    if (!priorState && jira && invocation.issueKey) {
      const loaded = await jira.loadIssueState(invocation.issueKey);
      if (loaded && loaded.taskId === taskId && loaded.tenantId === tenantId) {
        priorState = rehydrateVerifiedIssueState(loaded);
        this.taskStore.rememberIssueState(tenantId, taskId, priorState);
      }
    }

    // -------------------------------------------------------------------------
    // CASE 1: Resuming from A2A input-required decision gate (Option A / B / C)
    // -------------------------------------------------------------------------
    if (priorState && priorState.stage === 'awaiting_decision' && priorState.report) {
      const replyText = invocation.commentBody || invocation.text;
      const decision = parseHumanDecision(replyText);
      const report = priorState.report;
      const canAutoRewrite = report.plan.applicable && !report.failClosed;

      if (decision === 'UNKNOWN') {
        const optionLines = canAutoRewrite
          ? [
              'Please reply with **A**, **B**, or **C**:',
              '- **A** - Synthesize 3-phase Expand-Contract SQL and create 3 sequenced Jira sub-tasks.',
              "- **B** - Apply `SET lock_timeout = '2s'; SET statement_timeout = '30s';` maintenance guardrails.",
              '- **C** - Log an accountable DBA maintenance-window waiver.',
            ]
          : [
              'Automated Option A is disabled for this migration (manual DBA review required). Please reply with **B** or **C**:',
              "- **B** - Apply `SET lock_timeout = '2s'; SET statement_timeout = '30s';` maintenance guardrails.",
              '- **C** - Log an accountable DBA maintenance-window waiver.',
            ];

        emitStatus(
          TaskState.TASK_STATE_INPUT_REQUIRED,
          [
            `I could not match \`${replyText.replace(/`/g, '').slice(0, 80)}\` to an approval option.`,
            '',
            ...optionLines,
          ].join('\n'),
        );
        eventBus.finished();
        return;
      }

      // Hard server-side safety guard: block Option A when plan is inapplicable or fail-closed
      if (decision === 'A' && !canAutoRewrite) {
        emitStatus(
          TaskState.TASK_STATE_INPUT_REQUIRED,
          [
            '### Option A Blocked (Fail-Closed Safety Gate)',
            '',
            'Automated 3-phase Expand-Contract SQL and sub-task creation are intentionally withheld because this migration contains dynamic, syntactically invalid, or non-rewritable DDL requiring manual DBA review.',
            '',
            'Please choose **B** or **C** instead:',
            "- **B** - Wrap with `SET lock_timeout = '2s'; SET statement_timeout = '30s';` maintenance guardrails.",
            '- **C** - Log an accountable DBA maintenance-window waiver on this ticket.',
          ].join('\n'),
        );
        eventBus.finished();
        return;
      }

      emitStatus(
        TaskState.TASK_STATE_WORKING,
        [
          '<details>',
          `<summary>Decision received: Option ${decision} - executing remediation workflow...</summary>`,
          '',
          `Executing Option **${decision}** for \`${priorState.issueKey || 'current ticket'}\` (tenant \`${tenantId}\`).`,
          '</details>',
        ].join('\n'),
      );

      const issueKey = priorState.issueKey || invocation.issueKey || '';
      const projectKey =
        priorState.projectKey ||
        invocation.projectKey ||
        (issueKey.includes('-') ? issueKey.split('-')[0] : 'PROJ');

      if (this.canceledTasks.has(taskId)) {
        emitStatus(TaskState.TASK_STATE_CANCELED, 'Task canceled by user.');
        eventBus.finished();
        return;
      }

      if (decision === 'A') {
        const existingSubtasks: CreatedSubtaskRef[] = priorState.createdSubtasks ?? [];
        const outcome =
          jira && issueKey
            ? await jira.createExpandContractSubtasksDetailed(
                issueKey,
                projectKey,
                report,
                existingSubtasks,
              )
            : { created: existingSubtasks, failedPhases: [] as number[] };

        const allPhasesCreated =
          !jira || !issueKey || outcome.failedPhases.length === 0;

        const updatedState: PersistedIssueState = {
          ...priorState,
          stage: allPhasesCreated ? 'completed' : 'awaiting_decision',
          decision: allPhasesCreated ? 'A' : undefined,
          createdSubtasks: outcome.created,
          updatedAt: new Date().toISOString(),
        };
        this.taskStore.rememberIssueState(tenantId, taskId, updatedState);
        if (jira && issueKey) {
          await jira.saveIssueState(issueKey, updatedState);
        }

        if (!allPhasesCreated) {
          emitStatus(
            TaskState.TASK_STATE_INPUT_REQUIRED,
            [
              '### Option A Partially Completed - Retry Required',
              '',
              `Created **${outcome.created.length}/${report.plan.phases.length}** Jira sub-task(s). Phase(s) **${outcome.failedPhases.join(', ')}** failed to create in Jira.`,
              ...(outcome.created.length > 0
                ? [
                    '',
                    '**Already created (will not be duplicated on retry):**',
                    ...outcome.created.map((s) => `- **${s.key}**: ${s.summary}`),
                  ]
                : []),
              '',
              'Reply **A** to retry only the missing phase(s), or reply **B** / **C** instead.',
            ].join('\n'),
          );
          eventBus.finished();
          return;
        }

        emitStatus(
          TaskState.TASK_STATE_COMPLETED,
          renderPhasePlanMarkdown(report, outcome.created),
        );
        eventBus.finished();
        return;
      }

      if (decision === 'B') {
        let commentRecorded = true;
        if (jira && issueKey) {
          commentRecorded = await jira.postIssueAuditComment(
            issueKey,
            'LockSmith Option B: Maintenance Timeout Guardrails Applied',
            `Applied lock_timeout (2s) and statement_timeout (30s) wrapper for ${priorState.sourceName}.`,
            report.plan.guardedWrapperSql,
          );
        }

        const updatedState: PersistedIssueState = {
          ...priorState,
          stage: 'completed',
          decision: 'B',
          updatedAt: new Date().toISOString(),
        };
        this.taskStore.rememberIssueState(tenantId, taskId, updatedState);
        if (jira && issueKey) {
          await jira.saveIssueState(issueKey, updatedState);
        }

        emitStatus(
          TaskState.TASK_STATE_COMPLETED,
          renderOptionBMarkdown(report, commentRecorded),
        );
        eventBus.finished();
        return;
      }

      // Option C: DBA Maintenance-Window Waiver
      const actor = scope?.forge.principal || 'jira-engineer';
      let commentRecorded = true;
      if (jira && issueKey) {
        commentRecorded = await jira.postIssueAuditComment(
          issueKey,
          'LockSmith Option C: Accountable DBA Maintenance-Window Waiver',
          `Waiver initiated by ${actor}. Complete maintenance window, DBA approver, and rollback fields before execution.\n\n${report.plan.waiverTemplate}`,
        );
      }

      const updatedState: PersistedIssueState = {
        ...priorState,
        stage: 'completed',
        decision: 'C',
        waiverActor: actor,
        updatedAt: new Date().toISOString(),
      };
      this.taskStore.rememberIssueState(tenantId, taskId, updatedState);
      if (jira && issueKey) {
        await jira.saveIssueState(issueKey, updatedState);
      }

      emitStatus(
        TaskState.TASK_STATE_COMPLETED,
        renderOptionCMarkdown(report, actor, commentRecorded),
      );
      eventBus.finished();
      return;
    }

    // -------------------------------------------------------------------------
    // CASE 2: Initial audit (or resuming from awaiting_sql after user supplied SQL)
    // -------------------------------------------------------------------------
    let issueKey = invocation.issueKey ?? priorState?.issueKey ?? '';
    let projectKey =
      invocation.projectKey ??
      priorState?.projectKey ??
      (issueKey.includes('-') ? issueKey.split('-')[0] : '');

    emitStatus(
      TaskState.TASK_STATE_WORKING,
      [
        '<details>',
        `<summary>Inspecting ${issueKey || 'request'} and extracting PostgreSQL ${invocation.pgVersion} DDL...</summary>`,
        '',
        `- Invocation type: \`${invocation.invocationType ?? 'DIRECT'}\``,
        `- Target PostgreSQL version: \`${invocation.pgVersion}\``,
        `- Tenant isolation: \`${tenantId}\``,
        '</details>',
      ].join('\n'),
    );

    if (this.canceledTasks.has(taskId)) {
      emitStatus(TaskState.TASK_STATE_CANCELED, 'Task canceled by user.');
      eventBus.finished();
      return;
    }

    let migrationSql = '';
    let schemaSql: string | undefined;
    let sourceName = 'migration.sql';
    let attachmentsRead: string[] = [];
    let skippedAttachments: string[] = [];
    let githubUrlsFetched: string[] = [];
    let skippedGithubUrls: string[] = [];

    const replyLower = (invocation.commentBody || invocation.text).toLowerCase();
    const wantsSample =
      /\b(load\s+sample|run\s+sample|sample\s+outage|sample\s+migration|demo\s+migration)\b/.test(
        replyLower,
      ) || replyLower.trim() === 'sample';

    if (wantsSample) {
      migrationSql = SAMPLE_PRODUCTION_OUTAGE.migrationSql;
      schemaSql = SAMPLE_PRODUCTION_OUTAGE.schemaSql;
      sourceName = 'V20261213__billing_orders_upgrade.sql';
    } else if (jira && issueKey) {
      const ctx = await jira.fetchIssueSqlContext(
        issueKey,
        [invocation.text, invocation.commentBody ?? ''].filter(Boolean).join('\n'),
      );
      if (ctx) {
        if (ctx.issueKey) issueKey = ctx.issueKey;
        if (ctx.projectKey) projectKey = ctx.projectKey;
        if (scope && issueKey) scope.issueKeyHint = issueKey;
        migrationSql = ctx.migrationSql;
        schemaSql = ctx.schemaSql;
        sourceName = ctx.sourceName;
        attachmentsRead = ctx.attachmentsRead;
        skippedAttachments = ctx.skippedAttachments;
        githubUrlsFetched = ctx.githubUrlsFetched;
        skippedGithubUrls = ctx.skippedGithubUrls;
      }
    }

    if (!migrationSql) {
      const extracted = extractSqlFromText(
        [invocation.text, invocation.commentBody ?? ''].filter(Boolean).join('\n'),
      );
      migrationSql = extracted.migrationSql;
      schemaSql = schemaSql ?? extracted.schemaSql;
      if (extracted.sourceHint !== 'none') {
        sourceName = 'inline-migration.sql';
      }
    }

    if (!migrationSql) {
      const awaitingState: PersistedIssueState = {
        version: 1,
        taskId,
        contextId,
        tenantId,
        ownerPrincipal: scope?.forge.principal,
        issueKey,
        projectKey,
        pgVersion: invocation.pgVersion,
        stage: 'awaiting_sql',
        sourceName: 'pending.sql',
        migrationSql: '',
        createdSubtasks: [],
        updatedAt: new Date().toISOString(),
      };
      this.taskStore.rememberIssueState(tenantId, taskId, awaitingState);
      if (jira && issueKey) {
        await jira.saveIssueState(issueKey, awaitingState);
      }

      emitStatus(
        TaskState.TASK_STATE_INPUT_REQUIRED,
        [
          `### LockSmith Ready (${issueKey || 'Migration Audit'})`,
          '',
          'No PostgreSQL DDL migration was found in this ticket description, comments, or `.sql` attachments yet.',
          ...(skippedAttachments.length > 0
            ? ['', `Skipped oversized/extra attachments: ${skippedAttachments.join(', ')}`]
            : []),
          ...(skippedGithubUrls.length > 0
            ? ['', `Could not fetch or rejected external URL(s): ${skippedGithubUrls.join(', ')}`]
            : []),
          '',
          'To run the lock-cascade audit, reply with one of:',
          '- Paste your PostgreSQL migration inside a fenced ````sql` block.',
          '- Attach a `.sql` migration file (and optional `schema.sql`, up to 256 KB each) to this ticket and reply `audit`.',
          '- Paste a public `raw.githubusercontent.com` `.sql` URL.',
          '- Or reply **`sample`** to audit the built-in billing production outage migration.',
        ].join('\n'),
      );
      eventBus.finished();
      return;
    }

    const report: AuditReport = analyzeMigration(migrationSql, {
      pgVersion: invocation.pgVersion,
      schemaSql,
      sourceName,
    });

    emitStatus(
      TaskState.TASK_STATE_WORKING,
      [
        '<details>',
        `<summary>Analyzed ${report.statementCount} statement(s) in ${sourceName} - Verdict: ${report.verdict} (${report.safetyScore}/100)</summary>`,
        '',
        `- Highest MVCC Lock: \`${report.highestLock}\``,
        `- Directly locked tables: ${report.cascadeGraph.directlyLockedTables.join(', ') || 'none'}`,
        `- FK-cascaded tables: ${report.cascadeGraph.cascadedTables.join(', ') || 'none'}`,
        ...(attachmentsRead.length > 0
          ? [`- Attachments read: ${attachmentsRead.join(', ')}`]
          : []),
        ...(skippedAttachments.length > 0
          ? [`- Attachments skipped: ${skippedAttachments.join(', ')}`]
          : []),
        ...(githubUrlsFetched.length > 0
          ? [`- GitHub raw SQL fetched: ${githubUrlsFetched.join(', ')}`]
          : []),
        ...(skippedGithubUrls.length > 0
          ? [`- External SQL URLs skipped: ${skippedGithubUrls.join(', ')}`]
          : []),
        '</details>',
      ].join('\n'),
    );

    const nextStage = report.requiresHumanGate ? 'awaiting_decision' : 'completed';
    const nextState: PersistedIssueState = {
      version: 1,
      taskId,
      contextId,
      tenantId,
      ownerPrincipal: scope?.forge.principal,
      issueKey,
      projectKey,
      pgVersion: invocation.pgVersion,
      stage: nextStage,
      sourceName,
      migrationSql,
      schemaSql,
      report,
      createdSubtasks: [],
      updatedAt: new Date().toISOString(),
    };
    this.taskStore.rememberIssueState(tenantId, taskId, nextState);
    if (jira && issueKey) {
      await jira.saveIssueState(issueKey, nextState);
    }

    if (report.requiresHumanGate) {
      emitStatus(
        TaskState.TASK_STATE_INPUT_REQUIRED,
        renderDecisionGateMarkdown(report, issueKey || undefined),
      );
    } else {
      emitStatus(
        TaskState.TASK_STATE_COMPLETED,
        renderAuditMarkdown(report, issueKey || undefined),
      );
    }

    eventBus.finished();
  }

  async cancelTask(taskId: string, eventBus: ExecutionEventBus): Promise<void> {
    this.canceledTasks.add(taskId);
    const scope = getActiveRequestScope();
    const tenantId = scope?.forge.installationId || 'default';
    const existing = this.taskStore.getCachedIssueState(tenantId, taskId);
    const contextId = existing?.contextId ?? crypto.randomUUID();

    if (existing) {
      const updated: PersistedIssueState = {
        ...existing,
        stage: 'canceled',
        updatedAt: new Date().toISOString(),
      };
      this.taskStore.rememberIssueState(tenantId, taskId, updated);
      if (scope?.forge && existing.issueKey) {
        const jira = createJiraClient(scope.forge, this.fetchImpl);
        await jira.saveIssueState(existing.issueKey, updated).catch(() => {});
      }
    }

    eventBus.publish(
      AgentEvent.statusUpdate({
        taskId,
        contextId,
        status: makeStatus(
          TaskState.TASK_STATE_CANCELED,
          taskId,
          contextId,
          'LockSmith audit task canceled.',
        ),
        metadata: {},
      }),
    );
    eventBus.finished();
  }
}
