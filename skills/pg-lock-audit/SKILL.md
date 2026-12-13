---
name: pg-lock-audit
description: Audit PostgreSQL 14-17 migration DDL for MVCC blocking locks, table rewrites, FK lock cascades, rolling-deploy breaks, and synthesize 3-phase Expand-Contract SQL.
allowed-tools: audit-migration-sql
---

# PostgreSQL Migration Lock Audit Skill

Use this skill whenever an engineer asks to review a PostgreSQL schema migration, check DDL lock safety, inspect foreign-key lock cascades, or rewrite a risky migration into zero-downtime Expand-Contract SQL.

## Steps

1. Collect the PostgreSQL migration SQL from the user's message or Jira work item, plus any optional `schema.sql` context and target PostgreSQL version (`14`, `15`, `16`, or `17`; default `16`).
2. Call `audit-migration-sql` with `migrationSql`, optional `schemaSql`, and optional `pgVersion`.
3. Present the verdict (`SAFE`, `WARN`, or `BLOCK`), safety score (`0-100`), highest MVCC lock level (`ACCESS EXCLUSIVE`, `SHARE ROW EXCLUSIVE`, `SHARE`, or `SHARE UPDATE EXCLUSIVE`), table rewrite warnings, rolling-deploy breakages, and foreign-key lock cascade blast radius.
4. If `failClosed` is true (`DO $$ ... $$` or dynamic `EXECUTE`), warn clearly that static verification cannot approve dynamic DDL and manual DBA review is required.
5. When the verdict is `BLOCK` or `WARN`, present the synthesized 3-phase Expand-Contract plan (`01_expand.sql`, `02_backfill_batched.sql`, `03_contract.sql`) and explain the required deployment sequence relative to application pods.
6. Never fabricate lock modes or silently approve unparsed DDL; always rely on the deterministic output of `audit-migration-sql`.
