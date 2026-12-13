import { describe, expect, it, vi } from 'vitest';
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

describe('Jira Issue Panel Resolver (Zero-Rovo Fallback & Live Sync)', () => {
  it('runs deterministic audit and saves state to Jira Issue Property', async () => {
    requestJiraMock.mockReset();
    // GET existing property -> 404, PUT property -> 200
    requestJiraMock
      .mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce({ ok: true, status: 200 });

    const res = (await resolverHandlers.runAudit({
      payload: {
        migrationSql: SAMPLE_PRODUCTION_OUTAGE.migrationSql,
        schemaSql: SAMPLE_PRODUCTION_OUTAGE.schemaSql,
        pgVersion: 16,
        sourceName: 'V20261213__orders.sql',
      },
      context: {
        cloudId: 'cloud-1',
        extension: { issue: { key: 'ENG-10' }, project: { key: 'ENG' } },
      },
    })) as { ok: boolean; report?: { verdict: string; highestLock: string } };

    expect(res.ok).toBe(true);
    expect(res.report?.verdict).toBe('BLOCK');
    expect(res.report?.highestLock).toBe('ACCESS EXCLUSIVE');
    expect(requestJiraMock).toHaveBeenCalledTimes(2);
    expect(String(requestJiraMock.mock.calls[1][0])).toContain(
      '/rest/api/3/issue/ENG-10/properties/locksmith-a2a-state',
    );
  });

  it('creates 3 sequenced Jira sub-tasks via Option A and saves keys', async () => {
    requestJiraMock.mockReset();
    requestJiraMock
      // initial idempotency check GET property -> 404
      .mockResolvedValueOnce({ ok: false, status: 404 })
      // createmeta
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          issueTypes: [
            { id: '10001', name: 'Task', subtask: false },
            { id: '10005', name: 'Sub-task', subtask: true },
          ],
        }),
      })
      // 3 POST /rest/api/3/issue
      .mockResolvedValueOnce({ ok: true, json: async () => ({ key: 'ENG-11' }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ key: 'ENG-12' }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ key: 'ENG-13' }) })
      // load existing prop + save prop
      .mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce({ ok: true, status: 200 });

    const res = (await resolverHandlers.createExpandContractSubtasks({
      payload: {
        migrationSql: SAMPLE_PRODUCTION_OUTAGE.migrationSql,
        schemaSql: SAMPLE_PRODUCTION_OUTAGE.schemaSql,
        pgVersion: 16,
        sourceName: 'V20261213__orders.sql',
      },
      context: {
        cloudId: 'cloud-1',
        extension: { issue: { key: 'ENG-10' }, project: { key: 'ENG' } },
      },
    })) as { ok: boolean; createdSubtasks?: { key: string; summary: string }[] };

    expect(res.ok).toBe(true);
    expect(res.createdSubtasks?.map((s) => s.key)).toEqual(['ENG-11', 'ENG-12', 'ENG-13']);
  });

  it('prevents duplicate sub-task creation when Option A is invoked twice for the same migration', async () => {
    requestJiraMock.mockReset();
    requestJiraMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        value: {
          issueKey: 'ENG-10',
          migrationSql: SAMPLE_PRODUCTION_OUTAGE.migrationSql,
          createdSubtasks: [
            { key: 'ENG-11', summary: 'Phase 1' },
            { key: 'ENG-12', summary: 'Phase 2' },
            { key: 'ENG-13', summary: 'Phase 3' },
          ],
        },
      }),
    });

    const res = (await resolverHandlers.createExpandContractSubtasks({
      payload: {
        migrationSql: SAMPLE_PRODUCTION_OUTAGE.migrationSql,
        pgVersion: 16,
      },
      context: {
        cloudId: 'cloud-1',
        extension: { issue: { key: 'ENG-10' }, project: { key: 'ENG' } },
      },
    })) as { ok: boolean; alreadyExisted?: boolean; createdSubtasks?: { key: string }[] };

    expect(res.ok).toBe(true);
    expect(res.alreadyExisted).toBe(true);
    expect(res.createdSubtasks?.map((s) => s.key)).toEqual(['ENG-11', 'ENG-12', 'ENG-13']);
    // Only 1 GET property call, ZERO POST /issue calls!
    expect(requestJiraMock).toHaveBeenCalledTimes(1);
  });

  it('logs Option B guardrail comment and Option C accountable DBA waiver', async () => {
    requestJiraMock.mockReset();
    requestJiraMock
      .mockResolvedValueOnce({ ok: true, status: 201 }) // POST comment B
      .mockResolvedValueOnce({ ok: false, status: 404 }) // GET prop
      .mockResolvedValueOnce({ ok: true, status: 200 }) // PUT prop
      .mockResolvedValueOnce({ ok: true, status: 201 }) // POST comment C
      .mockResolvedValueOnce({ ok: false, status: 404 }) // GET prop
      .mockResolvedValueOnce({ ok: true, status: 200 }); // PUT prop

    const resB = (await resolverHandlers.applyDecisionAction({
      payload: {
        decision: 'B',
        migrationSql: SAMPLE_PRODUCTION_OUTAGE.migrationSql,
        pgVersion: 16,
      },
      context: {
        cloudId: 'cloud-1',
        accountId: 'acc-99',
        extension: { issue: { key: 'ENG-10' }, project: { key: 'ENG' } },
      },
    })) as { ok: boolean; decision: string };

    const resC = (await resolverHandlers.applyDecisionAction({
      payload: {
        decision: 'C',
        migrationSql: SAMPLE_PRODUCTION_OUTAGE.migrationSql,
        pgVersion: 16,
      },
      context: {
        cloudId: 'cloud-1',
        accountId: 'acc-99',
        extension: { issue: { key: 'ENG-10' }, project: { key: 'ENG' } },
      },
    })) as { ok: boolean; decision: string; savedState?: { waiverActor?: string } };

    expect(resB.ok).toBe(true);
    expect(resB.decision).toBe('B');
    expect(resC.ok).toBe(true);
    expect(resC.decision).toBe('C');
    expect(resC.savedState?.waiverActor).toBe('acc-99');
  });

  it('hydrates synced @LockSmith A2A state and reads .sql attachments in getPanelContext', async () => {
    requestJiraMock.mockReset();
    requestJiraMock
      // GET property -> 404
      .mockResolvedValueOnce({ ok: false, status: 404 })
      // GET issue with .sql attachment
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          fields: {
            summary: 'Migrate orders',
            project: { key: 'ENG' },
            description: null,
            comment: { comments: [] },
            attachment: [{ id: 'a1', filename: '001_migrate.sql', size: 200 }],
          },
        }),
      })
      // GET attachment content
      .mockResolvedValueOnce({
        ok: true,
        text: async () => 'CREATE INDEX idx_ord ON orders(status);',
      });

    const ctx = (await resolverHandlers.getPanelContext({
      context: {
        cloudId: 'cloud-1',
        extension: { issue: { key: 'ENG-10' }, project: { key: 'ENG' } },
      },
    })) as {
      issueKey: string;
      detectedSql?: { migrationSql: string; attachmentNames: string[] };
    };

    expect(ctx.issueKey).toBe('ENG-10');
    expect(ctx.detectedSql?.attachmentNames).toEqual(['001_migrate.sql']);
    expect(ctx.detectedSql?.migrationSql).toContain('CREATE INDEX idx_ord');
  });

  it('rejects Option A server-side on fail-closed migrations and surfaces Jira comment write errors on Option B/C', async () => {
    requestJiraMock.mockReset();

    const blockedA = (await resolverHandlers.createExpandContractSubtasks({
      payload: {
        migrationSql: SAMPLE_DYNAMIC_DDL.migrationSql,
        pgVersion: 16,
      },
      context: {
        cloudId: 'cloud-1',
        extension: { issue: { key: 'ENG-10' }, project: { key: 'ENG' } },
      },
    })) as { ok: boolean; error?: string };

    expect(blockedA.ok).toBe(false);
    expect(blockedA.error).toContain('disabled');
    expect(requestJiraMock).not.toHaveBeenCalled();

    // Option B fails cleanly when Jira rejects the comment write
    requestJiraMock.mockResolvedValueOnce({ ok: false, status: 403 });
    const failedB = (await resolverHandlers.applyDecisionAction({
      payload: {
        decision: 'B',
        migrationSql: SAMPLE_PRODUCTION_OUTAGE.migrationSql,
        pgVersion: 16,
      },
      context: {
        cloudId: 'cloud-1',
        accountId: 'acc-99',
        extension: { issue: { key: 'ENG-10' }, project: { key: 'ENG' } },
      },
    })) as { ok: boolean; error?: string };

    expect(failedB.ok).toBe(false);
    expect(failedB.error).toContain('HTTP 403');
  });

  it('retries only missing phases after partial sub-task creation failure without duplicating existing phases', async () => {
    requestJiraMock.mockReset();
    requestJiraMock
      // Existing property has Phase 1 already created for this exact SQL
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          value: {
            issueKey: 'ENG-10',
            migrationSql: SAMPLE_PRODUCTION_OUTAGE.migrationSql,
            createdSubtasks: [
              { phaseNumber: 1, key: 'ENG-11', summary: '[LockSmith Phase 1/3] Expand' },
            ],
          },
        }),
      })
      // createmeta
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          issueTypes: [{ id: '10005', name: 'Sub-task', subtask: true }],
        }),
      })
      // Only 2 POST /issue calls (Phase 2 and Phase 3!)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ key: 'ENG-12' }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ key: 'ENG-13' }) })
      // load existing prop + save prop
      .mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce({ ok: true, status: 200 });

    const res = (await resolverHandlers.createExpandContractSubtasks({
      payload: {
        migrationSql: SAMPLE_PRODUCTION_OUTAGE.migrationSql,
        schemaSql: SAMPLE_PRODUCTION_OUTAGE.schemaSql,
        pgVersion: 16,
      },
      context: {
        cloudId: 'cloud-1',
        extension: { issue: { key: 'ENG-10' }, project: { key: 'ENG' } },
      },
    })) as { ok: boolean; createdSubtasks?: { key: string }[] };

    expect(res.ok).toBe(true);
    expect(res.createdSubtasks?.map((s) => s.key)).toEqual(['ENG-11', 'ENG-12', 'ENG-13']);
    const postCalls = requestJiraMock.mock.calls.filter(
      (c) => String(c[0]) === '/rest/api/3/issue' && (c[1] as { method?: string })?.method === 'POST',
    );
    expect(postCalls).toHaveLength(2);
  });
});
