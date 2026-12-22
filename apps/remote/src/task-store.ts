import { TaskState, type ListTasksRequest, type ListTasksResponse, type Task } from '@a2a-js/sdk';
import type { ServerCallContext } from '@a2a-js/sdk/server';
import { analyzeMigration, type PgVersion } from '@locksmith/core';
import { createJiraClient, type PersistedIssueState } from './jira-client.js';
import { getActiveRequestScope } from './request-context.js';

export interface LockSmithTaskStoreOptions {
  fetchImpl?: typeof fetch;
  maxCachedTasks?: number;
}

const DEFAULT_MAX_CACHED_TASKS = 500;

const FINISHED = new Set<TaskState>([
  TaskState.TASK_STATE_COMPLETED,
  TaskState.TASK_STATE_CANCELED,
  TaskState.TASK_STATE_FAILED,
  TaskState.TASK_STATE_REJECTED,
]);

function normalizePgVersion(v: unknown): PgVersion {
  return v === 14 || v === 15 || v === 16 || v === 17 ? v : 16;
}

/**
 * Re-derives the deterministic AuditReport from migrationSql/schemaSql when loading
 * state from an editable Jira issue property so forged/tampered property payloads
 * cannot inject arbitrary Phase SQL or bypass fail-closed gates.
 */
export function rehydrateVerifiedIssueState(state: PersistedIssueState): PersistedIssueState {
  // Never re-analyze a truncated SQL prefix or trust a serialized report when SQL is missing
  if (state.migrationSqlTruncated) {
    const sanitized = { ...state, createdSubtasks: Array.isArray(state.createdSubtasks) ? state.createdSubtasks : [] };
    delete sanitized.report;
    return sanitized;
  }
  if (typeof state.migrationSql === 'string' && state.migrationSql.trim().length > 0) {
    const pgVersion = normalizePgVersion(state.pgVersion ?? state.report?.pgVersion);
    const verifiedReport = analyzeMigration(state.migrationSql, {
      pgVersion,
      schemaSql: typeof state.schemaSql === 'string' ? state.schemaSql : undefined,
      sourceName: state.sourceName || 'migration.sql',
    });
    return {
      ...state,
      pgVersion,
      report: verifiedReport,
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

/**
 * Tenant-isolated, memory-bounded TaskStore backed by warm in-memory storage
 * (keyed by installationId) with per-issue Jira permission checks and durable
 * fallback to Jira Issue Properties (`locksmith-a2a-state`).
 */
export class LockSmithTaskStore {
  private readonly tasksByTenant = new Map<string, Map<string, Task>>();
  private readonly issueKeyByTenantTask = new Map<string, string>();
  private readonly stateByTenantTask = new Map<string, PersistedIssueState>();
  private readonly fetchImpl: typeof fetch;
  private readonly maxCachedTasks: number;

  constructor(options: LockSmithTaskStoreOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxCachedTasks = options.maxCachedTasks ?? DEFAULT_MAX_CACHED_TASKS;
  }

  private resolveTenant(context: ServerCallContext): string {
    const scope = getActiveRequestScope();
    return context.tenant || scope?.forge.installationId || 'default';
  }

  private tenantBucket(tenantId: string): Map<string, Task> {
    let bucket = this.tasksByTenant.get(tenantId);
    if (!bucket) {
      bucket = new Map<string, Task>();
      this.tasksByTenant.set(tenantId, bucket);
    }
    return bucket;
  }

  private evictIfNeeded(tenantId: string): void {
    const bucket = this.tenantBucket(tenantId);
    while (bucket.size > this.maxCachedTasks) {
      const oldestTaskId = bucket.keys().next().value;
      if (!oldestTaskId) break;
      bucket.delete(oldestTaskId);
      const compositeKey = `${tenantId}:${oldestTaskId}`;
      this.stateByTenantTask.delete(compositeKey);
      this.issueKeyByTenantTask.delete(compositeKey);
    }
    while (this.stateByTenantTask.size > this.maxCachedTasks * 2) {
      const oldestKey = this.stateByTenantTask.keys().next().value;
      if (!oldestKey) break;
      this.stateByTenantTask.delete(oldestKey);
      this.issueKeyByTenantTask.delete(oldestKey);
    }
  }

  rememberIssueState(tenantId: string, taskId: string, state: PersistedIssueState): void {
    const key = `${tenantId}:${taskId}`;
    this.stateByTenantTask.delete(key);
    this.stateByTenantTask.set(key, state);
    if (state.issueKey) {
      this.issueKeyByTenantTask.delete(key);
      this.issueKeyByTenantTask.set(key, state.issueKey);
    }
    this.evictIfNeeded(tenantId);
  }

  getCachedIssueState(tenantId: string, taskId: string): PersistedIssueState | undefined {
    return this.stateByTenantTask.get(`${tenantId}:${taskId}`);
  }

  /** True when a reply can still go to this task: it is known here and not finished. */
  async isOpen(taskId: string, context: ServerCallContext): Promise<boolean> {
    const task =
      this.tenantBucket(this.resolveTenant(context)).get(taskId) ??
      (await this.load(taskId, context));
    return task !== undefined && !FINISHED.has(task.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED);
  }

  /** The newest result in this chat. A chat can hold several tasks, one after the other. */
  findStateByContext(tenantId: string, contextId: string): PersistedIssueState | undefined {
    let newest: PersistedIssueState | undefined;
    for (const [key, state] of this.stateByTenantTask) {
      if (key.startsWith(`${tenantId}:`) && state.contextId === contextId) newest = state;
    }
    return newest;
  }

  async save(task: Task, context: ServerCallContext): Promise<void> {
    const tenantId = this.resolveTenant(context);
    const bucket = this.tenantBucket(tenantId);
    bucket.delete(task.id);
    bucket.set(task.id, task);
    this.evictIfNeeded(tenantId);

    const scope = getActiveRequestScope();
    const compositeKey = `${tenantId}:${task.id}`;
    const existingState = this.stateByTenantTask.get(compositeKey);
    const issueKey =
      existingState?.issueKey ?? this.issueKeyByTenantTask.get(compositeKey) ?? scope?.issueKeyHint;

    if (scope?.forge && issueKey && existingState) {
      const updated: PersistedIssueState = {
        ...existingState,
        serializedTask: task,
        updatedAt: new Date().toISOString(),
      };
      this.stateByTenantTask.set(compositeKey, updated);
      const jira = createJiraClient(scope.forge, this.fetchImpl);
      await jira.saveIssueState(issueKey, updated).catch(() => {});
    }
  }

  async load(taskId: string, context: ServerCallContext): Promise<Task | undefined> {
    const tenantId = this.resolveTenant(context);
    const scope = getActiveRequestScope();
    const compositeKey = `${tenantId}:${taskId}`;
    const cached = this.tenantBucket(tenantId).get(taskId);

    if (cached) {
      const state = this.stateByTenantTask.get(compositeKey);
      const boundIssueKey =
        state?.issueKey ?? this.issueKeyByTenantTask.get(compositeKey);
      if (boundIssueKey && scope?.forge?.userToken) {
        const jira = createJiraClient(scope.forge, this.fetchImpl);
        const allowed = await jira.canAccessIssue(boundIssueKey);
        if (!allowed) {
          return undefined;
        }
      } else if (
        scope?.forge &&
        state?.ownerPrincipal &&
        state.ownerPrincipal !== scope.forge.principal
      ) {
        // Without a userToken or bound issue, enforce creator principal isolation within the tenant
        return undefined;
      }
      return cached;
    }

    // Stateless cold-start recovery via Jira Issue Property (authorized under caller context)
    if (!scope?.forge) return undefined;

    const jira = createJiraClient(scope.forge, this.fetchImpl);
    const known = this.issueKeyByTenantTask.get(compositeKey) ?? scope.issueKeyHint;
    let rawPersisted = known ? await jira.loadIssueState(known) : null;
    if (rawPersisted?.taskId !== taskId) {
      const found = await jira.findIssueKeyByTaskId(taskId);
      rawPersisted = found ? await jira.loadIssueState(found) : null;
    }
    if (!rawPersisted || rawPersisted.taskId !== taskId) return undefined;
    // Enforce strict tenant isolation even on restored properties
    if (rawPersisted.tenantId && rawPersisted.tenantId !== tenantId) return undefined;
    // Enforce owner principal check on cold-start restore when no userToken is present
    if (
      !scope.forge.userToken &&
      rawPersisted.ownerPrincipal &&
      rawPersisted.ownerPrincipal !== scope.forge.principal
    ) {
      return undefined;
    }

    const persisted = rehydrateVerifiedIssueState(rawPersisted);
    this.rememberIssueState(tenantId, taskId, persisted);
    if (persisted.serializedTask) {
      this.tenantBucket(tenantId).set(taskId, persisted.serializedTask);
      return persisted.serializedTask;
    }
    return undefined;
  }

  async list(params: ListTasksRequest, context: ServerCallContext): Promise<ListTasksResponse> {
    const tenantId = this.resolveTenant(context);
    const scope = getActiveRequestScope();
    const bucket = this.tenantBucket(tenantId);
    let tasks = Array.from(bucket.values());

    // Enforce per-issue authorization (or principal isolation when userToken/issue binding is absent)
    if (scope?.forge && tasks.length > 0) {
      const jira = scope.forge.userToken
        ? createJiraClient(scope.forge, this.fetchImpl)
        : null;
      const checked: Task[] = [];
      const accessCache = new Map<string, boolean>();
      for (const t of tasks) {
        const compositeKey = `${tenantId}:${t.id}`;
        const state = this.stateByTenantTask.get(compositeKey);
        const boundIssueKey =
          state?.issueKey ?? this.issueKeyByTenantTask.get(compositeKey);
        if (boundIssueKey && jira) {
          let allowed = accessCache.get(boundIssueKey);
          if (allowed === undefined) {
            allowed = await jira.canAccessIssue(boundIssueKey);
            accessCache.set(boundIssueKey, allowed);
          }
          if (allowed) checked.push(t);
        } else if (!state?.ownerPrincipal || state.ownerPrincipal === scope.forge.principal) {
          checked.push(t);
        }
      }
      tasks = checked;
    }

    if (params.contextId) {
      tasks = tasks.filter((t) => t.contextId === params.contextId);
    }
    if (params.status) {
      tasks = tasks.filter((t) => t.status?.state === params.status);
    }

    const pageSize = params.pageSize && params.pageSize > 0 ? Math.min(params.pageSize, 100) : 50;
    const offset = params.pageToken ? Math.max(0, Number.parseInt(params.pageToken, 10) || 0) : 0;
    const sliced = tasks.slice(offset, offset + pageSize);
    const nextOffset = offset + sliced.length;
    return {
      tasks: sliced,
      nextPageToken: nextOffset < tasks.length ? String(nextOffset) : '',
      pageSize,
      totalSize: tasks.length,
    };
  }
}
