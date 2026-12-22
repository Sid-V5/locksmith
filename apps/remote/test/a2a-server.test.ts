import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SAMPLE_PRODUCTION_OUTAGE, SAMPLE_SAFE_MIGRATION } from '@locksmith/core';
import { createLockSmithApp } from '../src/app.js';

const APP_ARI = 'ari:cloud:ecosystem::app/11111111-2222-3333-4444-555555555555';
const KID = 'test-forge-key-1';

interface MockJiraState {
  properties: Map<string, unknown>;
  createdIssues: { key: string; fields: Record<string, unknown> }[];
  comments: { issueKey: string; body: unknown }[];
}

function createMockJiraFetch(jiraState: MockJiraState): typeof fetch {
  let issueSeq = 100;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();

    // GET issue fields + attachments (supports SCRUM-42, numeric ID 66454, and resolved PLAT-33513)
    if (method === 'GET' && /\/rest\/api\/3\/issue\/(SCRUM-42|66454|PLAT-33513)\?/.test(url)) {
      const authHeader =
        init?.headers && typeof init.headers === 'object' && !Array.isArray(init.headers)
          ? String((init.headers as Record<string, string>).Authorization ?? '')
          : '';
      if (authHeader === 'Bearer denied-user-token') {
        return new Response('Forbidden', { status: 403 });
      }
      const isPlat = url.includes('/66454?') || url.includes('/PLAT-33513?');
      return new Response(
        JSON.stringify({
          id: isPlat ? '66454' : '42000',
          key: isPlat ? 'PLAT-33513' : 'SCRUM-42',
          fields: {
            summary: 'Upgrade billing orders table',
            project: { key: isPlat ? 'PLAT' : 'SCRUM' },
            description: { type: 'doc', version: 1, content: [] },
            comment: { comments: [] },
            attachment: [
              { id: 'att-1', filename: 'schema.sql', size: 1200 },
              { id: 'att-2', filename: 'V20261213__orders_upgrade.sql', size: 800 },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (method === 'GET' && url.endsWith('/rest/api/3/attachment/content/att-1')) {
      return new Response(SAMPLE_PRODUCTION_OUTAGE.schemaSql, { status: 200 });
    }
    if (method === 'GET' && url.endsWith('/rest/api/3/attachment/content/att-2')) {
      return new Response(SAMPLE_PRODUCTION_OUTAGE.migrationSql, { status: 200 });
    }

    // Issue property PUT / GET
    const propMatch = /\/rest\/api\/3\/issue\/([^/]+)\/properties\/locksmith-a2a-state$/.exec(url);
    if (propMatch) {
      const issueKey = decodeURIComponent(propMatch[1]);
      if (method === 'PUT') {
        jiraState.properties.set(issueKey, JSON.parse(String(init?.body ?? '{}')));
        return new Response('', { status: 200 });
      }
      if (method === 'GET') {
        if (!jiraState.properties.has(issueKey)) {
          return new Response('', { status: 404 });
        }
        return new Response(
          JSON.stringify({ key: 'locksmith-a2a-state', value: jiraState.properties.get(issueKey) }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
    }

    // Search JQL by locksmithTaskId
    if (method === 'POST' && url.endsWith('/rest/api/3/search/jql')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { jql?: string };
      const match = /locksmithTaskId\s*=\s*"([^"]+)"/.exec(body.jql ?? '');
      const taskId = match?.[1];
      for (const [k, val] of jiraState.properties.entries()) {
        if ((val as { taskId?: string })?.taskId === taskId) {
          return new Response(JSON.stringify({ issues: [{ key: k }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
      }
      return new Response(JSON.stringify({ issues: [] }), { status: 200 });
    }

    // Issue types for subtask creation
    if (method === 'GET' && /\/rest\/api\/3\/issue\/createmeta\/(SCRUM|PLAT)\/issuetypes/.test(url)) {
      return new Response(
        JSON.stringify({
          issueTypes: [
            { id: '10001', name: 'Task', subtask: false },
            { id: '10002', name: 'Subtask', subtask: true },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    // Create Jira subtask
    if (method === 'POST' && url.endsWith('/rest/api/3/issue')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { fields: Record<string, unknown> };
      const proj = (body.fields.project as { key?: string } | undefined)?.key ?? 'SCRUM';
      const key = `${proj}-${++issueSeq}`;
      jiraState.createdIssues.push({ key, fields: body.fields });
      return new Response(JSON.stringify({ id: String(issueSeq), key }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }

    // Post Jira comment
    const commentMatch = /\/rest\/api\/3\/issue\/([^/]+)\/comment$/.exec(url);
    if (method === 'POST' && commentMatch) {
      jiraState.comments.push({
        issueKey: decodeURIComponent(commentMatch[1]),
        body: JSON.parse(String(init?.body ?? '{}')),
      });
      return new Response(JSON.stringify({ id: 'c-1' }), { status: 201 });
    }

    return new Response('Not found', { status: 404 });
  }) as typeof fetch;
}

function parseSseJsonRpcEvents(rawSse: string): Record<string, unknown>[] {
  return rawSse
    .split(/\r?\n\r?\n/)
    .map((block) =>
      block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .join('\n'),
    )
    .filter(Boolean)
    .map((json) => JSON.parse(json) as Record<string, unknown>);
}

describe('LockSmith A2A 1.0 JSON-RPC + SSE Server', () => {
  let server: http.Server;
  let baseUrl: string;
  let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
  let jwks: ReturnType<typeof createLocalJWKSet>;
  const jiraState: MockJiraState = {
    properties: new Map(),
    createdIssues: [],
    comments: [],
  };

  const signFit = async (opts: {
    installationId?: string;
    cloudId?: string;
    aud?: string;
    iss?: string;
    principal?: string;
  } = {}) => {
    const cloudId = opts.cloudId ?? 'cloud-tenant-a';
    const installationId = opts.installationId ?? 'install-tenant-a';
    return new SignJWT({
      principal: opts.principal ?? 'account-123',
      app: {
        id: APP_ARI,
        installationId,
        apiBaseUrl: `https://api.atlassian.com/ex/jira/${cloudId}`,
      },
      context: {
        cloudId,
      },
    })
      .setProtectedHeader({ alg: 'RS256', kid: KID })
      .setIssuer(opts.iss ?? 'forge/invocation-token')
      .setAudience(opts.aud ?? APP_ARI)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
  };

  beforeAll(async () => {
    const kp = await generateKeyPair('RS256');
    privateKey = kp.privateKey;
    const pubJwk = await exportJWK(kp.publicKey);
    pubJwk.kid = KID;
    pubJwk.alg = 'RS256';
    pubJwk.use = 'sig';
    jwks = createLocalJWKSet({ keys: [pubJwk] });

    const app = createLockSmithApp({
      expectedAudiences: [APP_ARI],
      jwks,
      publicBaseUrl: 'https://locksmith-a2a.example.test',
      fetchImpl: createMockJiraFetch(jiraState),
    });

    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('serves /healthz with readiness and /.well-known/agent-card.json advertising Bearer JWT security', async () => {
    const healthRes = await fetch(`${baseUrl}/healthz`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      status: string;
      ready: boolean;
      configuredAudiences: number;
    };
    expect(health.status).toBe('ok');
    expect(health.ready).toBe(true);
    expect(health.configuredAudiences).toBe(1);

    const cardRes = await fetch(`${baseUrl}/.well-known/agent-card.json`);
    expect(cardRes.status).toBe(200);
    const card = (await cardRes.json()) as {
      name: string;
      capabilities: { streaming: boolean };
      securitySchemes?: Record<string, unknown>;
      securityRequirements?: unknown[];
    };
    expect(card.name).toBe('LockSmith');
    expect(card.capabilities.streaming).toBe(true);
    expect(card.securitySchemes?.forgeBearer).toBeDefined();
    expect((card.securityRequirements ?? []).length).toBeGreaterThan(0);
  });

  it('rejects unauthenticated, wrong-audience, and wrong-issuer requests with 401', async () => {
    const noAuth = await fetch(`${baseUrl}/a2a/json-rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'GetTask', params: { id: 'x' } }),
    });
    expect(noAuth.status).toBe(401);

    const wrongAudToken = await signFit({ aud: 'ari:cloud:ecosystem::app/wrong-app' });
    const wrongAud = await fetch(`${baseUrl}/a2a/json-rpc`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${wrongAudToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'GetTask', params: { id: 'x' } }),
    });
    expect(wrongAud.status).toBe(401);

    const wrongIssToken = await signFit({ iss: 'evil/issuer' });
    const wrongIss = await fetch(`${baseUrl}/a2a/json-rpc`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${wrongIssToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'GetTask', params: { id: 'x' } }),
    });
    expect(wrongIss.status).toBe(401);
  });

  it('streams ISSUE_ASSIGNMENT audit over SSE, pauses in input-required, creates 3 subtasks on Option A, and enforces tenant isolation on GetTask', async () => {
    const tokenA = await signFit({ installationId: 'install-tenant-a', cloudId: 'cloud-a' });

    // Step 1: SendStreamingMessage (ISSUE_ASSIGNMENT on SCRUM-42 with attached schema.sql + migration.sql)
    const streamRes = await fetch(`${baseUrl}/a2a/json-rpc`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokenA}`,
        'x-forge-oauth-user': 'mock-user-oauth-token',
        'x-forge-oauth-system': 'mock-system-oauth-token',
        'a2a-version': '1.0',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'req-1',
        method: 'SendStreamingMessage',
        params: {
          message: {
            messageId: 'msg-1',
            role: 'ROLE_USER',
            parts: [
              { text: 'Please audit the attached PostgreSQL 16 migration on SCRUM-42' },
              {
                data: {
                  invocationType: 'ISSUE_ASSIGNMENT',
                  userAccountId: 'account-123',
                  issue: { key: 'SCRUM-42', id: 'SCRUM-42' },
                },
              },
            ],
          },
        },
      }),
    });

    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('content-type')).toContain('text/event-stream');
    const rawSse = await streamRes.text();
    const events = parseSseJsonRpcEvents(rawSse);
    expect(events.length).toBeGreaterThanOrEqual(3);

    // Extract taskId and contextId from initial task event
    const firstResult = events[0].result as { task?: { id: string; contextId: string } };
    const taskId = firstResult.task?.id;
    const contextId = firstResult.task?.contextId;
    expect(taskId).toBeTruthy();
    expect(contextId).toBeTruthy();

    // Final event must be TASK_STATE_INPUT_REQUIRED with Option A/B/C prompt and pure CommonMark (zero raw HTML)
    const lastResult = events[events.length - 1].result as {
      statusUpdate?: { status: { state: string; message?: { parts?: { text?: string }[] } } };
    };
    expect(lastResult.statusUpdate?.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
    const gateText = lastResult.statusUpdate?.status.message?.parts?.[0]?.text ?? '';
    expect(gateText).toContain('Reply with **A**, **B**, or **C**');
    expect(gateText).toContain('#### What it found');
    expect(gateText).not.toMatch(/^\|/m);
    expect(gateText).not.toMatch(/<\/?(?:details|summary)\b/i);
    expect(gateText).not.toContain('\\(');

    // Verify Jira Issue Property saved state
    expect(jiraState.properties.has('SCRUM-42')).toBe(true);

    // Step 2: GetTask succeeds for Tenant A
    const getTaskRes = await fetch(`${baseUrl}/a2a/json-rpc`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokenA}`,
        'x-forge-oauth-system': 'mock-system-oauth-token',
        'a2a-version': '1.0',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'req-2',
        method: 'GetTask',
        params: { id: taskId },
      }),
    });
    expect(getTaskRes.status).toBe(200);
    const getTaskJson = (await getTaskRes.json()) as {
      result?: { id: string; status: { state: string } };
    };
    expect(getTaskJson.result?.id).toBe(taskId);
    expect(getTaskJson.result?.status.state).toBe('TASK_STATE_INPUT_REQUIRED');

    // Step 3: Tenant B MUST NOT access Tenant A's task
    const tokenB = await signFit({ installationId: 'install-tenant-b', cloudId: 'cloud-b' });
    const crossTenantRes = await fetch(`${baseUrl}/a2a/json-rpc`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokenB}`,
        'a2a-version': '1.0',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'req-3',
        method: 'GetTask',
        params: { id: taskId },
      }),
    });
    const crossTenantJson = (await crossTenantRes.json()) as { error?: { code: number } };
    expect(crossTenantJson.error).toBeDefined();

    // Step 4: Resume input-required with Option A -> creates 3 sequenced Jira sub-tasks + completes
    const resumeRes = await fetch(`${baseUrl}/a2a/json-rpc`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokenA}`,
        'x-forge-oauth-user': 'mock-user-oauth-token',
        'x-forge-oauth-system': 'mock-system-oauth-token',
        'a2a-version': '1.0',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'req-4',
        method: 'SendStreamingMessage',
        params: {
          message: {
            messageId: 'msg-2',
            taskId,
            contextId,
            role: 'ROLE_USER',
            parts: [
              { text: 'Option A - generate 3-phase expand-contract SQL and subtasks' },
              {
                data: {
                  invocationType: 'COMMENT_MENTION',
                  issue: { key: 'SCRUM-42' },
                },
              },
            ],
          },
        },
      }),
    });

    expect(resumeRes.status).toBe(200);
    const resumeEvents = parseSseJsonRpcEvents(await resumeRes.text());
    const finalResume = resumeEvents[resumeEvents.length - 1].result as {
      statusUpdate?: { status: { state: string; message?: { parts?: { text?: string }[] } } };
    };
    expect(finalResume.statusUpdate?.status.state).toBe('TASK_STATE_COMPLETED');
    const finalText = finalResume.statusUpdate?.status.message?.parts?.[0]?.text ?? '';
    expect(finalText).toContain('01_expand.sql');
    expect(finalText).toContain('02_backfill_batched.sql');
    expect(finalText).toContain('03_contract.sql');
    expect(finalText).toContain('SCRUM-101');
    expect(jiraState.createdIssues).toHaveLength(3);
  });

  it('completes immediately for safe migrations and supports CancelTask on paused tasks', async () => {
    const token = await signFit({ installationId: 'install-tenant-c', cloudId: 'cloud-c' });

    // Safe inline migration -> completes immediately without input-required
    const safeRes = await fetch(`${baseUrl}/a2a/json-rpc`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'a2a-version': '1.0',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'safe-1',
        method: 'SendStreamingMessage',
        params: {
          message: {
            messageId: 'safe-msg-1',
            role: 'ROLE_USER',
            parts: [{ text: `\`\`\`sql\n${SAMPLE_SAFE_MIGRATION.migrationSql}\n\`\`\`` }],
          },
        },
      }),
    });
    const safeEvents = parseSseJsonRpcEvents(await safeRes.text());
    const lastSafe = safeEvents[safeEvents.length - 1].result as {
      statusUpdate?: { status: { state: string } };
    };
    expect(lastSafe.statusUpdate?.status.state).toBe('TASK_STATE_COMPLETED');

    // Start a blocking migration, then CancelTask
    const pauseRes = await fetch(`${baseUrl}/a2a/json-rpc`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'a2a-version': '1.0',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'cancel-start',
        method: 'SendStreamingMessage',
        params: {
          message: {
            messageId: 'cancel-msg-1',
            role: 'ROLE_USER',
            parts: [{ text: 'sample' }],
          },
        },
      }),
    });
    const pauseEvents = parseSseJsonRpcEvents(await pauseRes.text());
    const pauseTaskId = (pauseEvents[0].result as { task: { id: string } }).task.id;

    const cancelRes = await fetch(`${baseUrl}/a2a/json-rpc`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'a2a-version': '1.0',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'cancel-2',
        method: 'CancelTask',
        params: { id: pauseTaskId },
      }),
    });
    const cancelJson = (await cancelRes.json()) as {
      result?: { id: string; status: { state: string } };
    };
    expect(cancelJson.result?.status.state).toBe('TASK_STATE_CANCELED');
  });

  it('recovers a paused input-required task across a simulated stateless serverless cold start via Jira Issue Properties', async () => {
    const sharedJiraState: MockJiraState = {
      properties: new Map(),
      createdIssues: [],
      comments: [],
    };
    const mockFetch = createMockJiraFetch(sharedJiraState);

    // Instance 1 handles initial assignment -> pauses in input-required & persists to Jira Issue Property
    const app1 = createLockSmithApp({
      expectedAudiences: [APP_ARI],
      jwks,
      fetchImpl: mockFetch,
    });
    const s1 = await new Promise<http.Server>((resolve) => {
      const srv = app1.listen(0, '127.0.0.1', () => resolve(srv));
    });
    const url1 = `http://127.0.0.1:${(s1.address() as AddressInfo).port}`;

    // Instance 2 is a completely fresh cold-start instance with empty in-memory TaskStore!
    const app2 = createLockSmithApp({
      expectedAudiences: [APP_ARI],
      jwks,
      fetchImpl: mockFetch,
    });
    const s2 = await new Promise<http.Server>((resolve) => {
      const srv = app2.listen(0, '127.0.0.1', () => resolve(srv));
    });
    const url2 = `http://127.0.0.1:${(s2.address() as AddressInfo).port}`;

    try {
      const token = await signFit({ installationId: 'install-cold-1', cloudId: 'cloud-cold-1' });
      const res1 = await fetch(`${url1}/a2a/json-rpc`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'x-forge-oauth-user': 'u-tok',
          'x-forge-oauth-system': 's-tok',
          'a2a-version': '1.0',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'cold-1',
          method: 'SendStreamingMessage',
          params: {
            message: {
              messageId: 'cold-m1',
              role: 'ROLE_USER',
              parts: [
                { text: 'Audit SCRUM-42' },
                { data: { invocationType: 'ISSUE_ASSIGNMENT', issue: { key: 'SCRUM-42' } } },
              ],
            },
          },
        }),
      });
      const ev1 = parseSseJsonRpcEvents(await res1.text());
      const taskId = (ev1[0].result as { task: { id: string } }).task.id;
      const contextId = (ev1[0].result as { task: { contextId: string } }).task.contextId;

      // Call GetTask on COLD Instance 2 (must find task via JQL locksmithTaskId + Issue Property!)
      const get2 = await fetch(`${url2}/a2a/json-rpc`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'x-forge-oauth-system': 's-tok',
          'a2a-version': '1.0',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'cold-2',
          method: 'GetTask',
          params: { id: taskId },
        }),
      });
      const get2Json = (await get2.json()) as { result?: { id: string; status: { state: string } } };
      expect(get2Json.result?.id).toBe(taskId);
      expect(get2Json.result?.status.state).toBe('TASK_STATE_INPUT_REQUIRED');

      // Resume Option B on COLD Instance 2 -> completes cleanly and logs comment!
      const res2 = await fetch(`${url2}/a2a/json-rpc`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'x-forge-oauth-user': 'u-tok',
          'x-forge-oauth-system': 's-tok',
          'a2a-version': '1.0',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'cold-3',
          method: 'SendStreamingMessage',
          params: {
            message: {
              messageId: 'cold-m2',
              taskId,
              contextId,
              role: 'ROLE_USER',
              parts: [
                { text: 'B' },
                { data: { invocationType: 'COMMENT_MENTION', issue: { key: 'SCRUM-42' } } },
              ],
            },
          },
        }),
      });
      const ev2 = parseSseJsonRpcEvents(await res2.text());
      const last2 = ev2[ev2.length - 1].result as {
        statusUpdate?: { status: { state: string } };
      };
      expect(last2.statusUpdate?.status.state).toBe('TASK_STATE_COMPLETED');
      expect(sharedJiraState.comments).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => s1.close(() => resolve()));
      await new Promise<void>((resolve) => s2.close(() => resolve()));
    }
  });

  it('resolves numeric Jira workItem.id (e.g. 66454) into real issueKey (PLAT-33513) and projectKey (PLAT) for Option A subtasks', async () => {
    const token = await signFit({ installationId: 'install-numeric-1', cloudId: 'cloud-num-1' });
    const beforeCount = jiraState.createdIssues.length;

    const r1 = await fetch(`${baseUrl}/a2a/json-rpc`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-forge-oauth-user': 'u-tok',
        'x-forge-oauth-system': 's-tok',
        'a2a-version': '1.0',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'num-1',
        method: 'SendStreamingMessage',
        params: {
          message: {
            messageId: 'num-m1',
            role: 'ROLE_USER',
            parts: [
              { text: 'Audit assigned work item' },
              { data: { invocationType: 'ISSUE_ASSIGNMENT', workItem: { id: '66454' } } },
            ],
          },
        },
      }),
    });

    const ev1 = parseSseJsonRpcEvents(await r1.text());
    const taskId = (ev1[0].result as { task: { id: string } }).task.id;
    const contextId = (ev1[0].result as { task: { contextId: string } }).task.contextId;
    const lastGate = ev1[ev1.length - 1].result as {
      statusUpdate?: { status: { state: string; message?: { parts?: { text?: string }[] } } };
    };
    expect(lastGate.statusUpdate?.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
    const gateMd = lastGate.statusUpdate?.status.message?.parts?.[0]?.text ?? '';
    expect(gateMd).toContain('PLAT-33513');
    expect(gateMd).not.toContain('(66454)');

    const r2 = await fetch(`${baseUrl}/a2a/json-rpc`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-forge-oauth-user': 'u-tok',
        'x-forge-oauth-system': 's-tok',
        'a2a-version': '1.0',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'num-2',
        method: 'SendStreamingMessage',
        params: {
          message: {
            messageId: 'num-m2',
            taskId,
            contextId,
            role: 'ROLE_USER',
            parts: [
              { text: 'A' },
              { data: { invocationType: 'COMMENT_MENTION', workItem: { id: '66454' } } },
            ],
          },
        },
      }),
    });
    const ev2 = parseSseJsonRpcEvents(await r2.text());
    const finalRes = ev2[ev2.length - 1].result as {
      statusUpdate?: { status: { state: string; message?: { parts?: { text?: string }[] } } };
    };
    expect(finalRes.statusUpdate?.status.state).toBe('TASK_STATE_COMPLETED');
    const newSubtasks = jiraState.createdIssues.slice(beforeCount);
    expect(newSubtasks).toHaveLength(3);
    expect(newSubtasks[0].key).toMatch(/^PLAT-\d+$/);
    expect((newSubtasks[0].fields.parent as { key: string }).key).toBe('PLAT-33513');
  });

  it('blocks Option A server-side on fail-closed DO $$ migrations and denies restricted users access to cached ticket tasks', async () => {
    const token = await signFit({ installationId: 'install-gate-1', cloudId: 'cloud-gate-1' });
    const beforeCount = jiraState.createdIssues.length;

    // 1. Fail-closed DO $$ migration pauses in input-required with Option A disabled
    const r1 = await fetch(`${baseUrl}/a2a/json-rpc`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-forge-oauth-user': 'mock-user-oauth-token',
        'x-forge-oauth-system': 'mock-system-oauth-token',
        'a2a-version': '1.0',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'fc-1',
        method: 'SendStreamingMessage',
        params: {
          message: {
            messageId: 'fc-m1',
            role: 'ROLE_USER',
            parts: [
              { text: "```sql\nDO $$ BEGIN EXECUTE 'ALTER TABLE orders DROP COLUMN status'; END $$;\n```" },
            ],
          },
        },
      }),
    });
    const ev1 = parseSseJsonRpcEvents(await r1.text());
    const taskId = (ev1[0].result as { task: { id: string } }).task.id;
    const contextId = (ev1[0].result as { task: { contextId: string } }).task.contextId;
    const gateMd =
      (
        ev1[ev1.length - 1].result as {
          statusUpdate?: { status: { message?: { parts?: { text?: string }[] } } };
        }
      ).statusUpdate?.status.message?.parts?.[0]?.text ?? '';
    expect(gateMd).toContain('disabled');

    // 2. Attempting to force Option A MUST stay in TASK_STATE_INPUT_REQUIRED with zero subtasks created
    const r2 = await fetch(`${baseUrl}/a2a/json-rpc`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-forge-oauth-user': 'mock-user-oauth-token',
        'a2a-version': '1.0',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'fc-2',
        method: 'SendStreamingMessage',
        params: {
          message: {
            messageId: 'fc-m2',
            taskId,
            contextId,
            role: 'ROLE_USER',
            parts: [{ text: 'A' }],
          },
        },
      }),
    });
    const ev2 = parseSseJsonRpcEvents(await r2.text());
    const blockedStatus = (
      ev2[ev2.length - 1].result as {
        statusUpdate?: { status: { state: string; message?: { parts?: { text?: string }[] } } };
      }
    ).statusUpdate?.status;
    expect(blockedStatus?.state).toBe('TASK_STATE_INPUT_REQUIRED');
    expect(blockedStatus?.message?.parts?.[0]?.text).toContain('Option A is disabled');
    expect(jiraState.createdIssues.length).toBe(beforeCount);

    // 3. Same-site user denied access to SCRUM-42 (403) MUST NOT read another user's cached task
    const tokenSameSite = await signFit({
      installationId: 'install-tenant-a',
      cloudId: 'cloud-a',
      principal: 'restricted-user',
    });
    const propVal = jiraState.properties.get('SCRUM-42') as { taskId?: string } | undefined;
    expect(propVal?.taskId).toBeTruthy();

    const deniedGet = await fetch(`${baseUrl}/a2a/json-rpc`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokenSameSite}`,
        'x-forge-oauth-user': 'denied-user-token',
        'x-forge-oauth-system': 'mock-system-oauth-token',
        'a2a-version': '1.0',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'sec-1',
        method: 'GetTask',
        params: { id: propVal!.taskId },
      }),
    });
    const deniedJson = (await deniedGet.json()) as { error?: { code: number } };
    expect(deniedJson.error).toBeDefined();
  });
});
