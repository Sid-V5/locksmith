import { describe, expect, it } from 'vitest';
import {
  analyzeMigration,
  renderAuditMarkdown,
  renderDecisionGateMarkdown,
  renderPhasePlanMarkdown,
} from '../src/index.js';

describe('PostgreSQL 14-17 Adversarial Regression Suite', () => {
  it('Fixture 01: preserves safe ADD COLUMN + ALTER COLUMN SET DEFAULT alongside DROP COLUMN', () => {
    const schema = `CREATE TABLE account (id BIGINT PRIMARY KEY, plan TEXT, obsolete TEXT);`;
    const sql = `
      ALTER TABLE account
        ADD COLUMN status text NOT NULL DEFAULT 'active',
        ALTER COLUMN plan SET DEFAULT 'pro',
        DROP COLUMN obsolete;
    `;
    const report = analyzeMigration(sql, { schemaSql: schema, pgVersion: 17 });
    expect(report.verdict).toBe('BLOCK');
    expect(report.plan.applicable).toBe(true);

    const p1 = report.plan.phases[0].sql;
    const p3 = report.plan.phases[2].sql;
    expect(p1).toContain("ADD COLUMN status text NOT NULL DEFAULT 'active'");
    expect(p1).toContain("ALTER COLUMN plan SET DEFAULT 'pro'");
    expect(p1).toContain('ALTER COLUMN obsolete DROP NOT NULL');
    expect(p3).toContain('DROP COLUMN IF EXISTS obsolete');
  });

  it('Fixture 02: flags custom volatile DEFAULT shifted_time() fail-closed while NOT flagging literal string random()', () => {
    const customVol = analyzeMigration(
      `ALTER TABLE events ADD COLUMN recorded_at timestamptz DEFAULT shifted_time();`,
      { pgVersion: 17 },
    );
    expect(customVol.verdict).toBe('BLOCK');
    expect(customVol.failClosed).toBe(true);
    expect(customVol.plan.applicable).toBe(false);
    expect(
      customVol.findings.some((f) => f.ruleCode === 'PG_LOCK_UNKNOWN_DEFAULT_VOLATILITY'),
    ).toBe(true);

    const literalStr = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE events ADD COLUMN label text DEFAULT 'random()';`,
      { pgVersion: 17 },
    );
    expect(literalStr.verdict).toBe('SAFE');
    expect(literalStr.metrics.tableRewrites).toBe(0);
    expect(literalStr.findings).toHaveLength(0);
  });

  it('Fixture 03: preserves USING expression, original DEFAULT, and NOT NULL during ALTER COLUMN TYPE', () => {
    const schema = `
      CREATE TABLE orders (
        id BIGINT PRIMARY KEY,
        total_cents INTEGER NOT NULL DEFAULT 0
      );
    `;
    const sql = `
      ALTER TABLE orders ALTER COLUMN total_cents
        TYPE numeric(12,2) USING total_cents::numeric / 100;
    `;
    const report = analyzeMigration(sql, { schemaSql: schema, pgVersion: 17 });
    expect(report.plan.applicable).toBe(true);
    const [p1, p2, p3] = report.plan.phases;
    expect(p1.sql).toContain('ADD COLUMN IF NOT EXISTS total_cents_v2 numeric(12, 2)');
    expect(p1.sql).toContain('ALTER COLUMN total_cents_v2 SET DEFAULT 0');
    expect(p2.sql).toContain('SET total_cents_v2 = (total_cents::numeric / 100)');
    expect(p3.sql).toContain('CHECK (total_cents_v2 IS NOT NULL) NOT VALID');
    expect(p3.sql).toContain('VALIDATE CONSTRAINT chk_orders_total_cents_v2_not_null');
    expect(p3.sql).toContain('RENAME COLUMN total_cents_v2 TO total_cents');
    expect(p3.runInTransaction).toBe(false);
  });

  it('Fixture 04: preserves quoted mixed-case schema, table, index, and INCLUDE columns', () => {
    const sql = `CREATE INDEX "Customer Email" ON "CRM"."Customer Data" ("Email") INCLUDE ("Name");`;
    const report = analyzeMigration(sql, { pgVersion: 17 });
    expect(report.plan.applicable).toBe(true);
    const p1 = report.plan.phases[0];
    expect(p1.runInTransaction).toBe(false);
    expect(p1.sql).toContain(
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "Customer Email" ON "CRM"."Customer Data" ("Email") INCLUDE ("Name");',
    );
  });

  it('Fixture 05: preserves partial GIN index with opclass and WHERE predicate', () => {
    const sql = `CREATE INDEX doc_payload ON documents USING gin (data jsonb_path_ops) WHERE deleted_at IS NULL;`;
    const report = analyzeMigration(sql, { pgVersion: 17 });
    expect(report.plan.applicable).toBe(true);
    expect(report.plan.phases[0].sql).toContain(
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS doc_payload ON documents USING gin (data jsonb_path_ops) WHERE deleted_at IS NULL;',
    );
  });

  it('Fixture 06: preserves composite foreign key columns, ON DELETE CASCADE, and DEFERRABLE options', () => {
    const schema = `
      CREATE TABLE parent (id BIGINT, code TEXT, PRIMARY KEY (id, code));
      CREATE TABLE child (id BIGINT PRIMARY KEY, parent_id BIGINT, parent_code TEXT);
    `;
    const sql = `
      ALTER TABLE child ADD CONSTRAINT child_parent_fk
        FOREIGN KEY (parent_id, parent_code) REFERENCES parent(id, code)
        ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED;
    `;
    const report = analyzeMigration(sql, { schemaSql: schema, pgVersion: 17 });
    expect(report.plan.applicable).toBe(true);
    expect(report.plan.phases[0].sql).toContain(
      'ADD CONSTRAINT child_parent_fk FOREIGN KEY (parent_id, parent_code) REFERENCES parent(id, code) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED NOT VALID;',
    );
    expect(report.plan.phases[2].sql).toContain('VALIDATE CONSTRAINT child_parent_fk;');
  });

  it('Fixture 07: tracks VALIDATE CONSTRAINT and DROP CONSTRAINT chronologically for SET NOT NULL', () => {
    const schemaWithValidated = `
      CREATE TABLE inventory (
        id BIGINT PRIMARY KEY,
        available INTEGER,
        CONSTRAINT available_nn CHECK (available IS NOT NULL) NOT VALID
      );
      ALTER TABLE inventory VALIDATE CONSTRAINT available_nn;
    `;
    const fastReport = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE inventory ALTER COLUMN available SET NOT NULL;`,
      { schemaSql: schemaWithValidated, pgVersion: 17 },
    );
    expect(fastReport.verdict).toBe('SAFE');
    expect(fastReport.findings.some((f) => f.ruleCode === 'PG_LOCK_SET_NOT_NULL_FAST')).toBe(true);

    // Same migration validating BEFORE SET NOT NULL -> fast
    const inlineValidated = analyzeMigration(
      `SET lock_timeout = '2s';
       ALTER TABLE inventory ADD CONSTRAINT available_nn CHECK (available IS NOT NULL) NOT VALID;
       ALTER TABLE inventory VALIDATE CONSTRAINT available_nn;
       ALTER TABLE inventory ALTER COLUMN available SET NOT NULL;`,
      { pgVersion: 17 },
    );
    expect(inlineValidated.verdict).toBe('SAFE');

    // Validating AFTER SET NOT NULL must NOT leak backward -> full scan!
    const reversedOrder = analyzeMigration(
      `SET lock_timeout = '2s';
       ALTER TABLE inventory ALTER COLUMN available SET NOT NULL;
       ALTER TABLE inventory ADD CONSTRAINT available_nn CHECK (available IS NOT NULL);`,
      { pgVersion: 17 },
    );
    expect(reversedOrder.verdict).toBe('BLOCK');
    expect(reversedOrder.findings.some((f) => f.ruleCode === 'PG_LOCK_SET_NOT_NULL_SCAN')).toBe(true);
  });

  it('Fixture 08: withholds executable DO $$ SQL from Phase 1 and disables Option A on fail-closed migrations', () => {
    const sql = `
      /* wrapper /* nested ; */ end */
      DO $$ BEGIN
        EXECUTE $ddl$ ALTER TABLE tasks ADD COLUMN state text DEFAULT $val$a;b$val$ $ddl$;
      END $$;
    `;
    const report = analyzeMigration(sql, { pgVersion: 17 });
    expect(report.verdict).toBe('BLOCK');
    expect(report.failClosed).toBe(true);
    expect(report.plan.applicable).toBe(false);
    expect(report.plan.phases[0].sql).not.toMatch(/^\s*DO\s+\$\$/m);
    expect(report.plan.phases[0].sql).toContain('MANUAL DBA REVIEW REQUIRED');

    const gateMd = renderDecisionGateMarkdown(report, 'SCRUM-99');
    expect(gateMd).toContain('disabled');
    expect(gateMd).toContain('Reply with **B** or **C**');
  });

  it('Fixture 09: withholds executable phases when non-rewritable ATTACH PARTITION is present and reports child ACCESS EXCLUSIVE', () => {
    const sql = `
      ALTER TABLE old_table DROP COLUMN obsolete CASCADE;
      ALTER TABLE events_p ATTACH PARTITION events_new FOR VALUES FROM (0) TO (100);
    `;
    const report = analyzeMigration(sql, { pgVersion: 17 });
    expect(report.verdict).toBe('BLOCK');
    const attach = report.findings.find((f) => f.ruleCode === 'PG_LOCK_ATTACH_PARTITION');
    expect(attach?.lockLevel).toBe('ACCESS EXCLUSIVE');
    expect(attach?.secondaryTables).toContain('events_new');
    // Plan is inapplicable -> MUST withhold executable Phase 1 SQL (comment-only!)
    expect(report.plan.applicable).toBe(false);
    expect(report.plan.phases[0].sql).toContain('MANUAL DBA REVIEW REQUIRED');
    expect(report.plan.phases[0].sql).not.toMatch(/^\s*ALTER\s+TABLE/m);
  });

  it('Fixture 10 & lexical diagnostics: empty SQL is SAFE, unterminated comment/string fails closed', () => {
    expect(analyzeMigration('   \n  ').verdict).toBe('SAFE');

    const unterminatedComment = analyzeMigration('/* oops never closed');
    expect(unterminatedComment.verdict).toBe('BLOCK');
    expect(unterminatedComment.failClosed).toBe(true);
    expect(unterminatedComment.findings[0].ruleCode).toBe('PG_SYNTAX_UNTERMINATED_TOKEN');

    const unterminatedStr = analyzeMigration("ALTER TABLE orders ADD COLUMN x TEXT DEFAULT 'oops;");
    expect(unterminatedStr.failClosed).toBe(true);
    expect(
      unterminatedStr.findings.some((f) => f.ruleCode === 'PG_SYNTAX_UNTERMINATED_TOKEN'),
    ).toBe(true);
  });

  it('handles JavaScript prototype property names like table "constructor" without crashing', () => {
    const schema = `CREATE TABLE constructor (id BIGINT PRIMARY KEY, toString TEXT);`;
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE constructor ADD COLUMN valueOf TEXT;`,
      { schemaSql: schema },
    );
    expect(report.verdict).toBe('SAFE');
  });

  it('tracks SET LOCAL lock_timeout expiration after COMMIT and RESET lock_timeout', () => {
    const expiredLocal = analyzeMigration(`
      BEGIN;
      SET LOCAL lock_timeout = '2s';
      ALTER TABLE orders ADD COLUMN note TEXT;
      COMMIT;
      ALTER TABLE orders ADD COLUMN note2 TEXT;
    `);
    expect(expiredLocal.findings.some((f) => f.ruleCode === 'PG_MISSING_LOCK_TIMEOUT')).toBe(true);

    const resetTimeout = analyzeMigration(`
      SET lock_timeout = '2s';
      RESET lock_timeout;
      ALTER TABLE orders ADD COLUMN note TEXT;
    `);
    expect(resetTimeout.findings.some((f) => f.ruleCode === 'PG_MISSING_LOCK_TIMEOUT')).toBe(true);
  });

  it('sanitizes dotted schema constraint names, creates BIGSERIAL sequences, uses (tableoid, ctid) without PK, and fails closed on STORED generated columns', () => {
    const qualified = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE sales.orders ALTER COLUMN stamp SET NOT NULL;`,
    );
    expect(qualified.plan.phases[2].sql).toContain('chk_sales_orders_stamp_not_null');
    expect(qualified.plan.phases[2].sql).not.toContain('chk_sales.orders');

    const bigserial = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE events ADD COLUMN serial_num bigserial;`,
    );
    expect(bigserial.plan.phases[0].sql).toContain('CREATE SEQUENCE IF NOT EXISTS events_serial_num_seq;');
    expect(bigserial.plan.phases[1].sql).toContain('SELECT tableoid AS _ls_oid, ctid AS _ls_ctid');
    expect(bigserial.plan.phases[2].sql).toContain('ALTER SEQUENCE events_serial_num_seq OWNED BY events.serial_num;');

    // STORED generated column requires a trigger to keep values synchronized on future UPDATEs -> fail closed
    const generated = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE users ADD COLUMN full_name TEXT GENERATED ALWAYS AS (first_name || ' ' || last_name) STORED;`,
    );
    expect(generated.failClosed).toBe(true);
    expect(generated.plan.applicable).toBe(false);
    expect(generated.plan.phases[0].sql).toContain('MANUAL DBA REVIEW REQUIRED');
  });

  it('does not harden nullable volatile-default columns into NOT NULL', () => {
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE events ADD COLUMN token UUID DEFAULT gen_random_uuid();`,
    );
    expect(report.plan.phases[0].sql).not.toContain('IS NOT NULL');
    expect(report.plan.phases[2].sql).not.toContain('SET NOT NULL');
  });

  it('fails closed on dropping, renaming, or retyping PRIMARY KEY columns', () => {
    const schema = `CREATE TABLE items (id BIGINT PRIMARY KEY, sku TEXT);`;
    const dropPk = analyzeMigration(`SET lock_timeout = '2s'; ALTER TABLE items DROP COLUMN id;`, {
      schemaSql: schema,
    });
    expect(dropPk.failClosed).toBe(true);
    expect(dropPk.plan.applicable).toBe(false);

    const retypePk = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE items ALTER COLUMN id TYPE TEXT;`,
      { schemaSql: schema },
    );
    expect(retypePk.failClosed).toBe(true);
    expect(retypePk.plan.applicable).toBe(false);
  });

  it('rewrites REINDEX CONCURRENTLY and DROP INDEX CONCURRENTLY inside BEGIN outside transaction block', () => {
    const reindex = analyzeMigration(`BEGIN; REINDEX INDEX CONCURRENTLY idx_orders_email; COMMIT;`);
    expect(reindex.plan.applicable).toBe(true);
    expect(reindex.plan.phases[2].runInTransaction).toBe(false);
    expect(reindex.plan.phases[2].sql).toContain('REINDEX INDEX CONCURRENTLY idx_orders_email;');
    expect(reindex.plan.phases[2].sql).not.toMatch(/^\s*BEGIN\b/m);

    const dropIdx = analyzeMigration(`BEGIN; DROP INDEX CONCURRENTLY idx_old; COMMIT;`);
    expect(dropIdx.plan.applicable).toBe(true);
    expect(dropIdx.plan.phases[2].runInTransaction).toBe(false);
    expect(dropIdx.plan.phases[2].sql).toContain('DROP INDEX CONCURRENTLY IF EXISTS idx_old;');
  });

  it('detects CREATE TABLE ... PARTITION OF as ACCESS EXCLUSIVE on parent and unbatched UPDATE as ROW EXCLUSIVE', () => {
    const part = analyzeMigration(
      `CREATE TABLE events_2027 PARTITION OF events FOR VALUES FROM ('2027-01-01') TO ('2028-01-01');`,
    );
    expect(part.verdict).toBe('BLOCK');
    expect(part.highestLock).toBe('ACCESS EXCLUSIVE');
    expect(part.findings[0].ruleCode).toBe('PG_LOCK_CREATE_PARTITION_OF');
    expect(part.findings[0].tableName).toBe('events');

    const dml = analyzeMigration(`UPDATE orders SET archived = true;`);
    expect(dml.highestLock).toBe('ROW EXCLUSIVE');
    expect(dml.findings[0].ruleCode).toBe('PG_DML_UNBATCHED_FULL_TABLE');
  });

  it('accurately reports REINDEX TABLE as SHARE on table heap and does not cascade FK locks from SHARE', () => {
    const schema = `
      CREATE TABLE orders (id BIGINT PRIMARY KEY, status TEXT);
      CREATE TABLE invoices (id BIGINT PRIMARY KEY, order_id BIGINT REFERENCES orders(id));
    `;
    const idxReport = analyzeMigration(`CREATE INDEX idx_ord_status ON orders(status);`, {
      schemaSql: schema,
    });
    // Per PG lock conflict matrix, SHARE on orders does NOT conflict with ROW SHARE FK key checks on invoices
    expect(idxReport.cascadeGraph.cascadedTables).toEqual([]);

    const reindexTable = analyzeMigration(`REINDEX TABLE orders;`, { schemaSql: schema });
    expect(reindexTable.findings[0].lockLevel).toBe('SHARE');
  });

  it('uses dynamically safe Markdown code fences when SQL contains triple backticks', () => {
    const report = analyzeMigration(
      "SET lock_timeout = '2s'; ALTER TABLE notes ADD COLUMN body TEXT DEFAULT '```injected```' NOT NULL;",
      { sourceName: 'evil`name.sql' },
    );
    const md = renderAuditMarkdown(report, 'SCRUM-1');
    expect(md).toContain('``evil`name.sql``');

    const phaseMd = renderPhasePlanMarkdown(report);
    expect(phaseMd).toContain('````sql');
  });

  it('avoids shadow column collisions, backfills NULLs under USING coalesce(), aliases PK _ls_pk, and wraps DROP+RENAME atomically', () => {
    const schema = `CREATE TABLE items (id BIGINT PRIMARY KEY, a INTEGER, a_v2 INTEGER);`;
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE items ALTER COLUMN a TYPE BIGINT USING coalesce(a, id + 42);`,
      { schemaSql: schema, pgVersion: 17 },
    );
    expect(report.plan.applicable).toBe(true);
    expect(report.plan.phases[0].sql).toContain('ADD COLUMN IF NOT EXISTS a_v3 BIGINT');
    expect(report.plan.phases[1].sql).toContain('SELECT id AS _ls_pk');
    expect(report.plan.phases[1].sql).toContain('WHERE a_v3 IS NULL\n');
    expect(report.plan.phases[2].sql).toContain('BEGIN;\nSET LOCAL lock_timeout');
    expect(report.plan.phases[2].sql).toContain('RENAME COLUMN a_v3 TO a;');
  });

  it('preserves NOT NULL and DEFAULT on RENAME COLUMN, preserves NULLS NOT DISTINCT, and skips DROP NOT NULL for DROP COLUMN IF EXISTS', () => {
    const schema = `CREATE TABLE accounts (id BIGINT PRIMARY KEY, state TEXT NOT NULL DEFAULT 'open');`;
    const rename = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE accounts RENAME COLUMN state TO status;`,
      { schemaSql: schema },
    );
    expect(rename.plan.phases[0].sql).toContain("ALTER COLUMN status SET DEFAULT 'open'");
    expect(rename.plan.phases[2].sql).toContain('VALIDATE CONSTRAINT chk_accounts_status_not_null');
    expect(rename.plan.phases[2].sql).toContain('ALTER COLUMN status SET NOT NULL');

    const nnd = analyzeMigration(
      `CREATE UNIQUE INDEX uq_email ON accounts (email) NULLS NOT DISTINCT;`,
    );
    expect(nnd.plan.phases[0].sql).toContain('NULLS NOT DISTINCT;');

    const dropIfExists = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE accounts DROP COLUMN IF EXISTS legacy_col;`,
    );
    expect(dropIfExists.plan.phases[0].sql).not.toMatch(/^\s*ALTER\s+TABLE/m);
  });

  it('fails closed on partitioned table CONCURRENTLY / NOT VALID FK, explicit ROLLBACK, and same-migration constraint add+drop order conflicts', () => {
    const partSchema = `
      CREATE TABLE parent (id BIGINT PRIMARY KEY);
      CREATE TABLE events (id BIGINT, created_at DATE, parent_id BIGINT) PARTITION BY RANGE (created_at);
    `;
    const partIdx = analyzeMigration(`CREATE INDEX idx_ev ON events (created_at);`, {
      schemaSql: partSchema,
    });
    expect(partIdx.failClosed).toBe(true);
    expect(partIdx.plan.applicable).toBe(false);

    const partFk = analyzeMigration(
      `ALTER TABLE events ADD CONSTRAINT fk_ev_parent FOREIGN KEY (parent_id) REFERENCES parent(id);`,
      { schemaSql: partSchema },
    );
    expect(partFk.failClosed).toBe(true);
    expect(partFk.plan.applicable).toBe(false);

    const rolledBack = analyzeMigration(`
      BEGIN;
      SET lock_timeout = '2s';
      CREATE INDEX idx_a ON parent (id);
      ROLLBACK;
      ALTER TABLE parent ADD COLUMN note TEXT;
    `);
    expect(rolledBack.failClosed).toBe(true);
    expect(rolledBack.findings.some((f) => f.ruleCode === 'PG_TX_EXPLICIT_ROLLBACK')).toBe(true);
    expect(rolledBack.findings.some((f) => f.ruleCode === 'PG_MISSING_LOCK_TIMEOUT')).toBe(true);

    const savepoint = analyzeMigration(`
      BEGIN;
      SAVEPOINT sp1;
      ROLLBACK TO SAVEPOINT sp1;
      CREATE INDEX CONCURRENTLY idx_a ON parent (id);
      COMMIT;
    `);
    expect(savepoint.findings.some((f) => f.ruleCode === 'PG_LOCK_CONCURRENT_IN_TX')).toBe(true);

    const addThenDrop = analyzeMigration(`
      SET lock_timeout = '2s';
      ALTER TABLE child ADD CONSTRAINT fk_tmp FOREIGN KEY (parent_id) REFERENCES parent(id);
      ALTER TABLE child DROP CONSTRAINT fk_tmp;
    `);
    expect(addThenDrop.failClosed).toBe(true);
    expect(addThenDrop.findings.some((f) => f.ruleCode === 'PG_ORDER_DEPENDENCY_CONFLICT')).toBe(true);
  });

  it('handles same-statement DROP CONSTRAINT + SET NOT NULL and CTE-wrapped UPDATE', () => {
    const schema = `CREATE TABLE inv (id BIGINT PRIMARY KEY, avail INT, CONSTRAINT avail_nn CHECK (avail IS NOT NULL));`;
    const combined = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE inv ALTER COLUMN avail SET NOT NULL, DROP CONSTRAINT avail_nn;`,
      { schemaSql: schema },
    );
    expect(combined.findings.some((f) => f.ruleCode === 'PG_LOCK_SET_NOT_NULL_SCAN')).toBe(true);

    const cteDml = analyzeMigration(
      `WITH todo AS (SELECT id FROM inv) UPDATE inv SET avail = 1 FROM todo WHERE inv.id = todo.id;`,
    );
    expect(cteDml.highestLock).toBe('ROW EXCLUSIVE');
  });

  it('handles RENAME CONSTRAINT as metadata-only passthrough without misparsing as RENAME COLUMN', () => {
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE rc RENAME CONSTRAINT rc_pk TO rc_pkey;`,
      { pgVersion: 17 },
    );
    expect(report.verdict).toBe('SAFE');
    expect(report.findings).toHaveLength(0);
    expect(report.plan.phases[0].sql).not.toContain('ADD COLUMN');
    expect(report.plan.phases[0].sql).toContain('RENAME CONSTRAINT rc_pk TO rc_pkey');
  });

  it('preserves NULLS NOT DISTINCT on ADD CONSTRAINT UNIQUE rewrites', () => {
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE users ADD CONSTRAINT uq_email UNIQUE NULLS NOT DISTINCT (email);`,
      { pgVersion: 17 },
    );
    expect(report.plan.applicable).toBe(true);
    expect(report.plan.phases[0].sql).toContain('NULLS NOT DISTINCT;');
    expect(report.plan.phases[2].sql).toContain('ADD CONSTRAINT uq_email UNIQUE USING INDEX');
  });

  it('fails closed on ADD COLUMN BIGSERIAL PRIMARY KEY, inline PRIMARY KEY, GENERATED AS IDENTITY, and savepoint-rolled-back DDL', () => {
    const serialPk = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE items ADD COLUMN id BIGSERIAL PRIMARY KEY;`,
      { pgVersion: 17 },
    );
    expect(serialPk.failClosed).toBe(true);
    expect(serialPk.plan.applicable).toBe(false);
    expect(serialPk.plan.phases[0].sql).toContain('MANUAL DBA REVIEW REQUIRED');

    const identity = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE items ADD COLUMN seq_id BIGINT GENERATED ALWAYS AS IDENTITY;`,
      { pgVersion: 17 },
    );
    expect(identity.failClosed).toBe(true);
    expect(identity.plan.applicable).toBe(false);

    const inlinePk = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE items ADD COLUMN pk_col UUID PRIMARY KEY;`,
      { pgVersion: 17 },
    );
    expect(inlinePk.failClosed).toBe(true);
    expect(inlinePk.plan.applicable).toBe(false);

    const spRollback = analyzeMigration(`
      BEGIN;
      ALTER TABLE items ADD COLUMN x INT;
      SAVEPOINT sp1;
      ALTER TABLE items ADD COLUMN y INT;
      ROLLBACK TO SAVEPOINT sp1;
      COMMIT;
    `);
    expect(spRollback.failClosed).toBe(true);
    expect(spRollback.plan.applicable).toBe(false);
    expect(spRollback.findings.some((f) => f.ruleCode === 'PG_TX_SAVEPOINT_ROLLBACK')).toBe(true);
  });

  it('sets hasLockTimeout=false when SET LOCAL expires before risky DDL, removes HTML &amp; from Markdown, and aligns SET NOT NULL fix text with Phase 3', () => {
    const expired = analyzeMigration(`
      BEGIN;
      SET LOCAL lock_timeout = '2s';
      ALTER TABLE orders ADD COLUMN a TEXT;
      COMMIT;
      ALTER TABLE orders ADD COLUMN b TEXT;
    `);
    expect(expired.hasLockTimeout).toBe(false);
    expect(expired.findings.some((f) => f.ruleCode === 'PG_MISSING_LOCK_TIMEOUT')).toBe(true);

    const setNn = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE orders ALTER COLUMN email SET NOT NULL;`,
    );
    expect(setNn.findings[0].recommendation).toContain('Phase 3: ADD CONSTRAINT');
    const md = renderAuditMarkdown(setNn, 'PLAT-1');
    expect(md).not.toContain('&amp;');
    expect(md).toContain('DDL Lock and Rolling-Deploy Findings');
  });

  describe('short locks with no time limit', () => {
    const SHOP = `CREATE TABLE orders (id BIGINT PRIMARY KEY);
      CREATE TABLE invoices (id BIGINT PRIMARY KEY, order_id BIGINT NOT NULL REFERENCES orders(id));
      CREATE TABLE refunds (id BIGINT PRIMARY KEY, order_id BIGINT NOT NULL);`;
    const tables = (sql: string) => {
      const { nodes } = analyzeMigration(sql, { schemaSql: SHOP }).cascadeGraph;
      return Object.fromEntries(nodes.map((n) => [n.table, n]));
    };

    it('shows the table that has to wait, and the tables linked to it', () => {
      const addColumn = 'ALTER TABLE orders ADD COLUMN gift_note TEXT;';
      const { orders, invoices, refunds } = tables(addColumn);
      expect(orders).toMatchObject({
        role: 'DIRECT_LOCK',
        beforeLock: 'ACCESS EXCLUSIVE',
        afterLock: 'ACCESS EXCLUSIVE',
        afterTone: 'green',
      });
      expect(orders.cascadeReason).toContain('reads and writes on this table wait too');
      expect(invoices.role).toBe('FK_CASCADE');
      expect(refunds.role).toBe('SAFE');

      // with a time limit it gives up instead of holding everyone up
      expect(tables(`SET lock_timeout = '2s';\n${addColumn}`).orders.role).toBe('SAFE');
    });

    it('shows both sides of a new foreign key, which only holds up writes', () => {
      const { orders, invoices, refunds } = tables(
        `ALTER TABLE refunds ADD CONSTRAINT refunds_order_fk
           FOREIGN KEY (order_id) REFERENCES orders (id) NOT VALID;`,
      );
      for (const side of [refunds, orders]) {
        expect(side).toMatchObject({ role: 'DIRECT_LOCK', beforeLock: 'SHARE ROW EXCLUSIVE' });
        expect(side.cascadeReason).toContain(', writes on this table wait too');
      }
      // adding an invoice takes ROW SHARE on orders, which this lock doesn't stop
      expect(invoices.role).toBe('SAFE');
    });
  });
});
