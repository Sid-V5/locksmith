import { describe, expect, it } from 'vitest';
import {
  analyzeMigration,
  asksAboutReport,
  asksForAnotherCheck,
  extractSqlFromText,
  parseHumanDecision,
  plainTextFromMarkdown,
} from '../src/index.js';

const chatSql = (text: string) => extractSqlFromText(text, { chat: true }).migrationSql;
const ticketSql = (text: string) => extractSqlFromText(text).migrationSql;

describe('A reply only counts as approval when it is a clear choice', () => {
  it.each([
    ['A', 'A'],
    ['a', 'A'],
    ['(A)', 'A'],
    ['A.', 'A'],
    ['A!', 'A'],
    ['**A**', 'A'],
    ['A please', 'A'],
    ['A, thanks', 'A'],
    ['ok, A', 'A'],
    ['Yes, option A please', 'A'],
    ['Pick A', 'A'],
    ['I choose A', 'A'],
    ["Let's go with A", 'A'],
    ["I'd like to go with option A, it is the safest", 'A'],
    ['Option A - create subtasks', 'A'],
    ['Create the three sub-tasks', 'A'],
    ['Please generate 3-phase expand-contract SQL', 'A'],
    ['Synthesize 3-phase zero-downtime Expand-Contract SQL for this ticket', 'A'],
    ['b', 'B'],
    ['B instead', 'B'],
    ['Add the time limits', 'B'],
    ['Wrap with lock_timeout guardrails', 'B'],
    ['c - planned window', 'C'],
    ['Log a DBA maintenance-window waiver', 'C'],
  ])('%s → %s', (reply, decision) => {
    expect(parseHumanDecision(reply)).toBe(decision);
  });

  it.each([
    'a quick question',
    'A quick question about this',
    'what is option B?',
    'what is option B',
    'Tell me about option C',
    'I want to know more about option C',
    'option B sounds risky',
    'option A, what does it do',
    'Which one is safer, A or B?',
    'A or B',
    'A and B',
    'A/B',
    'do not create sub-tasks',
    "don't use option A",
    'don\u2019t do A yet',
    'not A',
    'Never mind, no',
    'I will do the rewrite myself',
    'Can you explain why a sub-task is needed?',
    'Is a waiver needed?',
    'create a sub-task for Sam',
    'create sub-tasks for phase 1 only',
    'set lock_timeout to 10 seconds',
    'B-tree index',
    'A.M. is better for us',
    'maybe A',
    'yes',
    'go ahead',
    'thanks!',
    'Check this ticket again.',
    '',
  ])('asks again after: %s', (reply) => {
    expect(parseHumanDecision(reply)).toBe('UNKNOWN');
  });
});

describe('A question about SQL is not SQL', () => {
  it.each([
    'Is the CREATE INDEX in this ticket safe?',
    'Does the ALTER TABLE lock anything?',
    'Why is ALTER TABLE orders blocked?',
    'Does ALTER TABLE orders ADD COLUMN need a lock?',
    'I think ALTER TABLE orders ADD COLUMN is safe',
    'the CREATE INDEX on orders is slow',
    'what does `DROP TABLE` do',
    'What about the DO $ block?',
    'Our cluster is down. Please truncate the logs and reindex later.',
    'With option A',
    'Set up a call; thanks',
  ])('chat: %s', (text) => {
    expect(chatSql(text)).toBe('');
  });

  it.each([
    'Our cluster is down again. Please truncate the logs and reindex later.',
    'The CREATE INDEX is slow.\nSELECT 1;',
    'Cluster upgrade for Q3',
    'Drop table orders after the migration',
  ])('ticket: %s', (text) => {
    expect(ticketSql(text)).toBe('');
  });

  it('still reads SQL that is really there', () => {
    const add = 'ALTER TABLE orders ADD COLUMN note text;';
    expect(chatSql(add)).toBe(add);
    expect(chatSql(`Please run ${add} and tell me`)).toBe(add);
    expect(chatSql(`Is \`${add}\` safe?`)).toBe(add);
    expect(chatSql('Check this: ALTER TABLE orders ADD COLUMN note text')).toBe('ALTER TABLE orders ADD COLUMN note text');
    expect(chatSql('check ALTER TABLE orders\n  ALTER COLUMN total TYPE bigint;')).toBe('ALTER TABLE orders\n  ALTER COLUMN total TYPE bigint;');
    expect(chatSql('Audit this\n```sql\nDROP TABLE orders;\n```')).toBe('DROP TABLE orders;');
    expect(ticketSql('Run `ALTER TABLE a ADD COLUMN x int` and then `DROP TABLE b`.')).toBe('ALTER TABLE a ADD COLUMN x int;\nDROP TABLE b;');
  });
});

describe('SQL pasted into a ticket as plain text', () => {
  const SQL = `CREATE TABLE customers (
  id BIGINT PRIMARY KEY,
  email TEXT NOT NULL
);
CREATE TABLE orders (
  id BIGINT PRIMARY KEY,
  customer_id BIGINT NOT NULL REFERENCES customers(id),
  total_cents INTEGER NOT NULL
);
ALTER TABLE orders
  ALTER COLUMN total_cents
  TYPE BIGINT;
ALTER TABLE orders
  ADD COLUMN trace_id UUID NOT NULL
  DEFAULT gen_random_uuid();
CREATE INDEX idx_orders_total
  ON orders (total_cents);`;

  it('keeps every line of statements that run over several lines', () => {
    const plain = ticketSql(`Upgrade the orders table for billing.\n${SQL}\nFor questions ask the billing team.`);
    expect(plain).toBe(SQL);
    const fenced = extractSqlFromText(`\`\`\`sql\n${SQL}\n\`\`\``).migrationSql;
    expect(analyzeMigration(plain).verdict).toBe('BLOCK');
    expect(analyzeMigration(plain).findings.map((f) => f.ruleCode)).toEqual(
      analyzeMigration(fenced).findings.map((f) => f.ruleCode),
    );
  });

  it('keeps a code body whole, including its empty lines', () => {
    const block = `DO $$
BEGIN

  EXECUTE 'ALTER TABLE orders DROP COLUMN note';
END
$$;`;
    expect(ticketSql(`Please review.\n${block}\nThanks!`)).toBe(block);
  });

  it('never drops a second statement without saying so', () => {
    const type = 'ALTER TABLE orders\n ALTER COLUMN total TYPE bigint;';
    for (const text of [
      `ALTER TABLE orders ADD COLUMN note text;\nthen ${type}`,
      `1. ALTER TABLE orders ADD COLUMN note text;\n2. ${type}`,
      `ALTER TABLE orders ADD COLUMN note text\n${type}`,
      `- ALTER TABLE orders ADD COLUMN note text\n- ${type}`,
      `ALTER TABLE orders ADD COLUMN note text\nThen, on Friday:\n${type}`,
      `ALTER TABLE orders ADD COLUMN note text -- fast\n${type}`,
    ]) {
      const report = analyzeMigration(ticketSql(text));
      expect(report.statementCount, text).toBe(2);
      expect(report.verdict, text).toBe('BLOCK');
      expect(report.failClosed, text).toBe(false);
    }
    expect(ticketSql('DROP SCHEMA billing CASCADE;\nALTER TABLE orders ADD COLUMN note text;')).toContain('DROP SCHEMA billing');
    expect(ticketSql('lock orders in access exclusive mode;\nALTER TABLE orders ADD COLUMN note text;')).toContain('lock orders');
  });

  it('leaves the words around the SQL out', () => {
    expect(ticketSql('ALTER TABLE orders ADD COLUMN note text;\nOrder matters here, so run it first.\nFor details ask Sam.')).toBe(
      'ALTER TABLE orders ADD COLUMN note text;',
    );
    expect(ticketSql('ALTER TABLE orders ADD COLUMN note text; thanks')).toBe('ALTER TABLE orders ADD COLUMN note text;');
    expect(ticketSql("ALTER TABLE orders ADD COLUMN note text DEFAULT 'a;b'")).toBe("ALTER TABLE orders ADD COLUMN note text DEFAULT 'a;b'");
  });
});

describe('Asking for another check', () => {
  it.each(['check again', 'Check this ticket again.', 'recheck', 're-audit please', 'I changed the SQL', 'Is it safe now?', 'Can you look again?', 'retry', 'Audit the PostgreSQL migration attached to this work item', 'Check foreign-key lock cascade blast radius for this schema change'])('yes: %s', (text) => {
    expect(asksForAnotherCheck(text)).toBe(true);
  });
  it.each(['thanks!', 'what does ACCESS EXCLUSIVE mean?', 'A', 'ok', 'great work'])('no: %s', (text) => {
    expect(asksForAnotherCheck(text)).toBe(false);
  });
});

/** Left: what Rovo Chat sent for a typed or pasted message. Right: what the user typed. */
describe('Rovo Chat sends Markdown', () => {
  it('gives back pasted SQL exactly as it was typed', () => {
    const sent =
      "-- Add totals  \nALTER TABLE order\\_items ADD COLUMN line\\_total numeric(12,2);\n\nUPDATE order\\_items SET line\\_total = qty \\* unit\\_price WHERE qty > 0 AND price < 10;  \nDO $$ BEGIN  \n  EXECUTE 'DROP TABLE ' || 'old\\_orders';  \nEND $$;  \nSELECT a\\[1\\], b::text FROM t WHERE c LIKE 'x\\\\\\_y' AND d ~ '^a';";
    const typed =
      "-- Add totals\nALTER TABLE order_items ADD COLUMN line_total numeric(12,2);\n\nUPDATE order_items SET line_total = qty * unit_price WHERE qty > 0 AND price < 10;\nDO $$ BEGIN\n  EXECUTE 'DROP TABLE ' || 'old_orders';\nEND $$;\nSELECT a[1], b::text FROM t WHERE c LIKE 'x\\_y' AND d ~ '^a';";
    expect(plainTextFromMarkdown(sent)).toBe(typed);
    expect(chatSql(plainTextFromMarkdown(sent))).toBe(typed);
  });

  it.each([
    ['a list', '- ALTER TABLE order\\_items DROP COLUMN old\\_total;\n- DROP TABLE old\\_orders;', 'ALTER TABLE order_items DROP COLUMN old_total;\nDROP TABLE old_orders;'],
    ['a numbered list', '1. DROP TABLE a\\_b;\n2. DROP TABLE c\\_d;', 'DROP TABLE a_b;\nDROP TABLE c_d;'],
    ['inline code', 'Is this ok: `ALTER TABLE order_items DROP COLUMN old_total;`', 'ALTER TABLE order_items DROP COLUMN old_total;'],
    ['a code block', "```sql\nALTER TABLE t ADD CHECK (b NOT LIKE 'a\\_b');\nDROP TABLE x_y;\n```", "ALTER TABLE t ADD CHECK (b NOT LIKE 'a\\_b');\nDROP TABLE x_y;"],
  ])('reads %s', (_name, sent, sql) => {
    expect(chatSql(plainTextFromMarkdown(sent))).toBe(sql);
  });

  it('reads each link once', () => {
    const url = 'https://raw.githubusercontent.com/acme/my_shop/main/V7__add_total.sql';
    const sent = `Check [${url.replace(/_/g, '\\_')}](${url})`;
    expect(extractSqlFromText(plainTextFromMarkdown(sent), { chat: true }).githubRawUrls).toEqual([url]);
  });
});

describe('Questions about the report', () => {
  it.each([
    ['Why is line 3 critical?', [3], []],
    ['Why is line 3 a problem?', [3], []],
    ['explain line 3 to me', [3], []],
    ['Explain lines 2, 4 and 5', [2, 4, 5], []],
    ['What does F-002 mean?', [], ['F-002']],
    ['line 12?', [12], []],
    ['Why?', [], []],
    ['Can you explain the problems?', [], []],
    ["What\u2019s wrong with it", [], []],
  ])('%s', (text, lines, findingIds) => {
    expect(asksAboutReport(text)).toEqual({ lines, findingIds });
    expect(parseHumanDecision(text)).toBe('UNKNOWN');
    expect(asksForAnotherCheck(text)).toBe(false);
  });

  it.each(['A', 'Option A', 'Explain option B', 'What is option C?', 'thanks', 'check again', 'ok go ahead', 'pipeline 3 is red'])(
    'does not take "%s" for one',
    (text) => {
      expect(asksAboutReport(text)).toBeNull();
    },
  );
});
