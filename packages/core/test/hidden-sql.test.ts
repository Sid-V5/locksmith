import { describe, expect, it } from 'vitest';
import {
  analyzeMigration,
  extractSqlFromText,
  renderAuditMarkdown,
  SAMPLE_PRODUCTION_OUTAGE,
} from '../src/index.js';

const SCHEMA = `${SAMPLE_PRODUCTION_OUTAGE.schemaSql}
CREATE INDEX idx_orders_status ON orders(status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_order ON ONLY public.invoices(order_id);`;

const REWRITE = 'ALTER TABLE orders ALTER COLUMN total_cents TYPE BIGINT;';

const audit = (sql: string, schemaSql = SCHEMA) =>
  analyzeMigration(`SET lock_timeout = '2s';\n${sql}`, { schemaSql });

const roles = (sql: string) =>
  Object.fromEntries(audit(sql).cascadeGraph.nodes.map((n) => [n.table, n.role]));

describe('SQL that LockSmith cannot see', () => {
  it('reads the statement after a psql command instead of skipping it', () => {
    const report = audit(`\\set ON_ERROR_STOP on\n${REWRITE}`);
    expect(report.verdict).toBe('BLOCK');
    expect(report.cascadeGraph.directlyLockedTables).toEqual(['orders']);
    expect(report.findings[0].lineStart).toBe(3);

    // pg_dump puts \restrict at the top of a schema file
    const dumped = audit(REWRITE, '\\restrict k3y\nCREATE TABLE orders (id INT, total_cents INT);');
    expect(dumped.findings[0].explanation).toContain('from int to BIGINT');
  });

  it('skips the rows of COPY FROM stdin and reads what follows', () => {
    const report = audit(`COPY orders (id, status) FROM stdin;\n1\tnew; DROP TABLE orders;\n\\.\n${REWRITE}`);
    expect(report.findings.map((f) => f.ruleCode)).toEqual(['PG_LOCK_ALTER_COLUMN_TYPE_REWRITE']);
  });

  it('asks for a person when a statement runs code from somewhere else', () => {
    for (const sql of [
      'CALL do_migration();',
      'SELECT run_migration();',
      "SELECT * FROM create_hypertable('orders', 'created_at');",
      'SELECT app.count(1);',
      'WITH done AS (SELECT run_migration()) SELECT * FROM done;',
      '\\i 002_orders.sql',
      "SELECT format('DROP TABLE %I', tablename) FROM pg_tables \\gexec",
      '\\echo working \\\\ DROP TABLE orders;',
      'ALTR TABLE orders DROP COLUMN status;',
    ]) {
      const report = audit(sql);
      expect(report.verdict, sql).not.toBe('SAFE');
      expect(report.failClosed, sql).toBe(true);
      expect(report.plan.applicable, sql).toBe(false);
      expect(report.cascadeGraph.nodes.every((n) => n.role === 'UNKNOWN'), sql).toBe(true);
    }
  });

  it('still lets ordinary statements through', () => {
    for (const sql of [
      "SELECT setval('orders_id_seq', (SELECT coalesce(max(id), 1) FROM orders));",
      "SELECT pg_catalog.set_config('search_path', '', false);",
      "SELECT count(*) FILTER (WHERE status IN ('new')) FROM orders WHERE lower(status) = 'new';",
      'SELECT t.a FROM (VALUES (1, 2)) AS t(a, b);',
      'WITH recent (id) AS (SELECT id FROM orders) SELECT id::numeric(10, 2) FROM recent;',
      'CREATE FUNCTION tidy() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql; SELECT tidy();',
      'GRANT SELECT ON orders TO reporting;',
      "COMMENT ON TABLE orders IS 'Customer orders';",
      'ANALYZE orders;',
      'VACUUM orders;',
      "COPY orders FROM '/tmp/orders.csv';",
      "CREATE TYPE order_state AS ENUM ('new', 'paid');",
      'CREATE EXTENSION IF NOT EXISTS pgcrypto;',
      '\\echo done',
    ]) {
      const report = audit(sql);
      expect([sql, report.verdict, report.failClosed]).toEqual([sql, 'SAFE', false]);
    }
  });

  it('keeps psql includes when the SQL is plain text on a ticket', () => {
    const { migrationSql } = extractSqlFromText(`Please check:\n${REWRITE}\n\\i 002_orders.sql\nThanks!`);
    expect(migrationSql).toBe(`${REWRITE}\n\\i 002_orders.sql`);
  });
});

describe('Which table an index belongs to', () => {
  it('finds the table and rewrites every index that is dropped', () => {
    const report = audit('DROP INDEX idx_orders_status, public.idx_invoices_order;');
    expect(report.cascadeGraph.directlyLockedTables).toEqual(['invoices', 'orders']);
    const contract = report.plan.phases[2].sql;
    expect(contract).toContain('DROP INDEX CONCURRENTLY IF EXISTS idx_orders_status;');
    expect(contract).toContain('DROP INDEX CONCURRENTLY IF EXISTS idx_invoices_order;');
  });

  it("says it can't tell when the index isn't in the schema", () => {
    const report = audit('DROP INDEX idx_legacy;');
    for (const node of report.cascadeGraph.nodes) {
      expect(node).toMatchObject({ role: 'UNKNOWN', beforeTone: 'neutral', afterTone: 'green' });
    }
    const md = renderAuditMarkdown(report);
    expect(md).toContain("- Lock blast radius: **can't tell**");
    expect(md).toContain('- Full-table rewrites: **0** | Rolling-deploy breaks: **0**');
    expect(md).toContain('| `orders` | UNKNOWN | `UNKNOWN` | `NONE` |');
    expect(roles('VACUUM FULL;').orders).toBe('UNKNOWN');
    expect(roles('REINDEX INDEX idx_orders_status;')).toMatchObject({ orders: 'DIRECT_LOCK', customers: 'SAFE' });
  });
});

describe('Nothing gets lost in the new plan', () => {
  it('keeps every other statement from the file', () => {
    const [expand] = audit(`${REWRITE}
GRANT SELECT ON orders TO reporting;
COMMENT ON COLUMN orders.total_cents_v2 IS 'In cents';
SELECT setval('orders_id_seq', 100);
ANALYZE orders;
COPY customers FROM '/tmp/customers.csv';
CREATE FUNCTION tidy() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql;`).plan.phases;
    const at = (text: string) => expand.sql.indexOf(text);
    for (const text of ['GRANT SELECT', 'COMMENT ON COLUMN', 'SELECT setval', 'ANALYZE orders']) {
      expect(at(text), text).toBeGreaterThan(at('ADD COLUMN IF NOT EXISTS total_cents_v2'));
    }
    expect(at('COPY customers')).toBeGreaterThan(-1);
    expect(at('CREATE FUNCTION tidy')).toBeGreaterThan(-1);
  });

  it('runs all three phases in the same schema and role as the original', () => {
    const report = audit(`SET LOCAL search_path = billing;\nSET ROLE owner;\n${REWRITE}\nRESET ROLE;`);
    expect(report.plan.applicable).toBe(true);
    for (const phase of report.plan.phases) {
      const lines = phase.sql.split('\n').filter((l) => /search_path|ROLE/.test(l));
      expect(lines).toEqual(['SET search_path = billing;', 'SET ROLE owner;', 'RESET ROLE;']);
    }
  });

  it('asks for a person when the file changes schema halfway', () => {
    const report = audit(`SET search_path = eu;\n${REWRITE}\nSET search_path = us;\n${REWRITE}`);
    expect(report.failClosed).toBe(true);
    expect(report.plan.applicable).toBe(false);
    expect(report.findings.find((f) => f.requiresManualDbaReview)?.lineStart).toBe(4);
  });
});
