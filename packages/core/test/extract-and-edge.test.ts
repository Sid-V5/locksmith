import { describe, expect, it } from 'vitest';
import {
  analyzeMigration,
  extractSafeGithubRawSqlUrls,
  extractSqlFromText,
  extractTextFromAdf,
  parseHumanDecision,
} from '../src/index.js';

describe('SQL Extraction, ADF Parsing & SSRF URL Safety', () => {
  it('extracts separate schema and migration fenced SQL blocks', () => {
    const text = `Please audit this migration:
\`\`\`sql
CREATE TABLE orders (id BIGINT PRIMARY KEY, total INTEGER);
\`\`\`
\`\`\`sql
ALTER TABLE orders ALTER COLUMN total TYPE BIGINT;
\`\`\``;
    const res = extractSqlFromText(text);
    expect(res.sourceHint).toBe('fenced_sql');
    expect(res.schemaSql).toContain('CREATE TABLE orders');
    expect(res.migrationSql).toContain('ALTER TABLE orders');
  });

  it('extracts raw inline DDL without markdown fences', () => {
    const text = `Here is the migration:\nCREATE INDEX idx_users_email ON users (email);\nALTER TABLE users DROP COLUMN old_flag;`;
    const res = extractSqlFromText(text);
    expect(res.sourceHint).toBe('inline_ddl');
    expect(res.migrationSql).toContain('CREATE INDEX idx_users_email');
    expect(res.migrationSql).toContain('DROP COLUMN old_flag');
  });

  it('converts github.com blob .sql URLs to raw.githubusercontent.com and blocks non-GitHub hosts', () => {
    const text = `
      Check https://github.com/org/repo/blob/main/db/migrations/001_init.sql
      and https://raw.githubusercontent.com/org/repo/main/db/schema.sql
      and ignore http://169.254.169.254/latest/meta-data/evil.sql
      and ignore https://evil.example.com/migration.sql
    `;
    const urls = extractSafeGithubRawSqlUrls(text);
    expect(urls).toEqual([
      'https://raw.githubusercontent.com/org/repo/main/db/migrations/001_init.sql',
      'https://raw.githubusercontent.com/org/repo/main/db/schema.sql',
    ]);
  });

  it('extracts fenced code blocks and inlineCards from Jira ADF JSON', () => {
    const adf = {
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'Migration attached below:' }],
        },
        {
          type: 'codeBlock',
          attrs: { language: 'sql' },
          content: [{ type: 'text', text: 'ALTER TABLE orders DROP COLUMN legacy_id;' }],
        },
      ],
    };
    const text = extractTextFromAdf(adf);
    const extracted = extractSqlFromText(text);
    expect(extracted.migrationSql).toContain('DROP COLUMN legacy_id');
  });

  it('parses human decisions for Option A, B, and C cleanly', () => {
    expect(parseHumanDecision('A')).toBe('A');
    expect(parseHumanDecision('Option A - create subtasks')).toBe('A');
    expect(parseHumanDecision('Please generate 3-phase expand-contract SQL')).toBe('A');
    expect(parseHumanDecision('b')).toBe('B');
    expect(parseHumanDecision('Wrap with lock_timeout guardrails')).toBe('B');
    expect(parseHumanDecision('(C)')).toBe('C');
    expect(parseHumanDecision('Log a DBA maintenance-window waiver')).toBe('C');
    expect(parseHumanDecision('What does this lock mean?')).toBe('UNKNOWN');
  });
});

describe('Additional PostgreSQL Edge Cases', () => {
  it('handles schema-qualified public.orders and custom schemas cleanly', () => {
    const report = analyzeMigration(
      `SET LOCAL lock_timeout TO '2000ms';
       ALTER TABLE public.orders ADD COLUMN tag TEXT;
       ALTER TABLE billing.invoices ALTER COLUMN total TYPE NUMERIC(18, 4);`,
    );
    expect(report.hasLockTimeout).toBe(true);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0].tableName).toBe('billing.invoices');
  });

  it('flags ALTER TYPE RENAME VALUE as rolling deploy break', () => {
    const report = analyzeMigration(
      `ALTER TYPE order_status RENAME VALUE 'pending' TO 'awaiting_payment';`,
    );
    expect(report.verdict).toBe('BLOCK');
    expect(report.findings[0].ruleCode).toBe('PG_ROLLING_DEPLOY_ALTER_TYPE');
    expect(report.findings[0].rollingDeployBreak).toBe(true);
  });

  it('rewrites RENAME COLUMN into expand/backfill/contract phases', () => {
    const schema = `CREATE TABLE users (id BIGINT PRIMARY KEY, full_name VARCHAR(120));`;
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE users RENAME COLUMN full_name TO display_name;`,
      { schemaSql: schema },
    );
    expect(report.plan.phases[0].sql).toContain('ADD COLUMN IF NOT EXISTS display_name varchar(120)');
    expect(report.plan.phases[1].sql).toContain('display_name = full_name');
    expect(report.plan.phases[2].sql).toContain('DROP COLUMN IF EXISTS full_name');
  });

  it('rewrites ADD CONSTRAINT UNIQUE without USING INDEX into concurrent index + USING INDEX', () => {
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE users ADD CONSTRAINT uq_users_email UNIQUE (email);`,
    );
    expect(report.plan.phases[0].sql).toContain('CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_users_email_idx ON users (email)');
    expect(report.plan.phases[2].sql).toContain('ADD CONSTRAINT uq_users_email UNIQUE USING INDEX uq_users_email_idx');
  });

  it('rewrites ADD CONSTRAINT CHECK without NOT VALID into NOT VALID + VALIDATE CONSTRAINT', () => {
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE orders ADD CONSTRAINT chk_nonneg CHECK (total_cents >= 0);`,
    );
    expect(report.plan.phases[0].sql).toContain('CHECK (total_cents >= 0) NOT VALID');
    expect(report.plan.phases[2].sql).toContain('VALIDATE CONSTRAINT chk_nonneg');
  });

  it('rewrites DROP INDEX without CONCURRENTLY into Phase 3 DROP INDEX CONCURRENTLY', () => {
    const report = analyzeMigration(`SET lock_timeout = '2s'; DROP INDEX idx_legacy_orders;`);
    expect(report.plan.phases[2].sql).toContain('DROP INDEX CONCURRENTLY IF EXISTS idx_legacy_orders;');
  });

  it('rewrites DETACH PARTITION without CONCURRENTLY into CONCURRENTLY', () => {
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE audit_log DETACH PARTITION audit_log_2025;`,
    );
    expect(report.plan.phases[2].sql).toContain('CONCURRENTLY;');
  });

  it('returns SAFE 100/100 on comment-only or empty SQL', () => {
    const report = analyzeMigration(`-- nothing to migrate yet\n`);
    expect(report.verdict).toBe('SAFE');
    expect(report.safetyScore).toBe(100);
    expect(report.statementCount).toBe(0);
    expect(report.findings).toHaveLength(0);
  });

  it('handles ALTER TABLE IF EXISTS ONLY with quoted table and column names', () => {
    const report = analyzeMigration(
      `ALTER TABLE IF EXISTS ONLY "Orders" DROP COLUMN IF EXISTS "OldCode";`,
    );
    expect(report.findings[0].tableName).toBe('orders');
    expect(report.findings[0].columnName).toBe('oldcode');
  });

  it('marks blocked operations accurately for SHARE vs ACCESS EXCLUSIVE vs SHARE UPDATE EXCLUSIVE', () => {
    const idxReport = analyzeMigration(`CREATE INDEX idx_x ON orders(status);`);
    expect(idxReport.findings[0].blockedOperations).toEqual({
      reads: false,
      writes: true,
      ddl: true,
      vacuum: true,
      lockQueueAmplification: true,
    });

    const dropReport = analyzeMigration(`SET lock_timeout = '2s'; ALTER TABLE orders DROP COLUMN a;`);
    expect(dropReport.findings[0].blockedOperations).toEqual({
      reads: true,
      writes: true,
      ddl: true,
      vacuum: true,
      lockQueueAmplification: true,
    });
  });

  it('handles ADD COLUMN ... SET DATA TYPE syntax cleanly', () => {
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE orders ALTER COLUMN amount SET DATA TYPE NUMERIC(18, 4);`,
    );
    expect(report.findings[0].ruleCode).toBe('PG_LOCK_ALTER_COLUMN_TYPE_REWRITE');
    expect(report.findings[0].newDataType).toBe('NUMERIC(18, 4)');
  });

  it('detects SERIAL, BIGSERIAL, and GENERATED AS IDENTITY full-table rewrites', () => {
    for (const ddl of [
      `SET lock_timeout = '2s'; ALTER TABLE orders ADD COLUMN seq_id SERIAL;`,
      `SET lock_timeout = '2s'; ALTER TABLE orders ADD COLUMN seq_id BIGSERIAL;`,
      `SET lock_timeout = '2s'; ALTER TABLE orders ADD COLUMN seq_id BIGINT GENERATED ALWAYS AS IDENTITY;`,
    ]) {
      const report = analyzeMigration(ddl);
      expect(report.verdict).toBe('BLOCK');
      expect(report.findings[0].ruleCode).toBe('PG_LOCK_VOLATILE_DEFAULT_REWRITE');
      expect(report.findings[0].tableRewrite).toBe(true);
    }
  });

  it('treats STABLE DEFAULT now() as fast PG 11+ default while flagging VOLATILE clock_timestamp()', () => {
    const safeNow = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE orders ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT now();`,
    );
    expect(safeNow.verdict).toBe('SAFE');
    expect(safeNow.metrics.tableRewrites).toBe(0);

    const badClock = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE orders ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp();`,
    );
    expect(badClock.verdict).toBe('BLOCK');
    expect(badClock.metrics.tableRewrites).toBe(1);
  });

  it('preserves ON ONLY, USING gin, and partial WHERE predicate on CREATE INDEX CONCURRENTLY rewrite', () => {
    const report = analyzeMigration(
      `CREATE INDEX idx_orders_tags_active ON ONLY public.orders USING gin (tags) WHERE deleted_at IS NULL;`,
    );
    expect(report.findings[0].tableName).toBe('orders');
    expect(report.findings[0].indexMethod).toBe('gin');
    expect(report.findings[0].indexWhere).toBe('deleted_at IS NULL');
    expect(report.plan.phases[0].sql).toContain(
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_orders_tags_active ON orders USING gin (tags) WHERE deleted_at IS NULL;',
    );
  });

  it('preserves NOT NULL constraint during ALTER COLUMN TYPE Expand-Contract rewrite', () => {
    const schema = `CREATE TABLE orders (id BIGINT PRIMARY KEY, total_cents INTEGER NOT NULL);`;
    const report = analyzeMigration(
      `SET lock_timeout = '2s'; ALTER TABLE orders ALTER COLUMN total_cents TYPE BIGINT;`,
      { schemaSql: schema },
    );
    expect(report.plan.phases[2].sql).toContain(
      'ADD CONSTRAINT chk_orders_total_cents_v2_not_null CHECK (total_cents_v2 IS NOT NULL) NOT VALID;',
    );
    expect(report.plan.phases[2].sql).toContain('VALIDATE CONSTRAINT chk_orders_total_cents_v2_not_null;');
    expect(report.plan.phases[2].sql).toContain('ALTER COLUMN total_cents_v2 SET NOT NULL;');
    expect(report.plan.phases[2].runInTransaction).toBe(false);
  });

  it('refuses to invent synthetic backfill values when SET NOT NULL has no schema DEFAULT, and uses declared DEFAULT when present', () => {
    const schemaNoDefault = `CREATE TABLE orders (id BIGINT PRIMARY KEY, count_num INTEGER, ext_id UUID, is_paid BOOLEAN);`;
    const reportNoDefault = analyzeMigration(
      `SET lock_timeout = '2s';
       ALTER TABLE orders ALTER COLUMN count_num SET NOT NULL;
       ALTER TABLE orders ALTER COLUMN ext_id SET NOT NULL;
       ALTER TABLE orders ALTER COLUMN is_paid SET NOT NULL;`,
      { schemaSql: schemaNoDefault },
    );
    const backfillNoDefault = reportNoDefault.plan.phases[1].sql;
    expect(backfillNoDefault).toContain('ACTION REQUIRED');
    expect(backfillNoDefault).toContain('<APPROVED_VALUE>');
    expect(backfillNoDefault).not.toContain('SET is_paid = FALSE');
    expect(backfillNoDefault).toContain('SELECT COUNT(*) AS remaining_nulls');

    const schemaWithDefault = `CREATE TABLE orders (id BIGINT PRIMARY KEY, count_num INTEGER DEFAULT 0, is_paid BOOLEAN DEFAULT FALSE);`;
    const reportWithDefault = analyzeMigration(
      `SET lock_timeout = '2s';
       ALTER TABLE orders ALTER COLUMN count_num SET NOT NULL;
       ALTER TABLE orders ALTER COLUMN is_paid SET NOT NULL;`,
      { schemaSql: schemaWithDefault },
    );
    const backfillWithDefault = reportWithDefault.plan.phases[1].sql;
    expect(backfillWithDefault).toContain('SET count_num = 0');
    expect(backfillWithDefault).toContain('SET is_paid = FALSE');
  });

  it('mathematically verifies postRewriteSafetyScore === 100 and postRewriteVerdict === SAFE while honestly reporting Phase 1 brief lock mode', () => {
    const report = analyzeMigration(
      `ALTER TABLE orders ALTER COLUMN total_cents TYPE BIGINT;
       CREATE INDEX idx_orders_status ON orders (status);`,
      { schemaSql: `CREATE TABLE orders (id BIGINT PRIMARY KEY, total_cents INTEGER NOT NULL, status TEXT);` },
    );
    expect(report.verdict).toBe('BLOCK');
    expect(report.safetyScore).toBeLessThan(60);
    expect(report.postRewriteVerdict).toBe('SAFE');
    expect(report.postRewriteSafetyScore).toBe(100);
    expect(report.postRewriteHighestLock).toBe('ACCESS EXCLUSIVE');
  });
});
