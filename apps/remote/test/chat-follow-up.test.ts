import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SAMPLE_PRODUCTION_OUTAGE } from '@locksmith/core';
import { createLockSmithApp } from '../src/app.js';
import { contextIdForIssue, issueIdFromContext } from '../src/invocation.js';

const APP_ARI = 'ari:cloud:ecosystem::app/11111111-2222-3333-4444-555555555555';
const MIGRATION = SAMPLE_PRODUCTION_OUTAGE.migrationSql;
const SAFE = "SET lock_timeout = '2s';\nCREATE INDEX CONCURRENTLY idx_orders_status ON orders (status);";
const TICKET = 'PLAT-10';
const TICKET_ID = '66010';

type Node = { type: string; text?: string; content?: Node[]; attrs?: unknown };
const doc = (...content: Node[]): Node => ({ type: 'doc', content });
const code = (text: string): Node => ({ type: 'codeBlock', content: [{ type: 'text', text }] });
const line = (text: string): Node => ({ type: 'paragraph', content: [{ type: 'text', text }] });

/** A small Jira site with one ticket. It outlives the server, like the real one. */
class FakeJira {
  issues = new Map<string, { id: string; fields: Record<string, unknown> }>();
  properties = new Map<string, Record<string, unknown>>();
  subtasks: string[] = [];
  /** Tokens of people who may not open the ticket. */
  denied = new Set<string>();
  /** Public files on GitHub, and attachments by their ID. */
  files = new Map<string, string>();
  private next = 11;

  constructor() {
    this.issues.set(TICKET, {
      id: TICKET_ID,
      fields: { summary: 'Upgrade orders', project: { key: 'PLAT' }, attachment: [], comment: { comments: [] } },
    });
    this.describe(code(MIGRATION));
  }

  get ticket() {
    return this.issues.get(TICKET)!.fields as Record<string, unknown> & { comment: { comments: { body: unknown }[] } };
  }

  describe(...content: Node[]) {
    this.ticket.description = doc(...content);
  }

  get comments() {
    return this.ticket.comment.comments;
  }

  private find(keyOrId: string) {
    for (const [key, issue] of this.issues) if (key === keyOrId || issue.id === keyOrId) return { key, ...issue };
    return undefined;
  }

  fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const reply = (status: number, value: unknown = {}) => new Response(JSON.stringify(value), { status });
    if (this.denied.has(new Headers(init?.headers).get('authorization') ?? '')) return reply(403);
    if (url.includes('githubusercontent.com') || url.includes('/attachment/content/')) {
      const file = this.files.get(url.replace(/^.*\/content\//, ''));
      return file === undefined ? reply(404) : new Response(file);
    }

    if (url.endsWith('/search/jql')) {
      const taskId = /locksmithTaskId\s*=\s*"([^"]+)"/.exec(body.jql ?? '')?.[1];
      const hit = [...this.properties].find(([id, value]) => id.endsWith('a2a-state') && value.taskId === taskId);
      return reply(200, { issues: hit ? [{ key: hit[0].split('/')[0] }] : [] });
    }
    if (url.includes('/createmeta/')) return reply(200, { issueTypes: [{ id: '5', name: 'Sub-task', subtask: true }] });
    if (method === 'POST' && url.endsWith('/rest/api/3/issue')) {
      const key = `PLAT-${this.next++}`;
      this.issues.set(key, { id: `7${this.next}`, fields: body.fields });
      this.subtasks.push(key);
      return reply(201, { key });
    }
    const [, keyOrId, rest = ''] = /\/issue\/([^/?]+)(.*)$/.exec(url) ?? [];
    const issue = keyOrId ? this.find(decodeURIComponent(keyOrId)) : undefined;
    if (!issue) return reply(404);
    if (rest.startsWith('/properties/')) {
      const id = `${issue.key}/${rest.slice('/properties/'.length)}`;
      if (method === 'PUT') this.properties.set(id, body);
      if (method === 'PUT') return reply(200);
      return this.properties.has(id) ? reply(200, { value: this.properties.get(id) }) : reply(404);
    }
    if (rest === '/comment') {
      (issue.fields as { comment: { comments: unknown[] } }).comment.comments.push({ body: body.body });
      return reply(201);
    }
    return reply(200, { id: issue.id, key: issue.key, fields: issue.fields });
  }) as typeof fetch;
}

interface Answer {
  state: string;
  text: string;
  working: string;
  taskId: string;
  contextId: string;
}

let sign: (principal: string) => Promise<string>;
let jwks: ReturnType<typeof createLocalJWKSet>;
let servers: http.Server[] = [];
let jira: FakeJira;

async function startServer(): Promise<string> {
  const app = createLockSmithApp({ expectedAudiences: [APP_ARI], jwks, fetchImpl: jira.fetch });
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Talks to the agent the way Jira does: the ticket is only sent with the first message. */
class Chat {
  contextId?: string;
  taskId?: string;
  constructor(
    private url: string,
    private user = 'maya',
  ) {}

  assign = () =>
    this.post([
      { text: `You have been assigned to a work item "Upgrade orders". Analyze the details and get started.` },
      {
        data: {
          invocationType: 'ISSUE_ASSIGNMENT',
          workItem: { id: TICKET_ID, key: TICKET, summary: this.summary, description: this.description },
        },
      },
    ]);
  summary = 'Upgrade orders';
  description = '';

  say = (text: string) => this.post([{ text }]);

  /** Vercel can replace the server at any time. The new one starts with an empty memory. */
  async restart() {
    this.url = await startServer();
  }

  private async post(parts: unknown[]): Promise<Answer> {
    const message = { messageId: crypto.randomUUID(), role: 'ROLE_USER', parts, contextId: this.contextId, taskId: this.taskId };
    const res = await fetch(`${this.url}/a2a/json-rpc`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await sign(this.user)}`,
        'x-forge-oauth-user': `token-${this.user}`,
        'x-forge-oauth-system': 'token-system',
        'a2a-version': '1.0',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendStreamingMessage', params: { message } }),
    });
    const events = (await res.text())
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => JSON.parse(l.slice(5)));
    const failed = events.find((e) => e.error);
    if (failed) throw new Error(JSON.stringify(failed.error));
    type Status = { state: string; message: { parts: { text: string }[] } };
    const statuses: Status[] = events.map((e) => e.result.task?.status ?? e.result.statusUpdate?.status).filter(Boolean);
    const end = statuses[statuses.length - 1];
    const task = events[0].result.task;
    this.contextId = task.contextId;
    // Jira only sends the task along while it is waiting for an answer.
    this.taskId = end.state === 'TASK_STATE_INPUT_REQUIRED' ? task.id : undefined;
    return {
      state: end.state.replace('TASK_STATE_', ''),
      text: end.message.parts[0].text,
      working: statuses[0].message.parts[0].text,
      taskId: task.id,
      contextId: task.contextId,
    };
  }
}

beforeAll(async () => {
  const keys = await generateKeyPair('RS256');
  jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] });
  sign = (principal) =>
    new SignJWT({
      principal,
      app: { id: APP_ARI, installationId: 'install-1', apiBaseUrl: 'https://api.atlassian.com/ex/jira/cloud-1' },
      context: { cloudId: 'cloud-1' },
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer('forge/invocation-token')
      .setAudience(APP_ARI)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(keys.privateKey);
});

let chat: Chat;
beforeEach(async () => {
  jira = new FakeJira();
  chat = new Chat(await startServer());
});
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise((done) => s.close(done))));
  servers = [];
});

describe('A chat about a ticket', () => {
  it('writes the ticket into the chat ID, and reads it back', () => {
    for (const id of ['1', '66010', '99999999999999']) {
      const contextId = contextIdForIssue(id)!;
      expect(contextId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(issueIdFromContext(contextId)).toBe(id);
    }
    expect(contextIdForIssue('PLAT-10')).toBeUndefined();
    expect(issueIdFromContext('3b241101-e2bb-4255-8caf-4136c566a962')).toBeUndefined();
  });

  it('keeps the first answer as it was', async () => {
    const first = await chat.assign();
    expect(first.working).toBe('Reading the ticket and checking its SQL against PostgreSQL 16...');
    expect(first.state).toBe('INPUT_REQUIRED');
    expect(first.text).toContain('### Your call\n\nNothing has been changed. Reply with **A**, **B**, or **C**:');
    expect(issueIdFromContext(first.contextId)).toBe(TICKET_ID);

    const done = await chat.say('A');
    expect(done.state).toBe('COMPLETED');
    expect(done.text).toContain('### Done: three sub-tasks added');
    expect(jira.subtasks).toEqual(['PLAT-11', 'PLAT-12', 'PLAT-13']);
  });

  it('uses the PostgreSQL version that the ticket names', async () => {
    chat.description = 'Runs on PostgreSQL 14.';
    jira.describe(line('Runs on PostgreSQL 14.'), code(MIGRATION));
    expect((await chat.assign()).working).toContain('against PostgreSQL 14...');
    expect(jira.properties.get(`${TICKET}/locksmith-a2a-state`)?.pgVersion).toBe(14);
    await chat.say('B');
    expect((await chat.say('check again')).working).toContain('against PostgreSQL 14...');
  });

  for (const restart of [false, true]) {
    describe(restart ? 'after the server has restarted' : 'on the same server', () => {
      const next = async () => {
        if (restart) await chat.restart();
      };

      it('checks the ticket again when its SQL has changed', async () => {
        await chat.assign();
        const firstChat = chat.contextId;
        await chat.say('A');
        jira.describe(code(SAFE));
        await next();
        const again = await chat.say('Check this ticket again.');
        expect(again.state).toBe('COMPLETED');
        expect(again.contextId).toBe(firstChat);
        expect(again.text).toContain(TICKET);
        expect(again.text).not.toContain('Critical');
        expect(jira.subtasks).toHaveLength(3);
      });

      it('answers "thanks" with the result, and does nothing else', async () => {
        await chat.assign();
        await chat.say('A');
        await next();
        const answer = await chat.say('Thanks!');
        expect(answer.state).toBe('COMPLETED');
        expect(answer.text).toContain('You picked A. The safer version is in **PLAT-11**, **PLAT-12** and **PLAT-13**.');
        expect(answer.text).toContain('reply **check again**');
        expect(jira.subtasks).toHaveLength(3);
      });

      it('never adds the sub-tasks twice, but adds back a deleted one', async () => {
        await chat.assign();
        await chat.say('A');
        await next();
        const second = await chat.say('A');
        expect(second.text).toContain('### The three sub-tasks are already on this ticket');
        expect(jira.subtasks).toHaveLength(3);

        jira.issues.delete('PLAT-12');
        await next();
        expect((await chat.say('A')).text).toContain('### Done');
        expect(jira.subtasks).toEqual(['PLAT-11', 'PLAT-12', 'PLAT-13', 'PLAT-14']);
      });

      it('says so when the sub-tasks are already there', async () => {
        await chat.assign();
        await chat.say('A');
        await next();
        const again = await chat.say('check again');
        expect(again.state).toBe('INPUT_REQUIRED');
        expect(again.text).toContain('already on this ticket, in **PLAT-11**, **PLAT-12** and **PLAT-13**');
      });

      it('shows changed SQL first, and applies nothing until there is a new choice', async () => {
        await chat.assign();
        await chat.say('A');
        jira.describe(code('DROP TABLE orders;'));
        await next();
        const answer = await chat.say('B');
        expect(answer.state).toBe('INPUT_REQUIRED');
        expect(answer.text).toContain('The SQL on this ticket has changed since my last report');
        expect(jira.comments).toHaveLength(0);
        await next();
        expect((await chat.say('B')).state).toBe('COMPLETED');
        expect(jira.comments).toHaveLength(1);
      });

      it('lets the user add B after A, without reading its own comment back', async () => {
        await chat.assign();
        await chat.say('A');
        await next();
        expect((await chat.say('B')).state).toBe('COMPLETED');
        expect(jira.comments).toHaveLength(1);
        const before = jira.properties.get(`${TICKET}/locksmith-a2a-state`)?.migrationSql;
        await next();
        await chat.say('check again');
        expect(jira.properties.get(`${TICKET}/locksmith-a2a-state`)?.migrationSql).toBe(before);
      });

      it('takes only a clear choice while it is waiting', async () => {
        await chat.assign();
        for (const text of ['What is option B?', "Don't create the sub-tasks yet", 'Is a waiver needed?', 'ok']) {
          await next();
          const answer = await chat.say(text);
          expect(answer.state, text).toBe('INPUT_REQUIRED');
          expect(answer.text, text).toContain('### I need a clear choice');
        }
        expect(jira.subtasks).toHaveLength(0);
        expect(jira.comments).toHaveLength(0);
        await next();
        expect((await chat.say('a')).text).toContain('### Done: three sub-tasks added');
      });

      it('answers a question about a line, before and after the choice', async () => {
        await chat.assign();
        await next();
        const waiting = await chat.say('Why is line 4 critical?');
        expect(waiting.state).toBe('INPUT_REQUIRED');
        expect(waiting.text).toContain('### Line 4: SET NOT NULL on orders.billing_email');
        expect(waiting.text).toContain('```sql\nALTER TABLE orders ALTER COLUMN billing_email SET NOT NULL\n```');
        expect(waiting.text).toContain("**Why it's critical:** ");
        expect(waiting.text).toContain('**The safer way:** ');
        expect(waiting.text).toContain('Reply with **A**, **B**, or **C**, or ask about another line.');
        expect(jira.subtasks).toHaveLength(0);
        expect((await chat.say('and line 99?')).text).toContain('The problems are on lines 2, 3, 4, 5, 6 and 7.');

        expect((await chat.say('A')).text).toContain('### Done: three sub-tasks added');
        await next();
        const after = await chat.say('explain line 4');
        expect(after.state).toBe('COMPLETED');
        expect(after.text).toContain('### Line 4: SET NOT NULL');
        expect(jira.subtasks).toHaveLength(3);
      });

      it('reads the ticket again while it is waiting', async () => {
        await chat.assign();
        jira.describe(code(SAFE));
        await next();
        expect((await chat.say('I changed the SQL, please check it again')).state).toBe('COMPLETED');
      });

      it('finds the SQL that was missing at first', async () => {
        jira.describe(line('SQL will follow.'));
        const first = await chat.assign();
        expect(first.state).toBe('INPUT_REQUIRED');
        expect(first.text).toContain(`### I didn't find any SQL in ${TICKET}`);
        jira.describe(code(MIGRATION));
        await next();
        expect((await chat.say('check again')).text).toContain('### Your call');
      });

      it('checks SQL that is pasted into the chat, on the same ticket', async () => {
        await chat.assign();
        await chat.say('B');
        await next();
        const pasted = await chat.say('And this one?\n\nALTER TABLE invoices\n  ALTER COLUMN total TYPE numeric(12,2);\nDROP TABLE old_orders;');
        expect(pasted.state).toBe('INPUT_REQUIRED');
        expect(pasted.text).toContain('invoices');
        expect(pasted.text).toContain('old_orders');
        expect(pasted.text).not.toContain('has changed since');
        const { migrationSql } = jira.properties.get(`${TICKET}/locksmith-a2a-state`) as { migrationSql: string };
        expect(migrationSql).toBe('ALTER TABLE invoices\n  ALTER COLUMN total TYPE numeric(12,2);\nDROP TABLE old_orders;');
      });
    });
  }

  it('does not show a result to someone who cannot open the ticket', async () => {
    await chat.assign();
    await chat.say('A');
    jira.denied.add('Bearer token-sam');
    const other = new Chat((chat as unknown as { url: string }).url, 'sam');
    other.contextId = chat.contextId;
    for (const text of ['Thanks!', 'A', 'check again']) {
      const answer = await other.say(text);
      expect(answer.text, text).toContain("### I can't open that ticket");
      expect(answer.text, text).not.toMatch(/PLAT-\d/);
    }
    expect(jira.subtasks).toHaveLength(3);
  });
});

describe('Files', () => {
  const repo = 'https://raw.githubusercontent.com/acme/shop/main';
  const saved = () => jira.properties.get(`${TICKET}/locksmith-a2a-state`) as { migrationSql: string; schemaSql?: string };

  it('checks a link that is sent in the chat instead of the SQL on the ticket', async () => {
    jira.files.set(`${repo}/V7.sql`, 'DROP TABLE carts;');
    jira.files.set(`${repo}/V8.sql`, 'ALTER TABLE coupons ADD COLUMN used boolean;');
    jira.files.set(`${repo}/schema.sql`, 'CREATE TABLE carts (id bigint PRIMARY KEY);');
    await chat.assign();
    const answer = await chat.say(
      `Check these too: https://github.com/acme/shop/blob/main/V7.sql ${repo}/V8.sql ${repo}/schema.sql`,
    );
    expect(answer.text).toContain('### Your call');
    expect(saved().migrationSql).toBe('DROP TABLE carts;\n\n-- V8.sql\nALTER TABLE coupons ADD COLUMN used boolean;');
    expect(saved().schemaSql).toContain('CREATE TABLE carts');
  });

  it('says so when a link cannot be read, and reports on nothing else', async () => {
    await chat.assign();
    const answer = await chat.say(`${repo}/private.sql`);
    expect(answer.state).toBe('INPUT_REQUIRED');
    expect(answer.text).toContain("### I couldn't read that file");
    expect(answer.text).toContain(`${repo}/private.sql`);
    expect(answer.text).not.toContain('What it found');
    expect((await chat.say('check again')).text).toContain('### Your call');
  });

  it('reads links on the ticket when it has no SQL of its own', async () => {
    jira.files.set(`${repo}/V7.sql`, 'DROP TABLE carts;');
    jira.describe(line(`Migration: ${repo}/V7.sql`));
    await chat.assign();
    expect(saved().migrationSql).toBe('DROP TABLE carts;');
    jira.describe(line(`Migration: ${repo}/V7.sql`), code(MIGRATION));
    await chat.say('check again');
    expect(saved().migrationSql).toBe(MIGRATION.trim());
  });

  it('names every file that is not in the report', async () => {
    jira.files.set('a1', SAFE);
    jira.ticket.attachment = [
      { id: 'a1', filename: 'V1.sql', size: 90 },
      { id: 'a2', filename: 'V2.sql', size: 90 },
      { id: 'a3', filename: 'dump.sql', size: 900_000 },
    ];
    const answer = await chat.assign();
    expect(answer.state).toBe('COMPLETED');
    expect(answer.text).toContain(
      "**Not checked:** `dump.sql` (>256KB limit), `V2.sql` (could not be read). This report doesn't cover those files.",
    );
  });
});

describe('Text from Rovo Chat', () => {
  const saved = () => jira.properties.get(`${TICKET}/locksmith-a2a-state`) as { migrationSql: string; schemaSql?: string };

  // This is how Rovo Chat really sends pasted SQL: as Markdown, with escaped characters.
  it('reads names with underscores as they were typed', async () => {
    await chat.assign();
    const answer = await chat.say(
      'What about this one?  \nALTER TABLE order\\_items  \n  ALTER COLUMN line\\_total TYPE numeric(12,2);  \nCREATE INDEX idx\\_items\\_total ON order\\_items (line\\_total);',
    );
    expect(answer.text).toContain('order_items');
    expect(answer.text).not.toContain('unknown_table');
    expect(answer.text).toContain('Reply with **A**, **B**, or **C**');
    expect(saved().migrationSql).toBe(
      'ALTER TABLE order_items\n  ALTER COLUMN line_total TYPE numeric(12,2);\nCREATE INDEX idx_items_total ON order_items (line_total);',
    );
  });

  it('leaves the ticket itself as it is, because Jira sends that as plain text', async () => {
    jira.describe(line("ALTER TABLE notes ADD CHECK (body NOT LIKE 'a\\_b');"));
    await chat.assign();
    expect(saved().migrationSql).toBe("ALTER TABLE notes ADD CHECK (body NOT LIKE 'a\\_b');");
  });
});

describe('A chat without a ticket', () => {
  it('asks for one, and takes a number in any case', async () => {
    const hello = await chat.say('Hi, our hash is SHA-256 and the file is UTF-8. Can you help?');
    expect(hello.state).toBe('INPUT_REQUIRED');
    expect(hello.text).toContain('### Which ticket should I check?');
    expect((await chat.say('PLAT-999')).text).toContain("### I can't open `PLAT-999`");
    expect((await chat.say('check plat-10')).text).toContain('### Your call');
    await chat.say('A');
    expect(jira.subtasks).toHaveLength(3);
  });

  it('checks pasted SQL and keeps it for the reply', async () => {
    const pasted = await chat.say('DROP TABLE orders;');
    expect(pasted.text).toContain('### Your call');
    expect((await chat.say('C')).state).toBe('COMPLETED');
    expect((await chat.say('thanks')).text).toContain('### This check is done');
  });

  it('answers instead of failing when it no longer has the task', async () => {
    await chat.say('DROP TABLE orders;');
    const chatId = chat.contextId;
    await chat.restart();
    const answer = await chat.say('B');
    expect(answer.state).toBe('INPUT_REQUIRED');
    expect(answer.contextId).toBe(chatId);
    expect(answer.text).toContain('I no longer have the SQL from earlier');
    expect((await chat.say('DROP TABLE orders;')).text).toContain('### Your call');
  });
});
