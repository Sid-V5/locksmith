import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_DYNAMIC_DDL, SAMPLE_PRODUCTION_OUTAGE } from '@locksmith/core';

const { requestJiraMock, resolverHandlers } = vi.hoisted(() => ({
  requestJiraMock: vi.fn(),
  resolverHandlers: {} as Record<string, (req: unknown) => Promise<unknown>>,
}));

vi.mock('@forge/api', () => ({
  default: {
    asUser: () => ({
      requestJira: (...args: unknown[]) => requestJiraMock(...args),
    }),
  },
  route: (strings: TemplateStringsArray, ...values: unknown[]) =>
    strings.reduce((acc, str, idx) => acc + str + (values[idx] ?? ''), ''),
}));

vi.mock('@forge/resolver', () => ({
  default: class MockResolver {
    define(key: string, fn: (req: unknown) => Promise<unknown>) {
      resolverHandlers[key] = fn;
    }
    getDefinitions() {
      return resolverHandlers;
    }
  },
}));

import '../src/index.js';

const MIGRATION = SAMPLE_PRODUCTION_OUTAGE.migrationSql;
const SCHEMA = SAMPLE_PRODUCTION_OUTAGE.schemaSql;
const TICKET = 'ENG-10';

interface FakeIssue {
  fields: Record<string, unknown>;
}

/** A small Jira: tickets, comments and issue properties, answered by address instead of by order. */
class FakeJira {
  issues = new Map<string, FakeIssue>();
  properties = new Map<string, unknown>();
  attachments = new Map<string, string>();
  comments: { issue: string; body: string }[] = [];
  created: string[] = [];
  failCreateFor = new Set<string>();
  commentStatus = 201;
  private next = 11;

  constructor() {
    this.issues.set(TICKET, { fields: { summary: 'Migrate orders', project: { key: 'ENG' }, comment: { comments: [] }, attachment: [] } });
  }

  property(key: string) {
    return this.properties.get(`${TICKET}/${key}`) as Record<string, unknown> | undefined;
  }

  answer = async (url: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method ?? 'GET';
    const reply = (status: number, value: unknown = {}) => ({
      ok: status < 300,
      status,
      json: async () => value,
      text: async () => String(value),
    });
    const property = /\/issue\/([^/]+)\/properties\/([\w-]+)$/.exec(url);
    if (property) {
      const id = `${property[1]}/${property[2]}`;
      if (method === 'PUT') this.properties.set(id, JSON.parse(init.body ?? '{}'));
      if (method === 'PUT') return reply(200);
      return this.properties.has(id) ? reply(200, { value: this.properties.get(id) }) : reply(404);
    }
    if (url.includes('/createmeta/')) {
      return reply(200, { issueTypes: [{ id: '10001', name: 'Task', subtask: false }, { id: '10005', name: 'Sub-task', subtask: true }] });
    }
    const attachment = /\/attachment\/content\/(\w+)$/.exec(url);
    if (attachment) return reply(200, this.attachments.get(attachment[1]));
    const comment = /\/issue\/([^/]+)\/comment$/.exec(url);
    if (comment) {
      if (this.commentStatus < 300) this.comments.push({ issue: comment[1], body: init.body ?? '' });
      return reply(this.commentStatus);
    }
    if (method === 'POST' && url.endsWith('/rest/api/3/issue')) {
      const fields = JSON.parse(init.body ?? '{}').fields as Record<string, unknown>;
      if ([...this.failCreateFor].some((phase) => String(fields.summary).includes(phase))) return reply(400);
      const key = `ENG-${this.next++}`;
      this.issues.set(key, { fields });
      this.created.push(key);
      return reply(201, { key });
    }
    const issue = /\/issue\/([^/?]+)\?/.exec(url);
    if (issue) return this.issues.has(issue[1]) ? reply(200, { key: issue[1], fields: this.issues.get(issue[1])!.fields }) : reply(404);
    return reply(404);
  };
}

let jira: FakeJira;
const context = { cloudId: 'cloud-1', accountId: 'acc-99', extension: { issue: { key: TICKET }, project: { key: 'ENG' } } };
type Result = {
  ok: boolean;
  error?: string;
  decision?: string;
  synced?: boolean;
  alreadyExisted?: boolean;
  report?: { verdict: string; highestLock: string };
  createdSubtasks?: { key: string }[];
  savedState?: { waiverActor?: string; sourceName?: string; migrationSql?: string; createdSubtasks?: { key: string }[] };
  detectedSql?: { migrationSql: string; attachmentNames: string[] };
};
const call = async (name: string, payload: Record<string, unknown> = {}) =>
  (await resolverHandlers[name]({ payload: { pgVersion: 16, ...payload }, context })) as Result;
const keys = (list?: { key: string }[]) => list?.map((s) => s.key);

/** What the agent server leaves on a ticket after its own check. */
const agentResult = (over: Record<string, unknown> = {}) => ({
  version: 1,
  taskId: 'task-1',
  contextId: 'chat-1',
  tenantId: 'install-1',
  issueKey: TICKET,
  projectKey: 'ENG',
  pgVersion: 16,
  stage: 'awaiting_decision',
  sourceName: `${TICKET}-description.sql`,
  migrationSql: MIGRATION,
  schemaSql: SCHEMA,
  createdSubtasks: [],
  serializedTask: { id: 'task-1' },
  updatedAt: '2026-12-22T08:00:00.000Z',
  ...over,
});

beforeEach(() => {
  jira = new FakeJira();
  requestJiraMock.mockReset();
  requestJiraMock.mockImplementation((url: string, init?: { method?: string; body?: string }) => jira.answer(url, init));
});

describe('Jira Issue Panel Resolver (Zero-Rovo Fallback & Live Sync)', () => {
  it('runs deterministic audit and saves it on the ticket', async () => {
    const res = await call('runAudit', { migrationSql: MIGRATION, schemaSql: SCHEMA, sourceName: 'V20261213__orders.sql' });
    expect(res.report?.verdict).toBe('BLOCK');
    expect(res.report?.highestLock).toBe('ACCESS EXCLUSIVE');
    expect(jira.property('locksmith-panel-state')?.sourceName).toBe('V20261213__orders.sql');
    expect((await call('getPanelContext')).savedState?.sourceName).toBe('V20261213__orders.sql');
  });

  it('creates 3 sequenced Jira sub-tasks via Option A and never adds them twice', async () => {
    const first = await call('createExpandContractSubtasks', { migrationSql: MIGRATION, schemaSql: SCHEMA });
    expect(keys(first.createdSubtasks)).toEqual(['ENG-11', 'ENG-12', 'ENG-13']);
    expect((jira.issues.get('ENG-11')!.fields.parent as { key: string }).key).toBe(TICKET);

    const second = await call('createExpandContractSubtasks', { migrationSql: MIGRATION, schemaSql: SCHEMA });
    expect(second.alreadyExisted).toBe(true);
    expect(keys(second.createdSubtasks)).toEqual(['ENG-11', 'ENG-12', 'ENG-13']);
    expect(jira.created).toHaveLength(3);
  });

  it('retries only the missing phases, and adds back sub-tasks that were deleted', async () => {
    jira.failCreateFor.add('Phase 2/3');
    const partial = await call('createExpandContractSubtasks', { migrationSql: MIGRATION, schemaSql: SCHEMA });
    expect(partial.ok).toBe(false);
    expect(keys(partial.createdSubtasks)).toEqual(['ENG-11', 'ENG-12']);

    jira.failCreateFor.clear();
    const retry = await call('createExpandContractSubtasks', { migrationSql: MIGRATION, schemaSql: SCHEMA });
    expect(retry.ok).toBe(true);
    expect(jira.created).toEqual(['ENG-11', 'ENG-12', 'ENG-13']);

    jira.issues.delete('ENG-11');
    const again = await call('createExpandContractSubtasks', { migrationSql: MIGRATION, schemaSql: SCHEMA });
    expect(again.ok).toBe(true);
    expect(jira.created).toEqual(['ENG-11', 'ENG-12', 'ENG-13', 'ENG-14']);
  });

  it('logs Option B guardrail comment and Option C accountable DBA waiver', async () => {
    expect((await call('applyDecisionAction', { decision: 'B', migrationSql: MIGRATION })).decision).toBe('B');
    const waiver = await call('applyDecisionAction', { decision: 'C', migrationSql: MIGRATION });
    expect(waiver.decision).toBe('C');
    expect(waiver.savedState?.waiverActor).toBe('acc-99');
    expect(jira.comments.map((c) => /LockSmith Option [BC]:/.exec(c.body)?.[0])).toEqual(['LockSmith Option B:', 'LockSmith Option C:']);
  });

  it('reads .sql attachments, and leaves its own comments out', async () => {
    jira.attachments.set('a1', 'CREATE INDEX idx_ord ON orders(status);');
    Object.assign(jira.issues.get(TICKET)!.fields, { attachment: [{ id: 'a1', filename: '001_migrate.sql', size: 200 }] });
    const attached = await call('getPanelContext');
    expect(attached.detectedSql?.attachmentNames).toEqual(['001_migrate.sql']);
    expect(attached.detectedSql?.migrationSql).toContain('CREATE INDEX idx_ord');

    const code = (text: string) => ({ type: 'codeBlock', attrs: { language: 'sql' }, content: [{ type: 'text', text }] });
    const heading = { type: 'heading', content: [{ type: 'text', text: 'LockSmith Option B: Maintenance Timeout Guardrails Applied' }] };
    Object.assign(jira.issues.get(TICKET)!.fields, {
      attachment: [],
      description: { type: 'doc', content: [code('DROP TABLE orders;')] },
      comment: { comments: [{ body: { type: 'doc', content: [heading, code("SET lock_timeout = '2s';\nDROP TABLE orders;")] } }] },
    });
    expect((await call('getPanelContext')).detectedSql?.migrationSql).toBe('DROP TABLE orders;');
  });

  it('rejects Option A server-side on fail-closed migrations and surfaces Jira comment write errors on Option B/C', async () => {
    const blocked = await call('createExpandContractSubtasks', { migrationSql: SAMPLE_DYNAMIC_DDL.migrationSql });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain('disabled');
    expect(requestJiraMock).not.toHaveBeenCalled();

    jira.commentStatus = 403;
    const failed = await call('applyDecisionAction', { decision: 'B', migrationSql: MIGRATION });
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain('HTTP 403');
  });
});

describe('The panel and the agent on one ticket', () => {
  it('never replaces the result the agent is waiting on', async () => {
    const before = agentResult();
    jira.properties.set(`${TICKET}/locksmith-a2a-state`, before);
    expect((await call('getPanelContext')).synced).toBe(true);

    await call('runAudit', { migrationSql: SAMPLE_DYNAMIC_DDL.migrationSql, sourceName: 'sample.sql' });
    await call('applyDecisionAction', { decision: 'C', migrationSql: SAMPLE_DYNAMIC_DDL.migrationSql });
    await call('createExpandContractSubtasks', { migrationSql: MIGRATION, schemaSql: SCHEMA });
    expect(jira.property('locksmith-a2a-state')).toEqual(before);
  });

  it('shows the newest check, and says whether it is the agent\u2019s', async () => {
    jira.properties.set(`${TICKET}/locksmith-a2a-state`, agentResult());
    const sample = await call('runAudit', { migrationSql: SAMPLE_DYNAMIC_DDL.migrationSql, sourceName: 'sample.sql' });
    expect(sample.synced).toBe(false);
    let shown = await call('getPanelContext');
    expect(shown.savedState?.sourceName).toBe('sample.sql');
    expect(shown.synced).toBe(false);

    // Going back to the ticket's own SQL brings the agent's result back.
    expect((await call('runAudit', { migrationSql: MIGRATION, schemaSql: SCHEMA })).synced).toBe(true);
    shown = await call('getPanelContext');
    expect(shown.savedState?.sourceName).toBe(`${TICKET}-description.sql`);
    expect(shown.synced).toBe(true);

    // A newer check by the agent wins over an older one by hand.
    await call('runAudit', { migrationSql: SAMPLE_DYNAMIC_DDL.migrationSql, sourceName: 'sample.sql' });
    jira.properties.set(`${TICKET}/locksmith-a2a-state`, agentResult({ updatedAt: '2099-01-01T00:00:00.000Z' }));
    expect((await call('getPanelContext')).synced).toBe(true);
  });

  it('reuses the sub-tasks the agent created, and shows both', async () => {
    jira.issues.set('ENG-7', { fields: { parent: { key: TICKET } } });
    jira.properties.set(
      `${TICKET}/locksmith-a2a-state`,
      agentResult({ createdSubtasks: [{ phaseNumber: 1, key: 'ENG-7', summary: 'Phase 1/3' }] }),
    );
    const res = await call('createExpandContractSubtasks', { migrationSql: MIGRATION, schemaSql: SCHEMA });
    expect(keys(res.createdSubtasks)).toEqual(['ENG-7', 'ENG-11', 'ENG-12']);
    expect(keys((await call('getPanelContext')).savedState?.createdSubtasks)).toEqual(['ENG-7', 'ENG-11', 'ENG-12']);
  });
});
