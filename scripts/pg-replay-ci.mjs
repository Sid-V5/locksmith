import { execFileSync } from 'node:child_process';
import {
  analyzeMigration,
  SAMPLE_DYNAMIC_DDL,
  SAMPLE_PRODUCTION_OUTAGE,
  tokenizeStatements,
} from '../packages/core/dist/index.js';

const PG_URL = process.env.DATABASE_URL;
const PG_VERSION = Number(process.env.PG_VERSION || '17');

if (!PG_URL) {
  console.error('DATABASE_URL is required to run PostgreSQL replay verification.');
  process.exit(1);
}

function psql(sql, dbUrl = PG_URL) {
  return execFileSync(
    'psql',
    [dbUrl, '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'],
    { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
  ).trim();
}

function execPhase(phaseSql, runInTransaction, dbUrl) {
  if (runInTransaction) {
    const stmts = tokenizeStatements(phaseSql).map((s) => `${s.rawSql};`);
    psql(`BEGIN;\n${stmts.join('\n')}\nCOMMIT;`, dbUrl);
  } else {
    // Run in a single psql session without -1 so top-level statements autocommit
    // (required for CONCURRENTLY & VALIDATE CONSTRAINT) while explicit BEGIN...COMMIT cutovers execute atomically.
    psql(phaseSql, dbUrl);
  }
}

let caseIdx = 0;
function runIsolatedCase(name, fn) {
  const dbName = `locksmith_ci_${++caseIdx}`;
  psql(`DROP DATABASE IF EXISTS ${dbName};`);
  psql(`CREATE DATABASE ${dbName};`);
  const parsed = new URL(PG_URL);
  parsed.pathname = `/${dbName}`;
  const caseUrl = parsed.toString();
  try {
    fn(caseUrl);
    console.log(`PASS [PG ${PG_VERSION}] ${name}`);
  } finally {
    psql(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE);`);
  }
}

// 1. Multi-action Prisma ALTER TABLE equivalence
runIsolatedCase('Multi-action ALTER TABLE preserves safe actions + drops column', (url) => {
  const schema = `CREATE TABLE account (id BIGINT PRIMARY KEY, plan TEXT, obsolete TEXT NOT NULL);`;
  psql(`${schema}\nINSERT INTO account VALUES (1, 'free', 'x');`, url);
  const report = analyzeMigration(
    `ALTER TABLE account
       ADD COLUMN status text NOT NULL DEFAULT 'active',
       ALTER COLUMN plan SET DEFAULT 'pro',
       DROP COLUMN obsolete;`,
    { schemaSql: schema, pgVersion: PG_VERSION },
  );
  if (!report.plan.applicable) throw new Error('Expected plan.applicable=true');
  for (const p of report.plan.phases) execPhase(p.sql, p.runInTransaction, url);
  psql(`INSERT INTO account (id) VALUES (2);`, url);
  const out = psql(`SELECT id || ':' || plan || ':' || status FROM account ORDER BY id;`, url);
  if (out !== '1:free:active\n2:pro:active') throw new Error(`Unexpected rows: ${out}`);
});

// 2. Numeric TYPE ... USING conversion (500 -> 5.00)
runIsolatedCase('ALTER COLUMN TYPE USING preserves 5.00 value and NOT NULL', (url) => {
  const schema = `CREATE TABLE orders (id BIGINT PRIMARY KEY, total_cents INTEGER NOT NULL DEFAULT 0);`;
  psql(`${schema}\nINSERT INTO orders (id, total_cents) VALUES (1, 500);`, url);
  const report = analyzeMigration(
    `ALTER TABLE orders ALTER COLUMN total_cents TYPE numeric(12,2) USING total_cents::numeric / 100;`,
    { schemaSql: schema, pgVersion: PG_VERSION },
  );
  for (const p of report.plan.phases) execPhase(p.sql, p.runInTransaction, url);
  const val = psql(`SELECT total_cents::text FROM orders WHERE id = 1;`, url);
  if (val !== '5.00') throw new Error(`Expected 5.00, got ${val}`);
});

// 3. Quoted mixed-case schema, table, index + INCLUDE
runIsolatedCase('Quoted identifiers and INCLUDE columns on CREATE INDEX CONCURRENTLY', (url) => {
  psql(
    `CREATE SCHEMA "CRM"; CREATE TABLE "CRM"."Customer Data" (id BIGINT PRIMARY KEY, "Email" TEXT, "Name" TEXT);`,
    url,
  );
  const report = analyzeMigration(
    `CREATE INDEX "Customer Email" ON "CRM"."Customer Data" ("Email") INCLUDE ("Name");`,
    { pgVersion: PG_VERSION },
  );
  for (const p of report.plan.phases) execPhase(p.sql, p.runInTransaction, url);
  const def = psql(
    `SELECT indexdef FROM pg_indexes WHERE schemaname = 'CRM' AND indexname = 'Customer Email';`,
    url,
  );
  if (!def.includes('INCLUDE ("Name")')) throw new Error(`Missing INCLUDE: ${def}`);
});

// 4. Composite FK with ON DELETE CASCADE + DEFERRABLE
runIsolatedCase('Composite FK preserves columns, ON DELETE CASCADE, and DEFERRABLE', (url) => {
  const schema = `
    CREATE TABLE parent (id BIGINT, code TEXT, PRIMARY KEY (id, code));
    CREATE TABLE child (id BIGINT PRIMARY KEY, parent_id BIGINT, parent_code TEXT);
  `;
  psql(`${schema}\nINSERT INTO parent VALUES (1, 'A'); INSERT INTO child VALUES (10, 1, 'A');`, url);
  const report = analyzeMigration(
    `ALTER TABLE child ADD CONSTRAINT child_parent_fk
       FOREIGN KEY (parent_id, parent_code) REFERENCES parent(id, code)
       ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED;`,
    { schemaSql: schema, pgVersion: PG_VERSION },
  );
  for (const p of report.plan.phases) execPhase(p.sql, p.runInTransaction, url);
  const def = psql(
    `SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'child_parent_fk';`,
    url,
  );
  if (!def.includes('ON DELETE CASCADE') || !def.includes('DEFERRABLE')) {
    throw new Error(`Unexpected FK definition: ${def}`);
  }
});

// 5. Fail-closed DO $$ withholds executable SQL
runIsolatedCase('Fail-closed DO $$ block withholds executable SQL', (url) => {
  psql(`CREATE TABLE tasks (id BIGINT PRIMARY KEY);`, url);
  const report = analyzeMigration(SAMPLE_DYNAMIC_DDL.migrationSql, { pgVersion: PG_VERSION });
  if (report.plan.applicable || !report.failClosed) {
    throw new Error('Expected failClosed=true and applicable=false');
  }
  execPhase(report.plan.phases[0].sql, report.plan.phases[0].runInTransaction, url);
  const cols = psql(
    `SELECT COUNT(*) FROM information_schema.columns WHERE table_name = 'tasks';`,
    url,
  );
  if (cols !== '1') throw new Error(`Expected 1 column, got ${cols}`);
});

// 6. Full SAMPLE_PRODUCTION_OUTAGE 3-phase execution
runIsolatedCase('SAMPLE_PRODUCTION_OUTAGE 3-phase Expand-Contract execution', (url) => {
  psql(
    `${SAMPLE_PRODUCTION_OUTAGE.schemaSql}
     INSERT INTO customers (id, email) VALUES (1, 'a@example.com');
     INSERT INTO orders (id, customer_id, total_cents, billing_email, status, legacy_tax_code)
       VALUES (10, 1, 2500, 'billing@example.com', 'open', 'TX1');
     INSERT INTO invoices (id, order_id, amount_cents) VALUES (100, 10, 2500);`,
    url,
  );
  const report = analyzeMigration(SAMPLE_PRODUCTION_OUTAGE.migrationSql, {
    schemaSql: SAMPLE_PRODUCTION_OUTAGE.schemaSql,
    pgVersion: PG_VERSION,
  });
  for (const p of report.plan.phases) execPhase(p.sql, p.runInTransaction, url);
  const check = psql(
    `SELECT total_cents::text || ':' || (trace_id IS NOT NULL)::text FROM orders WHERE id = 10;`,
    url,
  );
  if (check !== '2500:true') throw new Error(`Unexpected outage result: ${check}`);
});

// 7. RENAME CONSTRAINT metadata-only passthrough (no junk column)
runIsolatedCase('RENAME CONSTRAINT executes cleanly without misparsing as RENAME COLUMN', (url) => {
  psql(`CREATE TABLE rc (id BIGINT CONSTRAINT rc_pk PRIMARY KEY);`, url);
  const report = analyzeMigration(
    `SET lock_timeout = '2s'; ALTER TABLE rc RENAME CONSTRAINT rc_pk TO rc_pkey;`,
    { pgVersion: PG_VERSION },
  );
  if (report.verdict !== 'SAFE') throw new Error(`Expected SAFE, got ${report.verdict}`);
  for (const p of report.plan.phases) execPhase(p.sql, p.runInTransaction, url);
  const con = psql(`SELECT conname FROM pg_constraint WHERE conname = 'rc_pkey';`, url);
  if (con !== 'rc_pkey') throw new Error(`Expected rc_pkey constraint, got ${con}`);
});

// 8. ADD CONSTRAINT UNIQUE NULLS NOT DISTINCT (PG 15+)
if (PG_VERSION >= 15) {
  runIsolatedCase('ADD CONSTRAINT UNIQUE NULLS NOT DISTINCT preserves null uniqueness', (url) => {
    psql(`CREATE TABLE users (id BIGINT PRIMARY KEY, email TEXT);`, url);
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE users ADD CONSTRAINT uq_email UNIQUE NULLS NOT DISTINCT (email);`,
      { pgVersion: PG_VERSION },
    );
    if (!report.plan.applicable) throw new Error('Expected plan.applicable=true');
    for (const p of report.plan.phases) execPhase(p.sql, p.runInTransaction, url);
    psql(`INSERT INTO users VALUES (1, NULL);`, url);
    let threwDup = false;
    try {
      psql(`INSERT INTO users VALUES (2, NULL);`, url);
    } catch {
      threwDup = true;
    }
    if (!threwDup) throw new Error('Duplicate NULL was accepted; NULLS NOT DISTINCT was lost!');
  });
}

// 9. Fail-closed BIGSERIAL PRIMARY KEY, GENERATED ALWAYS AS IDENTITY, and ROLLBACK TO SAVEPOINT
runIsolatedCase('Fail-closed BIGSERIAL PRIMARY KEY, IDENTITY, and savepoint rollback withhold SQL', (url) => {
  psql(`CREATE TABLE t_fc (val TEXT);`, url);
  for (const sql of [
    `SET lock_timeout = '2s'; ALTER TABLE t_fc ADD COLUMN id BIGSERIAL PRIMARY KEY;`,
    `SET lock_timeout = '2s'; ALTER TABLE t_fc ADD COLUMN id BIGINT GENERATED ALWAYS AS IDENTITY;`,
    `BEGIN; ALTER TABLE t_fc ADD COLUMN x INT; SAVEPOINT sp1; ALTER TABLE t_fc ADD COLUMN y INT; ROLLBACK TO SAVEPOINT sp1; COMMIT;`,
  ]) {
    const report = analyzeMigration(sql, { pgVersion: PG_VERSION });
    if (!report.failClosed || report.plan.applicable) {
      throw new Error(`Expected failClosed=true, applicable=false for: ${sql}`);
    }
    execPhase(report.plan.phases[0].sql, report.plan.phases[0].runInTransaction, url);
  }
  const cols = psql(
    `SELECT COUNT(*) FROM information_schema.columns WHERE table_name = 't_fc';`,
    url,
  );
  if (cols !== '1') throw new Error(`Expected 1 column unchanged, got ${cols}`);
});

// 10. The rest of the file survives the rewrite: search_path, GRANT, COMMENT and every dropped index
runIsolatedCase('Keeps search_path, GRANT and COMMENT, and drops every index', (url) => {
  const schema = `
    CREATE TABLE orders (id BIGINT PRIMARY KEY, status TEXT, email TEXT, total_cents INTEGER NOT NULL);
    CREATE INDEX idx_orders_status ON orders (status);
    CREATE INDEX idx_orders_email ON orders (email);
  `;
  psql(
    `CREATE SCHEMA billing;
     SET search_path = billing;
     ${schema}
     INSERT INTO orders VALUES (1, 'open', 'a@example.com', 2500);`,
    url,
  );
  const report = analyzeMigration(
    `SET search_path = billing;
     ALTER TABLE orders ALTER COLUMN total_cents TYPE BIGINT;
     DROP INDEX idx_orders_status, idx_orders_email;
     GRANT SELECT ON orders TO PUBLIC;
     COMMENT ON TABLE orders IS 'Customer orders';`,
    { schemaSql: schema, pgVersion: PG_VERSION },
  );
  if (!report.plan.applicable) throw new Error('Expected plan.applicable=true');
  for (const p of report.plan.phases) execPhase(p.sql, p.runInTransaction, url);
  const out = psql(
    `SELECT concat_ws(':',
       (SELECT data_type FROM information_schema.columns
         WHERE table_schema = 'billing' AND table_name = 'orders' AND column_name = 'total_cents'),
       obj_description('billing.orders'::regclass, 'pg_class'),
       (SELECT COUNT(*) FROM pg_indexes WHERE schemaname = 'billing'),
       has_table_privilege('public', 'billing.orders', 'SELECT'));`,
    url,
  );
  if (out !== 'bigint:Customer orders:1:t') throw new Error(`Unexpected result: ${out}`);
});

console.log(`All PostgreSQL ${PG_VERSION} replay verifications passed!`);
