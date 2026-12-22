import { describe, expect, it } from 'vitest';
import {
  analyzeMigration,
  buildSchemaCatalog,
  renderAuditMarkdown,
  renderChatReport,
  renderDecisionGateMarkdown,
  renderOptionBMarkdown,
  renderOptionCMarkdown,
  renderPhasePlanMarkdown,
  SAMPLE_DYNAMIC_DDL,
  SAMPLE_PRODUCTION_OUTAGE,
  SAMPLE_SAFE_MIGRATION,
  splitTopLevelCommas,
  tokenizeStatements,
} from '../src/index.js';

describe('PostgreSQL Tokenizer', () => {
  it('splits multiple statements and preserves line numbers', () => {
    const sql = `-- header comment\nSET lock_timeout = '2s';\n\nALTER TABLE orders\n  ADD COLUMN note TEXT;`;
    const stmts = tokenizeStatements(sql);
    expect(stmts).toHaveLength(2);
    expect(stmts[0].lineStart).toBe(2);
    expect(stmts[1].lineStart).toBe(4);
    expect(stmts[1].lineEnd).toBe(5);
  });

  it('handles nested PostgreSQL block comments', () => {
    const sql = `/* outer /* inner ; */ still comment */ CREATE INDEX idx_a ON orders(id);`;
    const stmts = tokenizeStatements(sql);
    expect(stmts).toHaveLength(1);
    expect(stmts[0].tokens[0].upper).toBe('CREATE');
  });

  it('keeps semicolons inside dollar-quoted blocks as a single statement', () => {
    const sql = `DO $body$ BEGIN EXECUTE 'ALTER TABLE orders ADD COLUMN x int;'; END $body$;`;
    const stmts = tokenizeStatements(sql);
    expect(stmts).toHaveLength(1);
    expect(stmts[0].tokens[0].upper).toBe('DO');
    expect(stmts[0].tokens[1].type).toBe('dollar_string');
  });

  it('keeps semicolons inside single-quoted and escape strings', () => {
    const sql = `ALTER TABLE orders ADD COLUMN note TEXT DEFAULT 'a;b''c'; SELECT E'x\\';y';`;
    const stmts = tokenizeStatements(sql);
    expect(stmts).toHaveLength(2);
  });

  it('parses double-quoted identifiers with embedded quotes', () => {
    const sql = `ALTER TABLE "Order""Items" DROP COLUMN "LegacyCol";`;
    const stmts = tokenizeStatements(sql);
    expect(stmts).toHaveLength(1);
    expect(stmts[0].tokens[2].value).toBe('Order"Items');
    expect(stmts[0].tokens[5].value).toBe('LegacyCol');
  });

  it('splits top-level commas without splitting inside function parentheses', () => {
    const stmts = tokenizeStatements(
      `ALTER TABLE t ADD COLUMN a NUMERIC(10, 2), ADD COLUMN b VARCHAR(50);`,
    );
    const clauses = splitTopLevelCommas(stmts[0].tokens.slice(3));
    expect(clauses).toHaveLength(2);
  });
});

describe('Schema Catalog Extraction', () => {
  it('extracts tables, columns, custom primary keys, and inline/table FKs', () => {
    const schema = `
      CREATE TABLE accounts (
        account_uuid UUID PRIMARY KEY,
        name VARCHAR(50) NOT NULL
      );
      CREATE TABLE ledgers (
        ledger_id BIGINT,
        account_uuid UUID REFERENCES accounts(account_uuid),
        email TEXT,
        CONSTRAINT pk_ledgers PRIMARY KEY (ledger_id),
        CONSTRAINT chk_email_nn CHECK (email IS NOT NULL)
      );
    `;
    const cat = buildSchemaCatalog(schema, '');
    expect(cat.tables.accounts.primaryKey).toBe('account_uuid');
    expect(cat.tables.accounts.columns.name.dataType).toBe('varchar(50)');
    expect(cat.tables.ledgers.primaryKey).toBe('ledger_id');
    expect(cat.tables.ledgers.checkNotNullColumns).toContain('email');
    expect(cat.foreignKeys).toHaveLength(1);
    expect(cat.foreignKeys[0]).toMatchObject({
      fromTable: 'ledgers',
      fromColumn: 'account_uuid',
      toTable: 'accounts',
      toColumn: 'account_uuid',
    });
  });

  it('extracts foreign keys declared via ALTER TABLE in migration', () => {
    const cat = buildSchemaCatalog(
      '',
      `ALTER TABLE invoices ADD CONSTRAINT fk_inv_ord FOREIGN KEY (order_id) REFERENCES orders(id);`,
    );
    expect(cat.foreignKeys).toHaveLength(1);
    expect(cat.foreignKeys[0].source).toBe('migration');
    expect(cat.foreignKeys[0].fromTable).toBe('invoices');
    expect(cat.foreignKeys[0].toTable).toBe('orders');
  });

  it('ignores NOT VALID check constraints when cataloging validated NOT NULL checks', () => {
    const cat = buildSchemaCatalog(
      '',
      `ALTER TABLE orders ADD CONSTRAINT chk_em CHECK (email IS NOT NULL) NOT VALID;`,
    );
    expect(cat.tables.orders.checkNotNullColumns).toHaveLength(0);
  });
});

describe('PostgreSQL 14-17 MVCC DDL Lock Rules', () => {
  it('flags ALTER COLUMN TYPE integer -> bigint as CRITICAL full-table rewrite', () => {
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE orders ALTER COLUMN total_cents TYPE BIGINT;`,
      { schemaSql: SAMPLE_PRODUCTION_OUTAGE.schemaSql },
    );
    expect(report.verdict).toBe('BLOCK');
    const f = report.findings.find((x) => x.ruleCode === 'PG_LOCK_ALTER_COLUMN_TYPE_REWRITE');
    expect(f).toBeDefined();
    expect(f?.lockLevel).toBe('ACCESS EXCLUSIVE');
    expect(f?.tableRewrite).toBe(true);
    expect(f?.rollingDeployBreak).toBe(true);
    expect(f?.oldDataType).toBe('integer');
  });

  it('recognizes varchar(50) -> varchar(200) widening as non-rewriting', () => {
    const schema = `CREATE TABLE users (id BIGINT PRIMARY KEY, bio VARCHAR(50));`;
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE users ALTER COLUMN bio TYPE VARCHAR(200);`,
      { schemaSql: schema },
    );
    expect(report.verdict).toBe('SAFE');
    const f = report.findings.find((x) => x.ruleCode === 'PG_LOCK_TYPE_WIDENING_BRIEF');
    expect(f).toBeDefined();
    expect(f?.tableRewrite).toBe(false);
    expect(f?.severity).toBe('LOW');
  });

  it('recognizes varchar(50) -> text widening as non-rewriting', () => {
    const schema = `CREATE TABLE users (id BIGINT PRIMARY KEY, bio VARCHAR(50));`;
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE users ALTER COLUMN bio TYPE TEXT;`,
      { schemaSql: schema },
    );
    const f = report.findings.find((x) => x.ruleCode === 'PG_LOCK_TYPE_WIDENING_BRIEF');
    expect(f?.tableRewrite).toBe(false);
  });

  it('flags narrowing varchar(200) -> varchar(50) as CRITICAL rewrite', () => {
    const schema = `CREATE TABLE users (id BIGINT PRIMARY KEY, bio VARCHAR(200));`;
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE users ALTER COLUMN bio TYPE VARCHAR(50);`,
      { schemaSql: schema },
    );
    expect(report.verdict).toBe('BLOCK');
    expect(report.findings[0].ruleCode).toBe('PG_LOCK_ALTER_COLUMN_TYPE_REWRITE');
  });

  it('recognizes numeric(10,2) -> numeric(14,2) same-scale widening as non-rewriting', () => {
    const schema = `CREATE TABLE items (id BIGINT PRIMARY KEY, price NUMERIC(10, 2));`;
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE items ALTER COLUMN price TYPE NUMERIC(14, 2);`,
      { schemaSql: schema },
    );
    const f = report.findings.find((x) => x.ruleCode === 'PG_LOCK_TYPE_WIDENING_BRIEF');
    expect(f?.tableRewrite).toBe(false);
  });

  it('flags numeric(10,2) -> numeric(14,4) scale change as CRITICAL rewrite', () => {
    const schema = `CREATE TABLE items (id BIGINT PRIMARY KEY, price NUMERIC(10, 2));`;
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE items ALTER COLUMN price TYPE NUMERIC(14, 4);`,
      { schemaSql: schema },
    );
    expect(report.verdict).toBe('BLOCK');
    expect(report.findings.some((f) => f.ruleCode === 'PG_LOCK_ALTER_COLUMN_TYPE_REWRITE')).toBe(
      true,
    );
  });

  it('flags ALTER COLUMN TYPE with USING clause as CRITICAL rewrite even on varchar', () => {
    const schema = `CREATE TABLE users (id BIGINT PRIMARY KEY, bio VARCHAR(50));`;
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE users ALTER COLUMN bio TYPE TEXT USING lower(bio);`,
      { schemaSql: schema },
    );
    expect(report.findings.some((f) => f.ruleCode === 'PG_LOCK_ALTER_COLUMN_TYPE_REWRITE')).toBe(
      true,
    );
  });

  it('flags ADD COLUMN with volatile gen_random_uuid() DEFAULT as CRITICAL rewrite', () => {
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE orders ADD COLUMN trace_id UUID NOT NULL DEFAULT gen_random_uuid();`,
    );
    expect(report.verdict).toBe('BLOCK');
    const f = report.findings.find((x) => x.ruleCode === 'PG_LOCK_VOLATILE_DEFAULT_REWRITE');
    expect(f?.tableRewrite).toBe(true);
    expect(f?.defaultExpression).toBe('gen_random_uuid()');
  });

  it('flags ADD COLUMN with clock_timestamp() or random() or nextval() volatile default', () => {
    for (const expr of ['clock_timestamp()', 'random()', "nextval('ord_seq')"]) {
      const report = analyzeMigration(
        `SET lock_timeout = '2s'; ALTER TABLE orders ADD COLUMN v TEXT DEFAULT ${expr};`,
      );
      expect(report.findings.some((f) => f.ruleCode === 'PG_LOCK_VOLATILE_DEFAULT_REWRITE')).toBe(
        true,
      );
    }
  });

  it('treats ADD COLUMN with non-volatile constant DEFAULT as PG 11+ fast default', () => {
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE orders ADD COLUMN currency VARCHAR(3) NOT NULL DEFAULT 'USD';`,
    );
    expect(report.verdict).toBe('SAFE');
    expect(report.metrics.tableRewrites).toBe(0);
    expect(report.findings).toHaveLength(0);
  });

  it('flags ADD COLUMN NOT NULL without DEFAULT as CRITICAL', () => {
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE orders ADD COLUMN region TEXT NOT NULL;`,
    );
    expect(report.verdict).toBe('BLOCK');
    expect(report.findings.some((f) => f.ruleCode === 'PG_LOCK_ADD_NOT_NULL_NO_DEFAULT')).toBe(
      true,
    );
  });

  it('flags ADD COLUMN GENERATED ALWAYS AS ... STORED as CRITICAL rewrite', () => {
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE orders ADD COLUMN net_cents BIGINT GENERATED ALWAYS AS (total_cents - 10) STORED;`,
    );
    expect(report.verdict).toBe('BLOCK');
    expect(report.findings.some((f) => f.ruleCode === 'PG_LOCK_GENERATED_STORED_REWRITE')).toBe(
      true,
    );
  });

  it('flags inline UNIQUE on ADD COLUMN as CRITICAL implicit blocking index', () => {
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE orders ADD COLUMN code TEXT UNIQUE;`,
    );
    expect(report.verdict).toBe('BLOCK');
    expect(report.findings.some((f) => f.ruleCode === 'PG_LOCK_UNIQUE_IMPLICIT_INDEX')).toBe(true);
  });

  it('flags inline REFERENCES on ADD COLUMN as locking both tables', () => {
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE shipments ADD COLUMN warehouse_id BIGINT REFERENCES warehouses(id);`,
    );
    const f = report.findings.find((x) => x.ruleCode === 'PG_LOCK_FK_WITHOUT_NOT_VALID');
    expect(f).toBeDefined();
    expect(f?.lockLevel).toBe('SHARE ROW EXCLUSIVE');
    expect(f?.secondaryTables).toContain('warehouses');
  });

  it('flags SET NOT NULL without validated CHECK as CRITICAL full-table scan', () => {
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE orders ALTER COLUMN billing_email SET NOT NULL;`,
      { schemaSql: SAMPLE_PRODUCTION_OUTAGE.schemaSql },
    );
    expect(report.verdict).toBe('BLOCK');
    const f = report.findings.find((x) => x.ruleCode === 'PG_LOCK_SET_NOT_NULL_SCAN');
    expect(f?.fullTableScan).toBe(true);
    expect(f?.rollingDeployBreak).toBe(true);
  });

  it('allows fast SET NOT NULL when schema already has validated CHECK (col IS NOT NULL)', () => {
    const schema = `CREATE TABLE orders (id BIGINT PRIMARY KEY, billing_email TEXT, CHECK (billing_email IS NOT NULL));`;
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE orders ALTER COLUMN billing_email SET NOT NULL;`,
      { schemaSql: schema },
    );
    expect(report.verdict).toBe('SAFE');
    const f = report.findings.find((x) => x.ruleCode === 'PG_LOCK_SET_NOT_NULL_FAST');
    expect(f?.fullTableScan).toBe(false);
  });

  it('flags DROP DEFAULT on NOT NULL column as rolling-deploy risk', () => {
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE orders ALTER COLUMN status DROP DEFAULT;`,
      { schemaSql: SAMPLE_PRODUCTION_OUTAGE.schemaSql },
    );
    expect(report.findings.some((f) => f.ruleCode === 'PG_ROLLING_DEPLOY_DROP_DEFAULT')).toBe(true);
  });

  it('flags DROP COLUMN and DROP COLUMN CASCADE as rolling-deploy breaks', () => {
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE orders DROP COLUMN legacy_tax_code CASCADE;`,
    );
    expect(report.verdict).toBe('BLOCK');
    const f = report.findings.find((x) => x.ruleCode === 'PG_ROLLING_DEPLOY_DROP_COLUMN');
    expect(f?.rollingDeployBreak).toBe(true);
    expect(f?.explanation).toContain('CASCADE');
  });

  it('flags RENAME COLUMN and RENAME TABLE as rolling-deploy breaks', () => {
    const r1 = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE orders RENAME COLUMN status TO order_state;`,
    );
    expect(r1.findings.some((f) => f.ruleCode === 'PG_ROLLING_DEPLOY_RENAME')).toBe(true);

    const r2 = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE orders RENAME TO customer_orders;`,
    );
    expect(r2.findings.some((f) => f.ruleCode === 'PG_ROLLING_DEPLOY_RENAME')).toBe(true);
    expect(r2.failClosed).toBe(true);
  });

  it('flags ADD FOREIGN KEY without NOT VALID and passes with NOT VALID + VALIDATE', () => {
    const bad = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE invoices ADD CONSTRAINT fk_ord FOREIGN KEY (order_id) REFERENCES orders(id);`,
    );
    expect(bad.verdict).toBe('BLOCK');
    const fkFinding = bad.findings.find((f) => f.ruleCode === 'PG_LOCK_FK_WITHOUT_NOT_VALID');
    expect(fkFinding?.secondaryTables).toContain('orders');

    const good = analyzeMigration(
      `SET lock_timeout = '2s';
       ALTER TABLE invoices ADD CONSTRAINT fk_ord FOREIGN KEY (order_id) REFERENCES orders(id) NOT VALID;
       ALTER TABLE invoices VALIDATE CONSTRAINT fk_ord;`,
    );
    expect(good.verdict).toBe('SAFE');
    expect(good.findings).toHaveLength(0);
  });

  it('flags ADD CHECK without NOT VALID and passes with NOT VALID', () => {
    const bad = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE orders ADD CONSTRAINT chk_pos CHECK (total_cents >= 0);`,
    );
    expect(bad.verdict).toBe('BLOCK');
    expect(bad.findings[0].ruleCode).toBe('PG_LOCK_CHECK_WITHOUT_NOT_VALID');

    const good = analyzeMigration(
      `SET lock_timeout = '2s';
       ALTER TABLE orders ADD CONSTRAINT chk_pos CHECK (total_cents >= 0) NOT VALID;
       ALTER TABLE orders VALIDATE CONSTRAINT chk_pos;`,
    );
    expect(good.verdict).toBe('SAFE');
  });

  it('flags ADD UNIQUE without USING INDEX and passes with USING INDEX', () => {
    const bad = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE customers ADD CONSTRAINT uq_email UNIQUE (email);`,
    );
    expect(bad.findings.some((f) => f.ruleCode === 'PG_LOCK_UNIQUE_WITHOUT_USING_INDEX')).toBe(
      true,
    );

    const good = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE customers ADD CONSTRAINT uq_email UNIQUE USING INDEX uq_email_idx;`,
    );
    expect(good.verdict).toBe('SAFE');
  });

  it('flags non-concurrent CREATE INDEX and passes CREATE INDEX CONCURRENTLY outside tx', () => {
    const bad = analyzeMigration(`CREATE INDEX idx_orders_status ON orders (status);`);
    expect(bad.verdict).toBe('BLOCK');
    expect(bad.findings[0].lockLevel).toBe('SHARE');
    expect(bad.findings[0].blockedOperations.writes).toBe(true);
    expect(bad.findings[0].blockedOperations.reads).toBe(false);

    const good = analyzeMigration(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_orders_status ON orders (status);`,
    );
    expect(good.verdict).toBe('SAFE');
    expect(good.findings).toHaveLength(0);
  });

  it('catches CREATE INDEX CONCURRENTLY inside BEGIN...COMMIT transaction block', () => {
    const report = analyzeMigration(`
      BEGIN;
      CREATE INDEX CONCURRENTLY idx_orders_status ON orders (status);
      COMMIT;
    `);
    expect(report.verdict).toBe('BLOCK');
    expect(report.hasTransactionBlock).toBe(true);
    expect(report.findings.some((f) => f.ruleCode === 'PG_LOCK_CONCURRENT_IN_TX')).toBe(true);
  });

  it('handles DROP INDEX with and without CONCURRENTLY and inside transactions', () => {
    const bad = analyzeMigration(`SET lock_timeout = '2s'; DROP INDEX idx_old;`);
    expect(bad.findings[0].ruleCode).toBe('PG_LOCK_DROP_INDEX_NOT_CONCURRENT');

    const badTx = analyzeMigration(`BEGIN; DROP INDEX CONCURRENTLY idx_old; COMMIT;`);
    expect(badTx.findings[0].ruleCode).toBe('PG_LOCK_CONCURRENT_IN_TX');

    const good = analyzeMigration(`DROP INDEX CONCURRENTLY IF EXISTS idx_old;`);
    expect(good.verdict).toBe('SAFE');
  });

  it('handles DROP TABLE, TRUNCATE, VACUUM FULL, CLUSTER, REINDEX, and LOCK TABLE', () => {
    expect(
      analyzeMigration(`DROP TABLE legacy_audit;`).findings[0].ruleCode,
    ).toBe('PG_ROLLING_DEPLOY_DROP_TABLE');
    expect(
      analyzeMigration(`TRUNCATE TABLE events;`).findings[0].ruleCode,
    ).toBe('PG_LOCK_TRUNCATE');
    expect(
      analyzeMigration(`VACUUM FULL orders;`).findings[0].ruleCode,
    ).toBe('PG_LOCK_VACUUM_FULL');
    expect(
      analyzeMigration(`CLUSTER orders USING orders_pkey;`).findings[0].ruleCode,
    ).toBe('PG_LOCK_CLUSTER');
    expect(
      analyzeMigration(`REINDEX TABLE orders;`).findings[0].ruleCode,
    ).toBe('PG_LOCK_REINDEX_NOT_CONCURRENT');
    expect(
      analyzeMigration(`REINDEX TABLE CONCURRENTLY orders;`).verdict,
    ).toBe('SAFE');
    expect(
      analyzeMigration(`LOCK TABLE orders IN ACCESS EXCLUSIVE MODE;`).findings[0].ruleCode,
    ).toBe('PG_LOCK_EXPLICIT_LOCK_TABLE');
  });

  it('handles DETACH PARTITION with and without CONCURRENTLY and ATTACH PARTITION', () => {
    const badDetach = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE events DETACH PARTITION events_2025;`,
      { pgVersion: 15 },
    );
    expect(badDetach.findings[0].ruleCode).toBe('PG_LOCK_DETACH_PARTITION_NOT_CONCURRENT');

    const goodDetach = analyzeMigration(
      `ALTER TABLE events DETACH PARTITION events_2025 CONCURRENTLY;`,
      { pgVersion: 15 },
    );
    expect(goodDetach.verdict).toBe('SAFE');

    const attach = analyzeMigration(
      `ALTER TABLE events ATTACH PARTITION events_2026 FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');`,
    );
    expect(attach.findings[0].ruleCode).toBe('PG_LOCK_ATTACH_PARTITION');
  });

  it('analyzes multi-action ALTER TABLE statements completely', () => {
    const report = analyzeMigration(
      `SET lock_timeout = '2s';
       ALTER TABLE orders
         ADD COLUMN trace_id UUID DEFAULT gen_random_uuid(),
         ALTER COLUMN total_cents TYPE BIGINT,
         DROP COLUMN legacy_tax_code;`,
      { schemaSql: SAMPLE_PRODUCTION_OUTAGE.schemaSql },
    );
    const codes = report.findings.map((f) => f.ruleCode);
    expect(codes).toContain('PG_LOCK_VOLATILE_DEFAULT_REWRITE');
    expect(codes).toContain('PG_LOCK_ALTER_COLUMN_TYPE_REWRITE');
    expect(codes).toContain('PG_ROLLING_DEPLOY_DROP_COLUMN');
  });

  it('enforces SET lock_timeout guardrail and rejects zero lock_timeout', () => {
    const missing = analyzeMigration(`ALTER TABLE orders ADD COLUMN note TEXT;`);
    expect(missing.hasLockTimeout).toBe(false);
    expect(missing.findings.some((f) => f.ruleCode === 'PG_MISSING_LOCK_TIMEOUT')).toBe(true);

    const zero = analyzeMigration(
      `SET lock_timeout = '0'; ALTER TABLE orders ADD COLUMN note TEXT;`,
    );
    expect(zero.hasLockTimeout).toBe(false);
    expect(zero.findings.some((f) => f.ruleCode === 'PG_MISSING_LOCK_TIMEOUT')).toBe(true);

    const guarded = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE orders ADD COLUMN note TEXT;`,
    );
    expect(guarded.hasLockTimeout).toBe(true);
    expect(guarded.verdict).toBe('SAFE');
  });

  it('tags PG version notes for PG 14, 15, 16, and 17', () => {
    for (const v of [14, 15, 16, 17] as const) {
      const report = analyzeMigration(`CREATE INDEX idx_a ON orders(status);`, { pgVersion: v });
      expect(report.pgVersion).toBe(v);
      expect(report.findings[0].pgVersionNotes).toContain(`PostgreSQL ${v}`);
    }
  });
});

describe('Fail-Closed Dynamic DDL Safety', () => {
  it('fails closed on anonymous DO $$ blocks', () => {
    const report = analyzeMigration(SAMPLE_DYNAMIC_DDL.migrationSql, {
      schemaSql: SAMPLE_DYNAMIC_DDL.schemaSql,
    });
    expect(report.verdict).toBe('BLOCK');
    expect(report.failClosed).toBe(true);
    expect(report.requiresHumanGate).toBe(true);
    expect(report.metrics.dynamicDdlBlocks).toBe(1);
    expect(report.plan.manualReviewRequired).toBe(true);
  });

  it('fails closed on standalone EXECUTE statements', () => {
    const report = analyzeMigration(`EXECUTE 'ALTER TABLE orders DROP COLUMN status';`);
    expect(report.failClosed).toBe(true);
    expect(report.findings[0].ruleCode).toBe('PG_DYNAMIC_DDL_FAIL_CLOSED');
  });

  it('fails closed on CREATE FUNCTION containing dynamic EXECUTE', () => {
    const report = analyzeMigration(`
      CREATE OR REPLACE FUNCTION run_ddl(tbl text) RETURNS void AS $$
      BEGIN
        EXECUTE format('ALTER TABLE %I ADD COLUMN x int', tbl);
      END;
      $$ LANGUAGE plpgsql;
    `);
    expect(report.failClosed).toBe(true);
    expect(report.findings[0].ruleCode).toBe('PG_DYNAMIC_DDL_FAIL_CLOSED');
  });

  it('fails closed on unrecognized ALTER TABLE action', () => {
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE orders ENABLE TRIGGER ALL;`,
    );
    expect(report.failClosed).toBe(true);
    expect(report.findings[0].ruleCode).toBe('PG_UNKNOWN_ALTER_ACTION');
  });
});

describe('Foreign-Key Lock Cascade Graph', () => {
  it('propagates lock queues from orders to invoices, shipments, and 2-hop payments', () => {
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE orders ALTER COLUMN total_cents TYPE BIGINT;`,
      { schemaSql: SAMPLE_PRODUCTION_OUTAGE.schemaSql },
    );
    const { cascadeGraph } = report;
    expect(cascadeGraph.directlyLockedTables).toEqual(['orders']);
    expect(cascadeGraph.cascadedTables).toEqual(
      expect.arrayContaining(['invoices', 'shipments', 'payments']),
    );

    const ordersNode = cascadeGraph.nodes.find((n) => n.table === 'orders');
    const invoicesNode = cascadeGraph.nodes.find((n) => n.table === 'invoices');
    const paymentsNode = cascadeGraph.nodes.find((n) => n.table === 'payments');
    const customersNode = cascadeGraph.nodes.find((n) => n.table === 'customers');

    expect(ordersNode?.beforeTone).toBe('crimson');
    expect(ordersNode?.afterTone).toBe('green');
    expect(invoicesNode?.beforeTone).toBe('amber');
    expect(invoicesNode?.hopDistance).toBe(1);
    expect(paymentsNode?.beforeTone).toBe('amber');
    expect(paymentsNode?.hopDistance).toBe(2);
    expect(customersNode?.role).toBe('SAFE');
    expect(customersNode?.beforeTone).toBe('green');
  });

  it("says it can't tell when the SQL hides which tables it changes", () => {
    const report = analyzeMigration(SAMPLE_DYNAMIC_DDL.migrationSql, {
      schemaSql: SAMPLE_DYNAMIC_DDL.schemaSql,
    });
    expect(report.cascadeGraph.nodes).toHaveLength(5);
    for (const node of report.cascadeGraph.nodes) {
      expect(node).toMatchObject({ role: 'UNKNOWN', beforeTone: 'neutral', afterTone: 'neutral' });
    }

    const md = renderAuditMarkdown(report, 'PLAT-1');
    expect(md).toContain("- Lock blast radius: **can't tell**");
    expect(md).toContain("- Full-table rewrites: **can't tell** | Rolling-deploy breaks: **can't tell**");
    expect(md).toContain('| `orders` | UNKNOWN | `UNKNOWN` | `UNKNOWN` |');
    expect(md).not.toMatch(/\| SAFE \||No blocking lock/);
  });

  it('keeps the locks it can see when only part of the SQL is hidden', () => {
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE orders ALTER COLUMN total_cents TYPE BIGINT; ${SAMPLE_DYNAMIC_DDL.migrationSql}`,
      { schemaSql: SAMPLE_PRODUCTION_OUTAGE.schemaSql },
    );
    const role = (table: string) => report.cascadeGraph.nodes.find((n) => n.table === table)?.role;
    expect(role('orders')).toBe('DIRECT_LOCK');
    expect(role('invoices')).toBe('FK_CASCADE');
    expect(role('customers')).toBe('UNKNOWN');
    expect(renderAuditMarkdown(report)).toContain(
      '- Lock blast radius: at least **1 direct table(s)**, **3 FK-cascaded table(s)**',
    );
  });

  it('marks cascading FK edges explicitly', () => {
    const report = analyzeMigration(SAMPLE_PRODUCTION_OUTAGE.migrationSql, {
      schemaSql: SAMPLE_PRODUCTION_OUTAGE.schemaSql,
    });
    const cascading = report.cascadeGraph.edges.filter((e) => e.cascadesLock);
    expect(cascading.length).toBeGreaterThanOrEqual(3);
  });
});

describe('3-Phase Expand-Contract SQL Rewriter & Samples', () => {
  it('analyzes built-in production outage sample and synthesizes 3 runnable phases', () => {
    const report = analyzeMigration(SAMPLE_PRODUCTION_OUTAGE.migrationSql, {
      schemaSql: SAMPLE_PRODUCTION_OUTAGE.schemaSql,
      pgVersion: SAMPLE_PRODUCTION_OUTAGE.pgVersion,
      sourceName: 'V20261213__billing_orders_upgrade.sql',
    });

    expect(report.verdict).toBe('BLOCK');
    expect(report.safetyScore).toBeLessThan(30);
    expect(report.highestLock).toBe('ACCESS EXCLUSIVE');
    expect(report.requiresHumanGate).toBe(true);
    expect(report.plan.applicable).toBe(true);
    expect(report.plan.phases).toHaveLength(3);

    const [p1, p2, p3] = report.plan.phases;
    expect(p1.filename).toBe('01_expand.sql');
    expect(p1.sql).toContain("SET lock_timeout = '2s';");
    expect(p1.sql).toContain('total_cents_v2 BIGINT');
    expect(p1.sql).toContain('NOT VALID');
    expect(p1.sql).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS');

    expect(p2.filename).toBe('02_backfill_batched.sql');
    expect(p2.sql).toContain('LIMIT 5000');
    expect(p2.sql).toContain('FOR UPDATE SKIP LOCKED');

    expect(p3.filename).toBe('03_contract.sql');
    expect(p3.sql).toContain('VALIDATE CONSTRAINT');
    expect(p3.sql).toContain('DROP COLUMN IF EXISTS legacy_tax_code');

    expect(report.plan.guardedWrapperSql).toContain("SET lock_timeout = '2s';");
    expect(report.plan.waiverTemplate).toContain('DBA Maintenance-Window Waiver Record');
  });

  it('uses the actual schema primary key column in 02_backfill_batched.sql', () => {
    const schema = `CREATE TABLE invoices (invoice_uid UUID PRIMARY KEY, note TEXT);`;
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE invoices ALTER COLUMN note SET NOT NULL;`,
      { schemaSql: schema },
    );
    expect(report.plan.phases[1].sql).toContain('SELECT invoice_uid');
    expect(report.plan.phases[1].sql).toContain('ORDER BY invoice_uid');
  });

  it('verifies Phase 1 expand SQL re-analyzes with ZERO table rewrites and ZERO non-concurrent indexes', () => {
    const report = analyzeMigration(SAMPLE_PRODUCTION_OUTAGE.migrationSql, {
      schemaSql: SAMPLE_PRODUCTION_OUTAGE.schemaSql,
    });
    const phase1Reaudit = analyzeMigration(report.plan.phases[0].sql, {
      schemaSql: SAMPLE_PRODUCTION_OUTAGE.schemaSql,
    });
    expect(phase1Reaudit.metrics.tableRewrites).toBe(0);
    expect(
      phase1Reaudit.findings.some((f) => f.ruleCode === 'PG_LOCK_INDEX_NOT_CONCURRENT'),
    ).toBe(false);
    expect(
      phase1Reaudit.findings.some((f) => f.ruleCode === 'PG_LOCK_FK_WITHOUT_NOT_VALID'),
    ).toBe(false);
    expect(phase1Reaudit.verdict).toBe('SAFE');
  });

  it('scores built-in safe sample as SAFE (100/100) without pausing human gate', () => {
    const report = analyzeMigration(SAMPLE_SAFE_MIGRATION.migrationSql, {
      schemaSql: SAMPLE_SAFE_MIGRATION.schemaSql,
    });
    expect(report.verdict).toBe('SAFE');
    expect(report.safetyScore).toBe(100);
    expect(report.requiresHumanGate).toBe(false);
    expect(report.findings).toHaveLength(0);
  });
});

describe('Jira & Rovo Chat Safe Markdown Renderer', () => {
  it('emits pure CommonMark with zero raw HTML, zero HTML entities, zero KaTeX math escapes, and backticked .id refs', () => {
    const report = analyzeMigration(SAMPLE_PRODUCTION_OUTAGE.migrationSql, {
      schemaSql: SAMPLE_PRODUCTION_OUTAGE.schemaSql,
    });
    const outputs = [
      renderAuditMarkdown(report, 'SCRUM-12'),
      renderDecisionGateMarkdown(report, 'SCRUM-12'),
      renderPhasePlanMarkdown(report, [
        { key: 'SCRUM-13', summary: 'Phase 1' },
        { key: 'SCRUM-14', summary: 'Phase 2' },
        { key: 'SCRUM-15', summary: 'Phase 3' },
      ]),
      renderOptionBMarkdown(report),
      renderOptionCMarkdown(report, 'eng-user'),
      renderChatReport(report, 'SCRUM-12'),
    ];

    for (const md of outputs) {
      expect(md).not.toMatch(/<\/?(?:details|summary)\b/i);
      expect(md).not.toMatch(/&(?:lt|gt|amp);/);
      expect(md).not.toContain('\\(');
      expect(md).not.toContain('\\)');
      expect(md).not.toContain('\u2014'); // zero em dashes
    }

    expect(outputs[0]).toContain('#### DDL Lock and Rolling-Deploy Findings');
    expect(outputs[0]).toContain('#### Foreign-Key Lock Cascade Graph');
    expect(outputs[0]).toContain('`orders.id`');
    expect(outputs[0]).not.toMatch(/[^`]orders\.id/);
    // Findings separated by blank line so list items do not swallow the next finding heading
    expect(outputs[0]).toMatch(/- Fix: [^\n]+\n\n\*\*F-002/);
    expect(outputs[1]).toContain('Reply with **A**, **B**, or **C**');
    expect(outputs[2]).toContain('SCRUM-13');
    expect(outputs[2]).toContain('01_expand.sql');
    expect(outputs[2]).toContain('02_backfill_batched.sql');
    expect(outputs[2]).toContain('03_contract.sql');
  });

  it('keeps the chat report short enough for the side panel, with no tables', () => {
    const report = analyzeMigration(SAMPLE_PRODUCTION_OUTAGE.migrationSql, {
      schemaSql: SAMPLE_PRODUCTION_OUTAGE.schemaSql,
    });
    const md = renderDecisionGateMarkdown(report, 'SCRUM-12');

    expect(md).not.toMatch(/^\|/m);
    expect(md.length).toBeLessThan(2500);
    expect(md).toContain("### BLOCK: don't run this yet");
    expect(md).toContain(`**${report.metrics.criticalCount} critical problems**`);
    for (const f of report.findings.filter((x) => x.severity === 'CRITICAL')) {
      expect(md).toContain(`- **Line ${f.lineStart}, critical:**`);
    }
    for (const table of report.cascadeGraph.cascadedTables) {
      expect(md).toContain(`- \`${table}\`, linked to`);
    }
    expect(md).toContain('- **A:** Write a safer version');
  });

  it('caps a long chat report without hiding critical findings behind minor ones', () => {
    const drops = Array.from({ length: 10 }, (_, i) => `ALTER TABLE t${i} DROP COLUMN c;`);
    const report = analyzeMigration(['UPDATE a SET b = 1;', ...drops].join('\n'));
    const md = renderChatReport(report);

    expect(md.match(/, critical:\*\*/g)).toHaveLength(10);
    expect(md).toContain('2 more in the LockSmith panel.');
  });

  it('says a safe migration is safe and leaves out Option A when a person has to review the SQL', () => {
    const safe = renderChatReport(analyzeMigration(SAMPLE_SAFE_MIGRATION.migrationSql, {
      schemaSql: SAMPLE_SAFE_MIGRATION.schemaSql,
    }));
    expect(safe).toContain('### SAFE: no blocking locks found');
    expect(safe).toContain('Found: nothing serious.');

    const manual = renderDecisionGateMarkdown(
      analyzeMigration("DO $$ BEGIN EXECUTE 'ALTER TABLE t ADD COLUMN c text'; END $$;"),
    );
    expect(manual).toContain('A person needs to review this one.');
    expect(manual).not.toContain('**A:**');
  });
});
