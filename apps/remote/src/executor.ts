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
  asksAboutReport,
  asksForAnotherCheck,
  decisionOptionLines,
  extractSqlFromText,
  parseHumanDecision,
  renderCannotOpenMarkdown,
  renderCannotReadLinkMarkdown,
  renderChatReport,
  renderChoiceNeededMarkdown,
  renderDecisionGateMarkdown,
  renderExplanationMarkdown,
  renderLastResultMarkdown,
  renderNoSqlMarkdown,
  renderOptionBMarkdown,
  renderOptionCMarkdown,
  renderPhasePlanMarkdown,
  renderWhichTicketMarkdown,
  SAMPLE_PRODUCTION_OUTAGE,
  type AuditReport,
  type PgVersion,
} from '@locksmith/core';
import { extractJiraInvocation, issueIdFromContext } from './invocation.js';
import {
  createJiraClient,
  type CreatedSubtaskRef,
  type JiraClient,
  type MessageSql,
  type PersistedIssueState,
} from './jira-client.js';
import { getActiveRequestScope } from './request-context.js';
import { rehydrateVerifiedIssueState, type LockSmithTaskStore } from './task-store.js';

const DEFAULT_PG_VERSION: PgVersion = 16;

type SqlPair = Pick<PersistedIssueState, 'migrationSql' | 'schemaSql'>;

function sameMigration(a: SqlPair | null | undefined, b: SqlPair): boolean {
  return Boolean(a?.migrationSql?.trim()) && a?.migrationSql.trim() === b.migrationSql.trim();
}

function sameSql(a: SqlPair | null | undefined, b: SqlPair): boolean {
  return sameMigration(a, b) && (a?.schemaSql ?? '').trim() === (b.schemaSql ?? '').trim();
}

function asksForSample(reply: string): boolean {
  const text = reply.toLowerCase().trim();
  return (
    /^\W*(?:the\s+)?sample\W*$/.test(text) ||
    /\b(?:load|run|try|use|show|audit|check)\s+(?:the\s+|a\s+|your\s+)?(?:built-in\s+)?sample\b/.test(text) ||
    /\b(?:sample\s+outage|sample\s+migration|demo\s+migration)\b/.test(text)
  );
}

type EmitStatus = (state: TaskState, markdown: string) => void;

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

const DECISION_PROGRESS: Record<'A' | 'B' | 'C', string> = {
  A: 'Writing the safer version and creating the sub-tasks...',
  B: 'Adding the time limits...',
  C: 'Logging the waiver on the ticket...',
};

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

    const reply = invocation.commentBody || invocation.text;
    const decision = parseHumanDecision(reply);
    const isChat = !invocation.fromTicket;
    // Jira writes the text of an assignment itself. The user's own words are the comment or the chat.
    const message: MessageSql = {
      text: [invocation.text, invocation.commentBody ?? ''].filter(Boolean).join('\n'),
      sql: extractSqlFromText(isChat ? invocation.text : (invocation.commentBody ?? ''), {
        chat: true,
      }),
    };
    const sentSql = message.sql.migrationSql !== '' || message.sql.githubRawUrls.length > 0;
    const wantsSample = !sentSql && asksForSample(reply);
    const wantsCheck = sentSql || wantsSample || asksForAnotherCheck(reply);
    const namesTicket = isChat && !sentSql ? invocation.issueKey : undefined;
    const question = decision === 'UNKNOWN' && !wantsCheck ? asksAboutReport(reply) : null;

    // -------------------------------------------------------------------------
    // CASE 1: Resuming from A2A input-required decision gate (Option A / B / C)
    // -------------------------------------------------------------------------
    const otherTicket = namesTicket !== undefined && namesTicket !== priorState?.issueKey;
    const checkFirst = sentSql || otherTicket || (decision === 'UNKNOWN' && wantsCheck);
    if (priorState?.stage === 'awaiting_decision' && priorState.report && !checkFirst) {
      if (decision === 'UNKNOWN') {
        emitStatus(
          TaskState.TASK_STATE_INPUT_REQUIRED,
          question
            ? renderExplanationMarkdown(priorState.report, question, { waiting: true })
            : renderChoiceNeededMarkdown(priorState.report),
        );
        eventBus.finished();
        return;
      }
      await this.applyDecision(priorState, priorState.report, decision, {
        jira,
        emitStatus,
        eventBus,
        issueKey: priorState.issueKey || invocation.issueKey || '',
        projectKey: priorState.projectKey || invocation.projectKey || '',
        actor: scope?.forge.principal || 'jira-engineer',
      });
      return;
    }

    // -------------------------------------------------------------------------
    // CASE 2: First check of a ticket, or another check in the same chat
    // -------------------------------------------------------------------------
    // Jira sends no ticket with a chat message, so look it up from the chat.
    const chatTicket = issueIdFromContext(contextId);
    let last = priorState;
    if (!last) {
      const remembered = this.taskStore.findStateByContext(tenantId, contextId);
      if (remembered && (await this.mayRead(remembered, jira))) last = remembered;
    }
    if (!last && isChat && jira && chatTicket) {
      const stored = await jira.loadIssueState(chatTicket);
      if (stored?.contextId === contextId) last = rehydrateVerifiedIssueState(stored);
    }

    if (
      isChat &&
      !priorState &&
      last?.stage === 'completed' &&
      decision === 'UNKNOWN' &&
      !wantsCheck &&
      !namesTicket
    ) {
      emitStatus(
        TaskState.TASK_STATE_COMPLETED,
        question && last.report
          ? renderExplanationMarkdown(last.report, question)
          : renderLastResultMarkdown(last),
      );
      eventBus.finished();
      return;
    }

    const linkedTicket = last?.issueKey || chatTicket;
    const ticket =
      (isChat ? namesTicket || linkedTicket || invocation.issueKey : invocation.issueKey) || '';

    const target = invocation.pgVersion ?? (isChat ? last?.pgVersion : DEFAULT_PG_VERSION);
    emitStatus(
      TaskState.TASK_STATE_WORKING,
      `${ticket ? 'Reading the ticket and checking its SQL' : 'Checking the SQL'}${target ? ` against PostgreSQL ${target}` : ''}...`,
    );

    if (this.canceledTasks.has(taskId)) {
      emitStatus(TaskState.TASK_STATE_CANCELED, 'Task canceled by user.');
      eventBus.finished();
      return;
    }

    let issueKey = ticket;
    let projectKey =
      (isChat ? undefined : invocation.projectKey) ??
      (ticket.includes('-') ? ticket.split('-')[0] : '');
    let found = false;
    let pgVersion = invocation.pgVersion;
    let migrationSql = message.sql.migrationSql;
    let schemaSql = message.sql.schemaSql;
    let sourceName = migrationSql ? 'inline-migration.sql' : 'migration.sql';
    let attachmentsRead: string[] = [];
    let skippedAttachments: string[] = [];
    let githubUrlsFetched: string[] = [];
    let skippedGithubUrls: string[] = [];
    let sentLinkFailed = false;

    if (wantsSample) {
      migrationSql = SAMPLE_PRODUCTION_OUTAGE.migrationSql;
      schemaSql = SAMPLE_PRODUCTION_OUTAGE.schemaSql;
      sourceName = 'V20261213__billing_orders_upgrade.sql';
    }
    if (jira && (ticket || message.sql.githubRawUrls.length > 0)) {
      let ctx = await jira.fetchIssueSqlContext(ticket, message);
      if (!ctx.found && isChat && linkedTicket && linkedTicket !== ticket) {
        // Something in the text only looked like a ticket number. Use the chat's own ticket.
        ctx = await jira.fetchIssueSqlContext(linkedTicket, message);
      }
      found = ctx.found;
      // Pasted SQL is still checked when the ticket can't be opened, just not saved anywhere.
      issueKey = found || !isChat ? ctx.issueKey : '';
      projectKey = found || !isChat ? ctx.projectKey : '';
      if (scope && issueKey) scope.issueKeyHint = issueKey;
      if (!wantsSample) {
        pgVersion ??= ctx.pgVersion;
        migrationSql = ctx.migrationSql;
        schemaSql = ctx.schemaSql;
        sourceName = ctx.sourceName;
        attachmentsRead = ctx.attachmentsRead;
        skippedAttachments = ctx.skippedAttachments;
        githubUrlsFetched = ctx.githubUrlsFetched;
        skippedGithubUrls = ctx.skippedGithubUrls;
        sentLinkFailed = ctx.sentLinkFailed;
      }
    }
    pgVersion ??= last?.pgVersion ?? DEFAULT_PG_VERSION;

    if (!migrationSql) {
      const awaitingState: PersistedIssueState = {
        version: 1,
        taskId,
        contextId,
        tenantId,
        ownerPrincipal: scope?.forge.principal,
        issueKey: found ? issueKey : '',
        projectKey: found ? projectKey : '',
        pgVersion,
        stage: 'awaiting_sql',
        sourceName: 'pending.sql',
        migrationSql: '',
        createdSubtasks: [],
        updatedAt: new Date().toISOString(),
      };
      this.taskStore.rememberIssueState(tenantId, taskId, awaitingState);
      if (jira && found) {
        await jira.saveIssueState(issueKey, awaitingState);
      }

      let answer: string;
      if (sentLinkFailed) answer = renderCannotReadLinkMarkdown(message.sql.githubRawUrls);
      else if (!ticket) answer = renderWhichTicketMarkdown({ lostEarlierSql: scope?.taskWasLost });
      else if (!found) answer = renderCannotOpenMarkdown(ticket);
      else answer = renderNoSqlMarkdown(issueKey, [...skippedAttachments, ...skippedGithubUrls]);
      emitStatus(TaskState.TASK_STATE_INPUT_REQUIRED, answer);
      eventBus.finished();
      return;
    }

    const report: AuditReport = analyzeMigration(migrationSql, {
      pgVersion,
      schemaSql,
      sourceName,
    });

    emitStatus(
      TaskState.TASK_STATE_WORKING,
      [
        `Checked ${report.statementCount} statement(s) in \`${sourceName}\`. Verdict: \`${report.verdict}\`.`,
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
      ].join('\n'),
    );

    const notChecked = [...skippedAttachments, ...skippedGithubUrls];
    const nextStage = report.requiresHumanGate ? 'awaiting_decision' : 'completed';
    const nextState: PersistedIssueState = {
      version: 1,
      taskId,
      contextId,
      tenantId,
      ownerPrincipal: scope?.forge.principal,
      issueKey,
      projectKey,
      pgVersion,
      stage: nextStage,
      sourceName,
      migrationSql,
      schemaSql,
      report,
      createdSubtasks:
        jira && issueKey
          ? await this.knownSubtasks(jira, issueKey, last, { migrationSql, schemaSql })
          : [],
      updatedAt: new Date().toISOString(),
    };
    this.taskStore.rememberIssueState(tenantId, taskId, nextState);
    if (jira && issueKey) {
      await jira.saveIssueState(issueKey, nextState);
    }

    if (!report.requiresHumanGate) {
      emitStatus(
        TaskState.TASK_STATE_COMPLETED,
        renderChatReport(report, issueKey || undefined, { notChecked }),
      );
      eventBus.finished();
      return;
    }

    // "B" after a finished "A": the user has already seen this report here, so it is a real choice.
    // If the SQL has changed since then, they see the new report first.
    const sameTicket = last?.contextId === contextId && last.issueKey === issueKey;
    const alreadySeen = sameTicket && sameSql(last, nextState) && !sentSql && !wantsSample;
    if (isChat && decision !== 'UNKNOWN' && alreadySeen) {
      await this.applyDecision(nextState, report, decision, {
        jira,
        emitStatus,
        eventBus,
        issueKey,
        projectKey,
        actor: scope?.forge.principal || 'jira-engineer',
      });
      return;
    }

    emitStatus(
      TaskState.TASK_STATE_INPUT_REQUIRED,
      renderDecisionGateMarkdown(report, issueKey || undefined, {
        existingSubtasks: nextState.createdSubtasks,
        notChecked,
        sqlChanged:
          isChat && decision !== 'UNKNOWN' && sameTicket && Boolean(last?.report) && !alreadySeen && !sentSql,
      }),
    );
    eventBus.finished();
  }

  /** An earlier result is only used for people who can open its ticket, or who asked for it. */
  private async mayRead(state: PersistedIssueState, jira: JiraClient | null): Promise<boolean> {
    const forge = getActiveRequestScope()?.forge;
    if (state.issueKey && jira && forge?.userToken) return jira.canAccessIssue(state.issueKey);
    return !state.ownerPrincipal || state.ownerPrincipal === forge?.principal;
  }

  /** The sub-tasks this SQL already has on the ticket, so asking twice never adds them twice. */
  private async knownSubtasks(
    jira: JiraClient,
    issueKey: string,
    last: PersistedIssueState | undefined,
    sql: SqlPair,
  ): Promise<CreatedSubtaskRef[]> {
    const saved = await Promise.all([jira.loadIssueState(issueKey), jira.loadPanelState(issueKey)]);
    const byKey = new Map<string, CreatedSubtaskRef>();
    for (const state of [last, ...saved]) {
      if (!sameMigration(state, sql) || !Array.isArray(state?.createdSubtasks)) continue;
      for (const subtask of state.createdSubtasks) byKey.set(subtask.key, subtask);
    }
    return byKey.size > 0 ? jira.keepExistingSubtasks(issueKey, [...byKey.values()]) : [];
  }

  private async applyDecision(
    state: PersistedIssueState,
    report: AuditReport,
    decision: 'A' | 'B' | 'C',
    run: {
      jira: JiraClient | null;
      emitStatus: EmitStatus;
      eventBus: ExecutionEventBus;
      issueKey: string;
      projectKey: string;
      actor: string;
    },
  ): Promise<void> {
    const { jira, emitStatus, eventBus, issueKey, actor } = run;
    const { taskId, tenantId } = state;
    const canAutoRewrite = report.plan.applicable && !report.failClosed;
    const projectKey =
      run.projectKey || (issueKey.includes('-') ? issueKey.split('-')[0] : 'PROJ');

    // Hard server-side safety guard: block Option A when plan is inapplicable or fail-closed
    if (decision === 'A' && !canAutoRewrite) {
      emitStatus(
        TaskState.TASK_STATE_INPUT_REQUIRED,
        [
          '### Option A is disabled for this one',
          '',
          "A person needs to review this SQL first, so LockSmith won't write a safer version of it.",
          '',
          'Please reply with **B** or **C** instead:',
          '',
          ...decisionOptionLines(false),
        ].join('\n'),
      );
      eventBus.finished();
      return;
    }

    emitStatus(
      TaskState.TASK_STATE_WORKING,
      `Option ${decision}. ${DECISION_PROGRESS[decision]}`,
    );

    if (this.canceledTasks.has(taskId)) {
      emitStatus(TaskState.TASK_STATE_CANCELED, 'Task canceled by user.');
      eventBus.finished();
      return;
    }

    const remember = async (update: Partial<PersistedIssueState>) => {
      const updated = { ...state, ...update, updatedAt: new Date().toISOString() };
      this.taskStore.rememberIssueState(tenantId, taskId, updated);
      if (jira && issueKey) await jira.saveIssueState(issueKey, updated);
    };

    if (decision === 'A') {
      const before =
        jira && issueKey
          ? await this.knownSubtasks(jira, issueKey, state, state)
          : (state.createdSubtasks ?? []);
      const outcome =
        jira && issueKey
          ? await jira.createExpandContractSubtasksDetailed(issueKey, projectKey, report, before)
          : { created: before, failedPhases: [] as number[] };

      const allPhasesCreated = !jira || !issueKey || outcome.failedPhases.length === 0;
      await remember({
        stage: allPhasesCreated ? 'completed' : 'awaiting_decision',
        decision: allPhasesCreated ? 'A' : undefined,
        createdSubtasks: outcome.created,
      });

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
        renderPhasePlanMarkdown(report, outcome.created, {
          alreadyThere: outcome.created.length > 0 && outcome.created.length === before.length,
        }),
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
          `Applied lock_timeout (2s) and statement_timeout (30s) wrapper for ${state.sourceName}.`,
          report.plan.guardedWrapperSql,
        );
      }
      await remember({ stage: 'completed', decision: 'B' });
      emitStatus(TaskState.TASK_STATE_COMPLETED, renderOptionBMarkdown(report, commentRecorded));
      eventBus.finished();
      return;
    }

    // Option C: DBA Maintenance-Window Waiver
    let commentRecorded = true;
    if (jira && issueKey) {
      commentRecorded = await jira.postIssueAuditComment(
        issueKey,
        'LockSmith Option C: Accountable DBA Maintenance-Window Waiver',
        `Waiver initiated by ${actor}. Complete maintenance window, DBA approver, and rollback fields before execution.\n\n${report.plan.waiverTemplate}`,
      );
    }
    await remember({ stage: 'completed', decision: 'C', waiverActor: actor });
    emitStatus(
      TaskState.TASK_STATE_COMPLETED,
      renderOptionCMarkdown(report, actor, commentRecorded),
    );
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
