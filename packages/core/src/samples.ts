export interface MigrationSample {
  id: string;
  label: string;
  description: string;
  pgVersion: 14 | 15 | 16 | 17;
  schemaSql: string;
  migrationSql: string;
}

export const SAMPLE_PRODUCTION_OUTAGE: MigrationSample = {
  id: 'billing-outage',
  label: 'Billing Orders Outage Migration',
  description:
    'Multi-hazard production migration combining full-table rewrite, volatile default, unguarded NOT NULL scan, blocking index build, unvalidated FK, and rolling-deploy DROP COLUMN across orders -> invoices -> payments.',
  pgVersion: 16,
  schemaSql: `CREATE TABLE customers (
  id BIGINT PRIMARY KEY,
  email TEXT NOT NULL,
  tier VARCHAR(32) NOT NULL DEFAULT 'standard'
);

CREATE TABLE orders (
  id BIGINT PRIMARY KEY,
  customer_id BIGINT NOT NULL REFERENCES customers(id),
  total_cents INTEGER NOT NULL,
  billing_email TEXT,
  status VARCHAR(32) NOT NULL DEFAULT 'pending',
  legacy_tax_code VARCHAR(16),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE invoices (
  id BIGINT PRIMARY KEY,
  order_id BIGINT NOT NULL REFERENCES orders(id),
  amount_cents BIGINT NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE payments (
  id BIGINT PRIMARY KEY,
  invoice_id BIGINT NOT NULL REFERENCES invoices(id),
  provider_ref TEXT NOT NULL,
  settled_at TIMESTAMPTZ
);

CREATE TABLE shipments (
  id BIGINT PRIMARY KEY,
  order_id BIGINT NOT NULL REFERENCES orders(id),
  carrier VARCHAR(40) NOT NULL
);`,
  migrationSql: `-- V20261213__billing_orders_upgrade.sql
ALTER TABLE orders ALTER COLUMN total_cents TYPE BIGINT;
ALTER TABLE orders ADD COLUMN trace_id UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE orders ALTER COLUMN billing_email SET NOT NULL;
CREATE INDEX idx_orders_status_created ON orders (status, created_at);
ALTER TABLE invoices ADD CONSTRAINT fk_invoices_customer FOREIGN KEY (order_id) REFERENCES orders(id);
ALTER TABLE orders DROP COLUMN legacy_tax_code;`,
};

export const SAMPLE_SAFE_MIGRATION: MigrationSample = {
  id: 'safe-expand',
  label: 'Zero-Downtime Expand-Contract Sample',
  description:
    'Online-safe PostgreSQL 16 migration using lock_timeout, nullable column expansion, NOT VALID check constraint, and CONCURRENTLY index creation.',
  pgVersion: 16,
  schemaSql: SAMPLE_PRODUCTION_OUTAGE.schemaSql,
  migrationSql: `-- V20261213__orders_expand_online.sql
SET lock_timeout = '2s';
SET statement_timeout = '30s';

ALTER TABLE orders ADD COLUMN IF NOT EXISTS trace_id UUID;
ALTER TABLE orders ALTER COLUMN trace_id SET DEFAULT gen_random_uuid();
ALTER TABLE orders ADD CONSTRAINT chk_orders_trace_not_null CHECK (trace_id IS NOT NULL) NOT VALID;

RESET lock_timeout;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_orders_status_created ON orders (status, created_at);`,
};

export const SAMPLE_DYNAMIC_DDL: MigrationSample = {
  id: 'dynamic-do-block',
  label: 'Procedural DO Block (Fail-Closed)',
  description:
    'Anonymous PL/pgSQL DO block with dynamic EXECUTE DDL that triggers fail-closed manual DBA review.',
  pgVersion: 16,
  schemaSql: SAMPLE_PRODUCTION_OUTAGE.schemaSql,
  migrationSql: `DO $$
DECLARE
  tbl text;
BEGIN
  FOR tbl IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN archived_at TIMESTAMPTZ', tbl);
  END LOOP;
END
$$;`,
};

export const BUILTIN_SAMPLES: MigrationSample[] = [
  SAMPLE_PRODUCTION_OUTAGE,
  SAMPLE_SAFE_MIGRATION,
  SAMPLE_DYNAMIC_DDL,
];
