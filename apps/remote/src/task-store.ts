import type { ListTasksRequest, ListTasksResponse, Task } from '@a2a-js/sdk';
import type { ServerCallContext } from '@a2a-js/sdk/server';
import { createJiraClient, type PersistedIssueState } from './jira-client.js';
import { getActiveRequestScope } from './request-context.js';

export interface LockSmithTaskStoreOptions {
  fetchImpl?: typeof fetch;
}

/**
 * Tenant-isolated TaskStore backed by warm in-memory storage (keyed by installationId)
 * with durable fallback to Jira Issue Properties (`locksmith-a2a-state`) so
 * GetTask, CancelTask, and input-required resume survive stateless serverless cold starts.
 */
export class LockSmithTaskStore {
  private readonly tasksByTenant = new Map<string, Map<string, Task>>();
  private readonly issueKeyByTenantTask = new Map<string, string>();
  private readonly stateByTenantTask = new Map<string, PersistedIssueState>();
  private readonly fetchImpl: typeof fetch;

  constructor(options: LockSmithTaskStoreOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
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

  rememberIssueState(tenantId: string, taskId: string, state: PersistedIssueState): void {
    const key = `${tenantId}:${taskId}`;
    this.stateByTenantTask.set(key, state);
    if (state.issueKey) {
      this.issueKeyByTenantTask.set(key, state.issueKey);
    }
  }

  getCachedIssueState(tenantId: string, taskId: string): PersistedIssueState | undefined {
    return this.stateByTenantTask.get(`${tenantId}:${taskId}`);
  }

  async save(task: Task, context: ServerCallContext): Promise<void> {
    const tenantId = this.resolveTenant(context);
    this.tenantBucket(tenantId).set(task.id, task);

    // Sync latest serialized Task into Jira Issue Property if we have an associated issueKey
    const scope = getActiveRequestScope();
    const compositeKey = `${tenantId}:${task.id}`;
    const existingState = this.stateByTenantTask.get(compositeKey);
    const issueKey = existingState?.issueKey ?? this.issueKeyByTenantTask.get(compositeKey) ?? scope?.issueKeyHint;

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
    const cached = this.tenantBucket(tenantId).get(taskId);
    if (cached) {
      return cached;
    }

    // Stateless cold-start recovery via Jira Issue Property
    const scope = getActiveRequestScope();
    if (!scope?.forge) return undefined;

    const jira = createJiraClient(scope.forge, this.fetchImpl);
    const compositeKey = `${tenantId}:${taskId}`;
    let issueKey = this.issueKeyByTenantTask.get(compositeKey) ?? scope.issueKeyHint ?? null;

    if (!issueKey) {
      issueKey = await jira.findIssueKeyByTaskId(taskId);
    }
    if (!issueKey) return undefined;

    const persisted = await jira.loadIssueState(issueKey);
    if (!persisted || persisted.taskId !== taskId) return undefined;
    // Enforce strict tenant isolation even on restored properties
    if (persisted.tenantId && persisted.tenantId !== tenantId) return undefined;

    this.rememberIssueState(tenantId, taskId, persisted);
    if (persisted.serializedTask) {
      this.tenantBucket(tenantId).set(taskId, persisted.serializedTask);
      return persisted.serializedTask;
    }
    return undefined;
  }

  async list(params: ListTasksRequest, context: ServerCallContext): Promise<ListTasksResponse> {
    const tenantId = this.resolveTenant(context);
    const bucket = this.tenantBucket(tenantId);
    let tasks = Array.from(bucket.values());

    if (params.contextId) {
      tasks = tasks.filter((t) => t.contextId === params.contextId);
    }
    if (params.status) {
      tasks = tasks.filter((t) => t.status?.state === params.status);
    }

    const pageSize = params.pageSize && params.pageSize > 0 ? params.pageSize : 50;
    const sliced = tasks.slice(0, pageSize);
    return {
      tasks: sliced,
      nextPageToken: '',
      pageSize,
      totalSize: tasks.length,
    };
  }
}
