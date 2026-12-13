import type {
  CascadeGraph,
  ExpandContractPlan,
  Finding,
  PgVersion,
  RewritePhase,
  SchemaCatalog,
  Verdict,
} from './types.js';

interface PlanInput {
  migrationSql: string;
  pgVersion: PgVersion;
  catalog: SchemaCatalog;
  findings: Finding[];
  cascadeGraph: CascadeGraph;
  verdict: Verdict;
  failClosed: boolean;
}

function primaryKeyFor(catalog: SchemaCatalog, table: string | null): string {
  if (!table) return 'id';
  return catalog.tables[table]?.primaryKey ?? 'id';
}

function defaultFallbackForType(dataType: string | undefined): string {
  const t = (dataType ?? '').toLowerCase();
  if (/^(smallint|int2|int|int4|integer|bigint|int8|numeric|decimal|real|double|float)/.test(t)) {
    return '0';
  }
  if (/^bool/.test(t)) return 'FALSE';
  if (/^uuid/.test(t)) return 'gen_random_uuid()';
  if (/^timestamp/.test(t)) return 'now()';
  if (/^date$/.test(t)) return 'CURRENT_DATE';
  if (/^jsonb?/.test(t)) return "'{}'";
  return "''";
}

function buildBackfillLoop(
  table: string,
  pk: string,
  setClause: string,
  whereCondition: string,
  comment: string,
): string {
  return [
    `-- ${comment}`,
    `-- Run outside a single long transaction using a client loop or pg_background.`,
    `-- Repeat until 0 rows are updated; sleep 50ms between batches to avoid replication lag.`,
    `WITH batch AS (`,
    `  SELECT ${pk}`,
    `  FROM ${table}`,
    `  WHERE ${whereCondition}`,
    `  ORDER BY ${pk}`,
    `  LIMIT 5000`,
    `  FOR UPDATE SKIP LOCKED`,
    `)`,
    `UPDATE ${table} AS t`,
    `SET ${setClause}`,
    `FROM batch`,
    `WHERE t.${pk} = batch.${pk};`,
    `-- Application/runner loop: SELECT pg_sleep(0.05); between batches.`,
  ].join('\n');
}

export function synthesizeExpandContractPlan(input: PlanInput): ExpandContractPlan {
  const { migrationSql, pgVersion, catalog, findings, cascadeGraph, verdict, failClosed } = input;

  const expandTxLines: string[] = [
    `-- Phase 1 (Expand): PostgreSQL ${pgVersion} zero-downtime schema expansion`,
    `-- Safe to deploy BEFORE rolling out new application code.`,
    `SET lock_timeout = '2s';`,
    `SET statement_timeout = '30s';`,
    '',
  ];
  const expandNonTxLines: string[] = [];
  const backfillBlocks: string[] = [
    `-- Phase 2 (Batched Backfill): Keyset-paginated online data migration`,
    `-- Execute while application dual-writes both legacy and expanded columns.`,
    `SET statement_timeout = '30s';`,
    '',
  ];
  const contractTxLines: string[] = [
    `-- Phase 3 (Contract): Validate constraints online and remove legacy structures`,
    `-- Execute ONLY AFTER all application pods run version N and dual-read/write is complete.`,
    `SET lock_timeout = '2s';`,
    `SET statement_timeout = '60s';`,
    '',
  ];
  const contractNonTxLines: string[] = [];

  let hasExpandWork = false;
  let hasBackfillWork = false;
  let hasContractWork = false;

  for (const f of findings) {
    const tbl = f.tableName ?? 'target_table';
    const pk = primaryKeyFor(catalog, f.tableName);

    switch (f.ruleCode) {
      case 'PG_LOCK_ALTER_COLUMN_TYPE_REWRITE': {
        const col = f.columnName ?? 'col';
        const shadow = `${col}_v2`;
        const targetType = f.newDataType ?? 'bigint';
        const chkShadow = `chk_${tbl}_${shadow}_not_null`;
        expandTxLines.push(
          `-- [${f.id}] Avoid full-table rewrite on ${tbl}.${col} -> ${targetType}`,
          `ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS ${shadow} ${targetType};`,
          ...(f.wasNotNull
            ? [
                `-- Preserve original NOT NULL constraint without full-table scan`,
                `ALTER TABLE ${tbl} ADD CONSTRAINT ${chkShadow} CHECK (${shadow} IS NOT NULL) NOT VALID;`,
              ]
            : []),
          '',
        );
        backfillBlocks.push(
          buildBackfillLoop(
            tbl,
            pk,
            `${shadow} = ${col}::${targetType}`,
            `${shadow} IS NULL AND ${col} IS NOT NULL`,
            `[${f.id}] Backfill ${tbl}.${shadow} from ${col} in 5,000-row keyset batches`,
          ),
          `-- Verify backfill complete before Phase 3: SELECT COUNT(*) AS remaining_nulls FROM ${tbl} WHERE ${shadow} IS NULL AND ${col} IS NOT NULL;`,
          '',
        );
        contractTxLines.push(
          `-- [${f.id}] Cut over ${tbl}.${shadow} after application reads/writes ${shadow}`,
          ...(f.wasNotNull
            ? [
                `ALTER TABLE ${tbl} VALIDATE CONSTRAINT ${chkShadow};`,
                `ALTER TABLE ${tbl} ALTER COLUMN ${shadow} SET NOT NULL;`,
                `ALTER TABLE ${tbl} DROP CONSTRAINT IF EXISTS ${chkShadow};`,
              ]
            : []),
          `ALTER TABLE ${tbl} DROP COLUMN IF EXISTS ${col};`,
          `ALTER TABLE ${tbl} RENAME COLUMN ${shadow} TO ${col};`,
          '',
        );
        hasExpandWork = true;
        hasBackfillWork = true;
        hasContractWork = true;
        break;
      }

      case 'PG_LOCK_VOLATILE_DEFAULT_REWRITE': {
        const col = f.columnName ?? 'col';
        const colType = f.newDataType ?? 'uuid';
        const defExpr = f.defaultExpression ?? 'gen_random_uuid()';
        const chkName = `chk_${tbl}_${col}_not_null`;
        expandTxLines.push(
          `-- [${f.id}] Avoid volatile DEFAULT (${defExpr}) full-table rewrite on ${tbl}.${col}`,
          `ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS ${col} ${colType};`,
          `ALTER TABLE ${tbl} ALTER COLUMN ${col} SET DEFAULT ${defExpr};`,
          `ALTER TABLE ${tbl} ADD CONSTRAINT ${chkName} CHECK (${col} IS NOT NULL) NOT VALID;`,
          '',
        );
        backfillBlocks.push(
          buildBackfillLoop(
            tbl,
            pk,
            `${col} = ${defExpr}`,
            `${col} IS NULL`,
            `[${f.id}] Backfill ${tbl}.${col} using ${defExpr} in 5,000-row batches`,
          ),
          '',
        );
        contractTxLines.push(
          `-- [${f.id}] Validate NOT NULL online (SHARE UPDATE EXCLUSIVE) then flip catalog flag`,
          `ALTER TABLE ${tbl} VALIDATE CONSTRAINT ${chkName};`,
          `ALTER TABLE ${tbl} ALTER COLUMN ${col} SET NOT NULL;`,
          `ALTER TABLE ${tbl} DROP CONSTRAINT IF EXISTS ${chkName};`,
          '',
        );
        hasExpandWork = true;
        hasBackfillWork = true;
        hasContractWork = true;
        break;
      }

      case 'PG_LOCK_GENERATED_STORED_REWRITE':
      case 'PG_LOCK_ADD_NOT_NULL_NO_DEFAULT': {
        const col = f.columnName ?? 'col';
        const colType = f.newDataType ?? 'text';
        const chkName = `chk_${tbl}_${col}_not_null`;
        expandTxLines.push(
          `-- [${f.id}] Expand ${tbl}.${col} as nullable first`,
          `ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS ${col} ${colType};`,
          `ALTER TABLE ${tbl} ADD CONSTRAINT ${chkName} CHECK (${col} IS NOT NULL) NOT VALID;`,
          '',
        );
        backfillBlocks.push(
          buildBackfillLoop(
            tbl,
            pk,
            `${col} = /* computed_or_default_value */ ${col}`,
            `${col} IS NULL`,
            `[${f.id}] Populate ${tbl}.${col} in keyset batches before enabling NOT NULL`,
          ),
          '',
        );
        contractTxLines.push(
          `-- [${f.id}] Validate constraint online (SHARE UPDATE EXCLUSIVE)`,
          `ALTER TABLE ${tbl} VALIDATE CONSTRAINT ${chkName};`,
          `ALTER TABLE ${tbl} ALTER COLUMN ${col} SET NOT NULL;`,
          `ALTER TABLE ${tbl} DROP CONSTRAINT IF EXISTS ${chkName};`,
          '',
        );
        hasExpandWork = true;
        hasBackfillWork = true;
        hasContractWork = true;
        break;
      }

      case 'PG_LOCK_SET_NOT_NULL_SCAN': {
        const col = f.columnName ?? 'col';
        const chkName = `chk_${tbl}_${col}_not_null`;
        const colType = catalog.tables[tbl]?.columns[col]?.dataType;
        const fallbackLiteral = defaultFallbackForType(colType);
        expandTxLines.push(
          `-- [${f.id}] Add NOT VALID check constraint (metadata-only, skips table scan)`,
          `ALTER TABLE ${tbl} ADD CONSTRAINT ${chkName} CHECK (${col} IS NOT NULL) NOT VALID;`,
          '',
        );
        backfillBlocks.push(
          buildBackfillLoop(
            tbl,
            pk,
            `${col} = COALESCE(${col}, ${fallbackLiteral})`,
            `${col} IS NULL`,
            `[${f.id}] Ensure zero NULL rows remain in ${tbl}.${col}${colType ? ` (${colType})` : ''}`,
          ),
          '',
        );
        contractTxLines.push(
          `-- [${f.id}] Validate online under SHARE UPDATE EXCLUSIVE (PG 12+ skips SET NOT NULL scan)`,
          `ALTER TABLE ${tbl} VALIDATE CONSTRAINT ${chkName};`,
          `ALTER TABLE ${tbl} ALTER COLUMN ${col} SET NOT NULL;`,
          `ALTER TABLE ${tbl} DROP CONSTRAINT IF EXISTS ${chkName};`,
          '',
        );
        hasExpandWork = true;
        hasBackfillWork = true;
        hasContractWork = true;
        break;
      }

      case 'PG_LOCK_FK_WITHOUT_NOT_VALID': {
        const col = f.columnName ?? 'fk_id';
        const target = f.fkTargetTable ?? 'parent_table';
        const targetCol = f.fkTargetColumn ?? 'id';
        const cname = f.constraintName ?? `fk_${tbl}_${col}_${target}`;
        expandTxLines.push(
          `-- [${f.id}] Register foreign key NOT VALID (brief lock, zero table scan on ${tbl} or ${target})`,
          `ALTER TABLE ${tbl} ADD CONSTRAINT ${cname} FOREIGN KEY (${col}) REFERENCES ${target}(${targetCol}) NOT VALID;`,
          '',
        );
        contractTxLines.push(
          `-- [${f.id}] Validate FK ${cname} online using SHARE UPDATE EXCLUSIVE`,
          `ALTER TABLE ${tbl} VALIDATE CONSTRAINT ${cname};`,
          '',
        );
        hasExpandWork = true;
        hasContractWork = true;
        break;
      }

      case 'PG_LOCK_CHECK_WITHOUT_NOT_VALID': {
        const cname = f.constraintName ?? `chk_${tbl}_rule`;
        const expr = f.checkExpression || 'TRUE';
        expandTxLines.push(
          `-- [${f.id}] Add CHECK constraint NOT VALID without scanning ${tbl}`,
          `ALTER TABLE ${tbl} ADD CONSTRAINT ${cname} CHECK (${expr}) NOT VALID;`,
          '',
        );
        contractTxLines.push(
          `-- [${f.id}] Validate CHECK constraint ${cname} online`,
          `ALTER TABLE ${tbl} VALIDATE CONSTRAINT ${cname};`,
          '',
        );
        hasExpandWork = true;
        hasContractWork = true;
        break;
      }

      case 'PG_LOCK_INDEX_NOT_CONCURRENT':
      case 'PG_LOCK_CONCURRENT_IN_TX': {
        if (f.indexName && f.tableName) {
          const uniq = f.indexUnique ? 'UNIQUE ' : '';
          const usingClause = f.indexMethod ? ` USING ${f.indexMethod}` : '';
          const cols = f.indexColumns || 'id';
          const whereClause = f.indexWhere ? ` WHERE ${f.indexWhere}` : '';
          expandNonTxLines.push(
            `-- [${f.id}] Non-transactional online index build (SHARE UPDATE EXCLUSIVE, zero write blocking)`,
            `CREATE ${uniq}INDEX CONCURRENTLY IF NOT EXISTS ${f.indexName} ON ${tbl}${usingClause} (${cols})${whereClause};`,
          );
          hasExpandWork = true;
        }
        break;
      }

      case 'PG_LOCK_UNIQUE_WITHOUT_USING_INDEX':
      case 'PG_LOCK_UNIQUE_IMPLICIT_INDEX': {
        const cols = f.indexColumns || f.columnName || 'id';
        const cname = f.constraintName ?? `uq_${tbl}_${cols.replace(/[^a-z0-9_]/gi, '_')}`;
        const idxName = `${cname}_idx`;
        expandNonTxLines.push(
          `-- [${f.id}] Build backing unique index concurrently outside transaction block`,
          `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${idxName} ON ${tbl} (${cols});`,
        );
        contractTxLines.push(
          `-- [${f.id}] Attach concurrently built index as UNIQUE constraint in milliseconds`,
          `ALTER TABLE ${tbl} ADD CONSTRAINT ${cname} UNIQUE USING INDEX ${idxName};`,
          '',
        );
        hasExpandWork = true;
        hasContractWork = true;
        break;
      }

      case 'PG_LOCK_DROP_INDEX_NOT_CONCURRENT': {
        const idxName = f.indexName ?? 'legacy_idx';
        contractNonTxLines.push(
          `-- [${f.id}] Drop index concurrently outside transaction block`,
          `DROP INDEX CONCURRENTLY IF EXISTS ${idxName};`,
        );
        hasContractWork = true;
        break;
      }

      case 'PG_ROLLING_DEPLOY_DROP_COLUMN': {
        const col = f.columnName ?? 'legacy_col';
        expandTxLines.push(
          `-- [${f.id}] Defer DROP COLUMN ${tbl}.${col} until Phase 3 so N-1 pods keep running`,
          `-- Step 1: Make ${tbl}.${col} nullable if currently NOT NULL so new app pods can omit it:`,
          `ALTER TABLE ${tbl} ALTER COLUMN ${col} DROP NOT NULL;`,
          '',
        );
        contractTxLines.push(
          `-- [${f.id}] Drop ${tbl}.${col} ONLY after 100% of app pods stop selecting or writing it`,
          `ALTER TABLE ${tbl} DROP COLUMN IF EXISTS ${col};`,
          '',
        );
        hasExpandWork = true;
        hasContractWork = true;
        break;
      }

      case 'PG_ROLLING_DEPLOY_RENAME': {
        const oldCol = f.columnName ?? 'old_col';
        const newCol = f.newDataType ?? `${oldCol}_new`;
        const colType = catalog.tables[tbl]?.columns[oldCol]?.dataType ?? 'text';
        expandTxLines.push(
          `-- [${f.id}] Expand for rename ${tbl}.${oldCol} -> ${newCol} without breaking N-1 pods`,
          `ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS ${newCol} ${colType};`,
          '',
        );
        backfillBlocks.push(
          buildBackfillLoop(
            tbl,
            pk,
            `${newCol} = ${oldCol}`,
            `${newCol} IS NULL AND ${oldCol} IS NOT NULL`,
            `[${f.id}] Backfill ${tbl}.${newCol} from ${oldCol} while app dual-writes`,
          ),
          '',
        );
        contractTxLines.push(
          `-- [${f.id}] Drop legacy column ${tbl}.${oldCol} after switching reads to ${newCol}`,
          `ALTER TABLE ${tbl} DROP COLUMN IF EXISTS ${oldCol};`,
          '',
        );
        hasExpandWork = true;
        hasBackfillWork = true;
        hasContractWork = true;
        break;
      }

      case 'PG_LOCK_DETACH_PARTITION_NOT_CONCURRENT': {
        contractNonTxLines.push(
          `-- [${f.id}] Run DETACH PARTITION CONCURRENTLY outside a transaction block`,
          `${f.sqlSnippet.replace(/;?\s*$/, '')} CONCURRENTLY;`,
        );
        hasContractWork = true;
        break;
      }

      case 'PG_LOCK_REINDEX_NOT_CONCURRENT': {
        contractNonTxLines.push(
          `-- [${f.id}] Use CONCURRENTLY outside a transaction block`,
          f.sqlSnippet.replace(/\bREINDEX\s+(TABLE|INDEX|SCHEMA|DATABASE)\b/i, 'REINDEX $1 CONCURRENTLY') + ';',
        );
        hasContractWork = true;
        break;
      }

      default:
        break;
    }
  }

  if (failClosed) {
    expandTxLines.push(
      `-- MANUAL DBA REVIEW REQUIRED: Dynamic or non-rewritable DDL was detected.`,
      `-- Inspect flagged findings before running any auto-generated script in production.`,
      '',
    );
  }

  if (!hasExpandWork) {
    expandTxLines.push(
      `-- Original migration already uses online-safe DDL or only needs timeout guardrails.`,
      migrationSql.trim(),
    );
  }
  if (expandNonTxLines.length > 0) {
    expandTxLines.push(
      `-- =========================================================================`,
      `-- NON-TRANSACTIONAL SECTION (execute outside BEGIN/COMMIT, e.g. flyway/liquibase runInTransaction=false)`,
      `-- =========================================================================`,
      `RESET lock_timeout;`,
      `SET statement_timeout = '0';`,
      ...expandNonTxLines,
    );
  }

  if (!hasBackfillWork) {
    backfillBlocks.push(
      `-- No row-level backfill required for this migration.`,
      `-- Deploy application code compatible with Phase 1 schema before executing Phase 3.`,
      `SELECT 1 AS backfill_not_required;`,
    );
  }

  if (!hasContractWork) {
    contractTxLines.push(
      `-- No deferred constraint validation or legacy column cleanup required.`,
      `SELECT 1 AS contract_not_required;`,
    );
  }
  if (contractNonTxLines.length > 0) {
    contractTxLines.push(
      `-- =========================================================================`,
      `-- NON-TRANSACTIONAL SECTION (execute outside BEGIN/COMMIT)`,
      `-- =========================================================================`,
      ...contractNonTxLines,
    );
  }

  const lockedList =
    cascadeGraph.directlyLockedTables.length > 0
      ? cascadeGraph.directlyLockedTables.join(', ')
      : 'target schema';

  const phases: [RewritePhase, RewritePhase, RewritePhase] = [
    {
      phaseNumber: 1,
      filename: '01_expand.sql',
      title: 'Phase 1: Expand Schema Online',
      subtaskSummary: `[LockSmith Phase 1/3] Expand schema online (${lockedList})`,
      subtaskDescription:
        'Deploy additive schema changes with SET lock_timeout = 2s, NOT VALID constraints, and non-transactional CREATE INDEX CONCURRENTLY before application code rollout.',
      lockLevel: expandNonTxLines.length > 0 ? 'SHARE UPDATE EXCLUSIVE' : 'ACCESS EXCLUSIVE',
      runInTransaction: expandNonTxLines.length === 0,
      deployOrderNote: 'Run BEFORE deploying application release N.',
      sql: expandTxLines.join('\n').trim() + '\n',
    },
    {
      phaseNumber: 2,
      filename: '02_backfill_batched.sql',
      title: 'Phase 2: Keyset Batched Backfill & Dual-Write',
      subtaskSummary: `[LockSmith Phase 2/3] Batched keyset backfill (${lockedList})`,
      subtaskDescription:
        'Deploy dual-writing application code, then execute 5,000-row keyset-paginated backfill batches with FOR UPDATE SKIP LOCKED and 50ms inter-batch throttling.',
      lockLevel: 'ROW EXCLUSIVE',
      runInTransaction: false,
      deployOrderNote: 'Run AFTER deploying dual-write application release N.',
      sql: backfillBlocks.join('\n').trim() + '\n',
    },
    {
      phaseNumber: 3,
      filename: '03_contract.sql',
      title: 'Phase 3: Online Validation & Contract Cleanup',
      subtaskSummary: `[LockSmith Phase 3/3] Validate constraints and contract (${lockedList})`,
      subtaskDescription:
        'Validate NOT VALID constraints under SHARE UPDATE EXCLUSIVE (non-blocking), flip metadata-only NOT NULL flags, and remove legacy columns or indexes after all N-1 pods terminate.',
      lockLevel: 'SHARE UPDATE EXCLUSIVE',
      runInTransaction: contractNonTxLines.length === 0,
      deployOrderNote: 'Run ONLY AFTER 100% of N-1 application pods are retired.',
      sql: contractTxLines.join('\n').trim() + '\n',
    },
  ];

  const guardedWrapperSql = [
    `-- Option B: Maintenance-window guarded execution wrapper`,
    `-- Prevents lock-queue amplification by aborting DDL if lock is not acquired within 2s.`,
    `SET lock_timeout = '2s';`,
    `SET statement_timeout = '30s';`,
    '',
    migrationSql.trim(),
    '',
    `RESET lock_timeout;`,
    `RESET statement_timeout;`,
  ].join('\n');

  const waiverTemplate = [
    `DBA Maintenance-Window Waiver Record`,
    `- Target PostgreSQL Version: ${pgVersion}`,
    `- Verdict: ${verdict} (${findings.length} finding(s), ${cascadeGraph.directlyLockedTables.length} direct table(s), ${cascadeGraph.cascadedTables.length} FK-cascaded table(s))`,
    `- Directly Locked Tables: ${cascadeGraph.directlyLockedTables.join(', ') || 'none'}`,
    `- Cascaded Tables: ${cascadeGraph.cascadedTables.join(', ') || 'none'}`,
    `- Maintenance Window Approved: [Specify UTC start/end window]`,
    `- Connection Pool Drain / Read-Only Mode Confirmed: [Yes/No]`,
    `- Rollback Plan Verified: [Specify snapshot or down-migration]`,
  ].join('\n');

  const applicable =
    findings.some((f) => f.autoRewritable) && !failClosed;

  const summary = failClosed
    ? 'Manual DBA review required before production rollout due to dynamic or non-rewritable DDL. Review the generated Expand-Contract template and DBA waiver.'
    : applicable
      ? `Synthesized 3-phase Expand-Contract plan eliminating sustained blocking locks across ${lockedList}${cascadeGraph.cascadedTables.length > 0 ? ` and ${cascadeGraph.cascadedTables.length} FK-cascaded table(s)` : ''}.`
      : 'Migration requires only timeout guardrails or is already online-safe.';

  return {
    applicable,
    manualReviewRequired: failClosed,
    summary,
    phases,
    guardedWrapperSql,
    waiverTemplate,
  };
}
