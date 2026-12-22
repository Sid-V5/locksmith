import { getColumn, getTable } from './schema.js';
import { quoteSqlIdent, sanitizeLocalIdent } from './tokenizer.js';
import {
  LOCK_RANK,
  type CascadeGraph,
  type ExpandContractPlan,
  type Finding,
  type LockLevel,
  type PassthroughDdl,
  type PgVersion,
  type RewritePhase,
  type SchemaCatalog,
  type SessionSettings,
  type Verdict,
} from './types.js';

interface PlanInput {
  migrationSql: string;
  pgVersion: PgVersion;
  catalog: SchemaCatalog;
  findings: Finding[];
  passthroughDdl: PassthroughDdl[];
  settings: SessionSettings;
  cascadeGraph: CascadeGraph;
  verdict: Verdict;
  failClosed: boolean;
}

function higher(a: LockLevel, b: LockLevel): LockLevel {
  return LOCK_RANK[a] >= LOCK_RANK[b] ? a : b;
}

/**
 * Emits a safe, repeatable batch UPDATE using a proven single-column primary key
 * when available in schemaSql, or PostgreSQL's built-in `ctid` tuple identifier
 * when the table has a composite primary key or no declared schema primary key.
 */
function buildBackfillLoop(
  tableSql: string,
  catalog: SchemaCatalog,
  tableNorm: string | null,
  setClause: string,
  whereCondition: string,
  comment: string,
): string {
  const tblMeta = tableNorm ? getTable(catalog, tableNorm) : undefined;
  const singlePk = tblMeta?.primaryKey ? quoteSqlIdent(tblMeta.primaryKey) : null;

  if (singlePk) {
    return [
      `-- ${comment}`,
      `-- Execute in a loop outside a single long transaction until 0 rows are updated (and remaining count = 0).`,
      `WITH batch AS (`,
      `  SELECT ${singlePk} AS _ls_pk`,
      `  FROM ${tableSql}`,
      `  WHERE ${whereCondition}`,
      `  ORDER BY ${singlePk}`,
      `  LIMIT 5000`,
      `  FOR UPDATE SKIP LOCKED`,
      `)`,
      `UPDATE ${tableSql} AS t`,
      `SET ${setClause}`,
      `FROM batch`,
      `WHERE t.${singlePk} = batch._ls_pk;`,
      `-- Convergence check (must return 0 BEFORE running Phase 3):`,
      `-- SELECT COUNT(*) AS remaining_rows FROM ${tableSql} WHERE ${whereCondition};`,
    ].join('\n');
  }

  return [
    `-- ${comment}`,
    `-- Uses PostgreSQL system columns (tableoid, ctid) so batching stays exact on both heap and partitioned tables.`,
    `-- Execute in a loop outside a single long transaction until remaining_rows = 0.`,
    `WITH batch AS (`,
    `  SELECT tableoid AS _ls_oid, ctid AS _ls_ctid`,
    `  FROM ${tableSql}`,
    `  WHERE ${whereCondition}`,
    `  LIMIT 5000`,
    `  FOR UPDATE SKIP LOCKED`,
    `)`,
    `UPDATE ${tableSql} AS t`,
    `SET ${setClause}`,
    `FROM batch`,
    `WHERE t.tableoid = batch._ls_oid AND t.ctid = batch._ls_ctid;`,
    `-- Convergence check (must return 0 BEFORE running Phase 3):`,
    `-- SELECT COUNT(*) AS remaining_rows FROM ${tableSql} WHERE ${whereCondition};`,
  ].join('\n');
}

export function synthesizeExpandContractPlan(input: PlanInput): ExpandContractPlan {
  const {
    migrationSql,
    pgVersion,
    catalog,
    findings,
    passthroughDdl,
    settings,
    cascadeGraph,
    verdict,
    failClosed,
  } = input;

  const hasNonRewritableBlocking = findings.some(
    (f) =>
      f.requiresManualDbaReview ||
      (!f.autoRewritable && (f.severity === 'CRITICAL' || f.severity === 'HIGH')),
  );

  // If fail-closed OR any non-rewritable blocking/high-risk finding is present,
  // NEVER emit executable SQL into 01_expand.sql / 02_backfill / 03_contract!
  if (failClosed || hasNonRewritableBlocking) {
    const manualLines = [
      `-- MANUAL DBA REVIEW REQUIRED (PostgreSQL ${pgVersion})`,
      `-- Automated Expand-Contract rewrite is intentionally withheld (fail-closed safety).`,
      `-- Review the flagged findings before running any DDL in production:`,
      ...findings
        .filter(
          (f) =>
            f.requiresManualDbaReview ||
            (!f.autoRewritable && (f.severity === 'CRITICAL' || f.severity === 'HIGH')),
        )
        .map((f) => `--   [${f.id}] L${f.lineStart} ${f.ruleCode}: ${f.title}`),
      `-- Next steps: Use Option B (maintenance window with lock_timeout) or Option C (DBA waiver).`,
    ].join('\n');

    const phases: [RewritePhase, RewritePhase, RewritePhase] = [
      {
        phaseNumber: 1,
        filename: '01_expand.sql',
        title: 'Phase 1: Blocked Pending Manual DBA Review',
        subtaskSummary: `[LockSmith Manual Review] Audit flagged dynamic/unverified DDL`,
        subtaskDescription:
          'Automated Expand-Contract SQL was withheld because fail-closed dynamic or unverified DDL was detected.',
        lockLevel: 'ACCESS EXCLUSIVE',
        runInTransaction: true,
        deployOrderNote: 'DO NOT DEPLOY until a DBA reviews the flagged statements.',
        sql: `${manualLines}\n`,
      },
      {
        phaseNumber: 2,
        filename: '02_backfill_batched.sql',
        title: 'Phase 2: Manual Backfill Plan Required',
        subtaskSummary: `[LockSmith Manual Review] Define batched backfill strategy`,
        subtaskDescription: 'Author an explicit batched backfill script after DBA review.',
        lockLevel: 'ROW EXCLUSIVE',
        runInTransaction: false,
        deployOrderNote: 'Pending Phase 1 DBA approval.',
        sql: `-- Manual DBA review required before authoring backfill SQL.\n`,
      },
      {
        phaseNumber: 3,
        filename: '03_contract.sql',
        title: 'Phase 3: Manual Contract Plan Required',
        subtaskSummary: `[LockSmith Manual Review] Verify contract & cleanup step`,
        subtaskDescription: 'Author contract cleanup after DBA verification.',
        lockLevel: 'ACCESS EXCLUSIVE',
        runInTransaction: true,
        deployOrderNote: 'Pending Phase 1 and Phase 2 DBA approval.',
        sql: `-- Manual DBA review required before authoring contract SQL.\n`,
      },
    ];

    return {
      applicable: false,
      manualReviewRequired: true,
      summary:
        'Manual DBA review required before production rollout due to dynamic, syntactically invalid, or unverified DDL. Automated Option A rewrite is withheld (fail-closed).',
      phases,
      guardedWrapperSql: [
        `-- Option B: Maintenance-window guarded execution wrapper`,
        `-- NOTE: Dynamic or unverified DDL detected. Inspect carefully before running.`,
        `SET lock_timeout = '2s';`,
        `SET statement_timeout = '30s';`,
        '',
        migrationSql.trim(),
        '',
        `RESET lock_timeout;`,
        `RESET statement_timeout;`,
      ].join('\n'),
      waiverTemplate: buildWaiverTemplate(pgVersion, verdict, findings, cascadeGraph),
    };
  }

  const setUp =
    settings.before.length > 0 ? ['-- Settings from the original file', ...settings.before, ''] : [];

  const expandTxLines: string[] = [
    `-- Phase 1 (Expand): PostgreSQL ${pgVersion} zero-downtime schema expansion`,
    `-- Safe to deploy BEFORE rolling out new application code.`,
    `SET lock_timeout = '2s';`,
    `SET statement_timeout = '30s';`,
    '',
    ...setUp,
  ];
  const expandNonTxLines: string[] = [];
  const backfillBlocks: string[] = [
    `-- Phase 2 (Batched Backfill): Online keyset/ctid batched data migration`,
    `-- Execute repeatedly in a runner loop while application dual-writes both legacy and expanded columns.`,
    `SET statement_timeout = '30s';`,
    '',
    ...setUp,
  ];
  const contractTxLines: string[] = [
    `-- Phase 3 (Contract): Validate constraints online and remove legacy structures`,
    `-- Execute ONLY AFTER all application pods run version N and Phase 2 convergence counts return 0.`,
    `SET lock_timeout = '2s';`,
    `SET statement_timeout = '60s';`,
    '',
    ...setUp,
  ];
  const contractNonTxLines: string[] = [];

  let hasExpandWork = false;
  let hasBackfillWork = false;
  let hasContractWork = false;
  let contractNeedsAutocommit = false;
  let phase1MaxLock: LockLevel = 'NONE';
  let phase3MaxLock: LockLevel = 'NONE';

  // Preserve ALL safe passthrough DDL statements (no silent drops!)
  const preserve = (pt: PassthroughDdl) => {
    if (pt.runInTransaction) {
      expandTxLines.push(`-- Preserved original safe statement`, pt.sql, '');
    } else {
      expandNonTxLines.push(`-- Preserved original non-transactional statement`, pt.sql);
    }
    phase1MaxLock = higher(phase1MaxLock, pt.lockLevel);
    hasExpandWork = true;
  };
  passthroughDdl.filter((pt) => !pt.afterExpand).forEach(preserve);

  for (const f of findings) {
    const tblNorm = f.tableName ?? 'target_table';
    const tblSql = f.tableSqlName ?? quoteSqlIdent(tblNorm);
    const colNorm = f.columnName ?? 'col';
    const colSql = f.columnSqlName ?? quoteSqlIdent(colNorm);

    switch (f.ruleCode) {
      case 'PG_LOCK_ALTER_COLUMN_TYPE_REWRITE': {
        const tblMeta = f.tableName ? getTable(catalog, f.tableName) : undefined;
        let shadowNorm = `${colNorm}_v2`;
        let suffix = 2;
        while (getColumn(tblMeta, shadowNorm)) {
          suffix++;
          shadowNorm = `${colNorm}_v${suffix}`;
        }
        const shadowSql = quoteSqlIdent(shadowNorm);
        const targetType = f.newDataType ?? 'bigint';
        const chkShadow = sanitizeLocalIdent(`chk_${tblNorm}_${shadowNorm}_not_null`);
        const backfillExpr = f.usingExpression
          ? `(${f.usingExpression})`
          : `${colSql}::${targetType}`;
        // When USING is supplied (e.g. coalesce(col, 42)), NULL source rows may produce non-NULL targets!
        const backfillWhere = f.usingExpression
          ? `${shadowSql} IS NULL`
          : `${shadowSql} IS NULL AND ${colSql} IS NOT NULL`;

        expandTxLines.push(
          `-- [${f.id}] Avoid full-table rewrite on ${tblNorm}.${colNorm} -> ${targetType}`,
          `ALTER TABLE ${tblSql} ADD COLUMN IF NOT EXISTS ${shadowSql} ${targetType};`,
          ...(f.defaultExpression
            ? [
                `-- Preserve original column default on shadow column for new writes`,
                `ALTER TABLE ${tblSql} ALTER COLUMN ${shadowSql} SET DEFAULT ${f.defaultExpression};`,
              ]
            : []),
          '',
        );
        phase1MaxLock = higher(phase1MaxLock, 'ACCESS EXCLUSIVE');

        backfillBlocks.push(
          buildBackfillLoop(
            tblSql,
            catalog,
            f.tableName,
            `${shadowSql} = ${backfillExpr}`,
            backfillWhere,
            `[${f.id}] Backfill ${tblNorm}.${shadowNorm} using ${backfillExpr} in 5,000-row batches`,
          ),
          '',
        );

        contractTxLines.push(
          `-- [${f.id}] Cut over ${tblNorm}.${shadowNorm} after application reads/writes ${shadowNorm}`,
          `-- Note: Recreate any indexes referencing ${colSql} on ${shadowSql} CONCURRENTLY before cutting over.`,
          ...(f.wasNotNull
            ? [
                `-- Add NOT VALID check AFTER backfill & dual-write rollout (outside a single tx so ACCESS EXCLUSIVE releases before VALIDATE scans):`,
                `ALTER TABLE ${tblSql} ADD CONSTRAINT ${chkShadow} CHECK (${shadowSql} IS NOT NULL) NOT VALID;`,
                `ALTER TABLE ${tblSql} VALIDATE CONSTRAINT ${chkShadow};`,
                `ALTER TABLE ${tblSql} ALTER COLUMN ${shadowSql} SET NOT NULL;`,
                `ALTER TABLE ${tblSql} DROP CONSTRAINT IF EXISTS ${chkShadow};`,
              ]
            : []),
          `-- Atomic swap so concurrent connections never see a missing column between DROP and RENAME:`,
          `BEGIN;`,
          `SET LOCAL lock_timeout = '2s';`,
          `ALTER TABLE ${tblSql} DROP COLUMN IF EXISTS ${colSql};`,
          `ALTER TABLE ${tblSql} RENAME COLUMN ${shadowSql} TO ${colSql};`,
          `COMMIT;`,
          '',
        );
        contractNeedsAutocommit = true;
        phase3MaxLock = higher(phase3MaxLock, 'ACCESS EXCLUSIVE');
        hasExpandWork = true;
        hasBackfillWork = true;
        hasContractWork = true;
        break;
      }

      case 'PG_LOCK_VOLATILE_DEFAULT_REWRITE': {
        const colType = f.newDataType ?? 'uuid';
        const defExpr = f.defaultExpression ?? 'gen_random_uuid()';
        const chkName = sanitizeLocalIdent(`chk_${tblNorm}_${colNorm}_not_null`);

        expandTxLines.push(
          `-- [${f.id}] Avoid volatile DEFAULT (${defExpr}) full-table rewrite on ${tblNorm}.${colNorm}`,
          ...(f.isSerialType && f.sequenceName
            ? [`CREATE SEQUENCE IF NOT EXISTS ${f.sequenceName};`]
            : []),
          `ALTER TABLE ${tblSql} ADD COLUMN IF NOT EXISTS ${colSql} ${colType};`,
          `ALTER TABLE ${tblSql} ALTER COLUMN ${colSql} SET DEFAULT ${defExpr};`,
          '',
        );
        phase1MaxLock = higher(phase1MaxLock, 'ACCESS EXCLUSIVE');

        backfillBlocks.push(
          buildBackfillLoop(
            tblSql,
            catalog,
            f.tableName,
            `${colSql} = ${defExpr}`,
            `${colSql} IS NULL`,
            `[${f.id}] Backfill ${tblNorm}.${colNorm} using ${defExpr} in 5,000-row batches`,
          ),
          '',
        );

        if (f.hasNotNull || (f.isSerialType && f.sequenceName)) {
          contractTxLines.push(
            `-- [${f.id}] Finalize ${tblNorm}.${colNorm} online after Phase 2 convergence`,
            ...(f.hasNotNull
              ? [
                  `ALTER TABLE ${tblSql} ADD CONSTRAINT ${chkName} CHECK (${colSql} IS NOT NULL) NOT VALID;`,
                  `ALTER TABLE ${tblSql} VALIDATE CONSTRAINT ${chkName};`,
                  `ALTER TABLE ${tblSql} ALTER COLUMN ${colSql} SET NOT NULL;`,
                  `ALTER TABLE ${tblSql} DROP CONSTRAINT IF EXISTS ${chkName};`,
                ]
              : []),
            ...(f.isSerialType && f.sequenceName
              ? [`ALTER SEQUENCE ${f.sequenceName} OWNED BY ${tblSql}.${colSql};`]
              : []),
            '',
          );
          if (f.hasNotNull) contractNeedsAutocommit = true;
          phase3MaxLock = higher(phase3MaxLock, 'ACCESS EXCLUSIVE');
          hasContractWork = true;
        }
        hasExpandWork = true;
        hasBackfillWork = true;
        break;
      }

      case 'PG_LOCK_GENERATED_STORED_REWRITE': {
        const colType = f.newDataType ?? 'text';
        const genExpr = f.generatedExpression!;
        const chkName = sanitizeLocalIdent(`chk_${tblNorm}_${colNorm}_not_null`);
        expandTxLines.push(
          `-- [${f.id}] Expand stored generated column ${tblNorm}.${colNorm} as nullable regular column`,
          `ALTER TABLE ${tblSql} ADD COLUMN IF NOT EXISTS ${colSql} ${colType};`,
          '',
        );
        phase1MaxLock = higher(phase1MaxLock, 'ACCESS EXCLUSIVE');

        backfillBlocks.push(
          buildBackfillLoop(
            tblSql,
            catalog,
            f.tableName,
            `${colSql} = (${genExpr})`,
            `${colSql} IS NULL`,
            `[${f.id}] Populate ${tblNorm}.${colNorm} from expression (${genExpr}) in batches`,
          ),
          '',
        );

        if (f.hasNotNull) {
          contractTxLines.push(
            `-- [${f.id}] Validate NOT NULL online after backfill converges`,
            `ALTER TABLE ${tblSql} ADD CONSTRAINT ${chkName} CHECK (${colSql} IS NOT NULL) NOT VALID;`,
            `ALTER TABLE ${tblSql} VALIDATE CONSTRAINT ${chkName};`,
            `ALTER TABLE ${tblSql} ALTER COLUMN ${colSql} SET NOT NULL;`,
            `ALTER TABLE ${tblSql} DROP CONSTRAINT IF EXISTS ${chkName};`,
            '',
          );
          contractNeedsAutocommit = true;
          phase3MaxLock = higher(phase3MaxLock, 'ACCESS EXCLUSIVE');
          hasContractWork = true;
        }
        hasExpandWork = true;
        hasBackfillWork = true;
        break;
      }

      case 'PG_LOCK_ADD_NOT_NULL_NO_DEFAULT': {
        const colType = f.newDataType ?? 'text';
        const chkName = sanitizeLocalIdent(`chk_${tblNorm}_${colNorm}_not_null`);
        expandTxLines.push(
          `-- [${f.id}] Expand ${tblNorm}.${colNorm} as nullable first (avoid instant failure on populated table)`,
          `ALTER TABLE ${tblSql} ADD COLUMN IF NOT EXISTS ${colSql} ${colType};`,
          '',
        );
        phase1MaxLock = higher(phase1MaxLock, 'ACCESS EXCLUSIVE');

        backfillBlocks.push(
          `-- [${f.id}] ACTION REQUIRED: Deploy writers populating ${tblNorm}.${colNorm} and backfill existing rows (${colType})`,
          `SELECT COUNT(*) AS remaining_nulls FROM ${tblSql} WHERE ${colSql} IS NULL;`,
          '',
        );

        contractTxLines.push(
          `-- [${f.id}] Add NOT VALID check + validate online (SHARE UPDATE EXCLUSIVE) then flip catalog NOT NULL`,
          `ALTER TABLE ${tblSql} ADD CONSTRAINT ${chkName} CHECK (${colSql} IS NOT NULL) NOT VALID;`,
          `ALTER TABLE ${tblSql} VALIDATE CONSTRAINT ${chkName};`,
          `ALTER TABLE ${tblSql} ALTER COLUMN ${colSql} SET NOT NULL;`,
          `ALTER TABLE ${tblSql} DROP CONSTRAINT IF EXISTS ${chkName};`,
          '',
        );
        contractNeedsAutocommit = true;
        phase3MaxLock = higher(phase3MaxLock, 'ACCESS EXCLUSIVE');
        hasExpandWork = true;
        hasBackfillWork = true;
        hasContractWork = true;
        break;
      }

      case 'PG_LOCK_SET_NOT_NULL_SCAN': {
        const chkName = sanitizeLocalIdent(`chk_${tblNorm}_${colNorm}_not_null`);
        expandTxLines.push(
          `-- [${f.id}] Phase 1 prerequisite: deploy application code ensuring ${tblNorm}.${colNorm} is never written as NULL.`,
          `-- NOT VALID CHECK is deferred to Phase 3 so N-1 pod updates and concurrent Phase 2 backfills do not hit 23514 violations.`,
          '',
        );

        // Never auto-overwrite pre-existing NULLs even if a DEFAULT exists (PostgreSQL SET NOT NULL fails with 23502 on existing NULLs!)
        const suggestedExpr = f.defaultExpression
          ? `${f.defaultExpression} /* verify business approval before applying */`
          : '<APPROVED_VALUE>';
        backfillBlocks.push(
          `-- [${f.id}] ACTION REQUIRED: Verify or backfill existing NULL rows in ${tblNorm}.${colNorm} with a business-approved value.`,
          `-- LockSmith intentionally does NOT auto-mutate existing NULL rows because PostgreSQL SET NOT NULL rejects NULLs instead of silently filling them.`,
          `-- Replace ${suggestedExpr} and uncomment to execute in a loop until remaining_nulls = 0:`,
          ...buildBackfillLoop(
            tblSql,
            catalog,
            f.tableName,
            `${colSql} = ${suggestedExpr}`,
            `${colSql} IS NULL`,
            `Keyset/CTID batch template for ${tblNorm}.${colNorm}`,
          )
            .split('\n')
            .map((line) => (line.startsWith('--') ? line : `-- ${line}`)),
          `SELECT COUNT(*) AS remaining_nulls FROM ${tblSql} WHERE ${colSql} IS NULL;`,
          '',
        );

        contractTxLines.push(
          `-- [${f.id}] Add NOT VALID check + validate online under SHARE UPDATE EXCLUSIVE (PG 12+ skips SET NOT NULL scan)`,
          `ALTER TABLE ${tblSql} ADD CONSTRAINT ${chkName} CHECK (${colSql} IS NOT NULL) NOT VALID;`,
          `ALTER TABLE ${tblSql} VALIDATE CONSTRAINT ${chkName};`,
          `ALTER TABLE ${tblSql} ALTER COLUMN ${colSql} SET NOT NULL;`,
          `ALTER TABLE ${tblSql} DROP CONSTRAINT IF EXISTS ${chkName};`,
          '',
        );
        contractNeedsAutocommit = true;
        phase3MaxLock = higher(phase3MaxLock, 'ACCESS EXCLUSIVE');
        hasExpandWork = true;
        hasBackfillWork = true;
        hasContractWork = true;
        break;
      }

      case 'PG_LOCK_FK_WITHOUT_NOT_VALID': {
        const target = f.fkTargetTable ?? 'parent_table';
        const targetCol = f.fkTargetColumn ?? 'id';
        const cname =
          f.constraintName ?? sanitizeLocalIdent(`fk_${tblNorm}_${colNorm}_${target}`);
        const cnameSql = f.constraintSqlName ?? quoteSqlIdent(cname);
        const fkDef =
          f.fkDefinitionSql ??
          `FOREIGN KEY (${colSql}) REFERENCES ${quoteSqlIdent(target)}(${quoteSqlIdent(targetCol)})`;

        expandTxLines.push(
          `-- [${f.id}] Register foreign key NOT VALID (preserves composite keys & ON DELETE/DEFERRABLE options without table scan)`,
          `ALTER TABLE ${tblSql} ADD CONSTRAINT ${cnameSql} ${fkDef} NOT VALID;`,
          '',
        );
        phase1MaxLock = higher(phase1MaxLock, 'SHARE ROW EXCLUSIVE');

        contractTxLines.push(
          `-- [${f.id}] Validate FK ${cname} online using SHARE UPDATE EXCLUSIVE`,
          `ALTER TABLE ${tblSql} VALIDATE CONSTRAINT ${cnameSql};`,
          '',
        );
        phase3MaxLock = higher(phase3MaxLock, 'SHARE UPDATE EXCLUSIVE');
        hasExpandWork = true;
        hasContractWork = true;
        break;
      }

      case 'PG_LOCK_CHECK_WITHOUT_NOT_VALID': {
        const cname = f.constraintName ?? sanitizeLocalIdent(`chk_${tblNorm}_rule`);
        const cnameSql = f.constraintSqlName ?? quoteSqlIdent(cname);
        const expr = f.checkExpression || 'TRUE';
        expandTxLines.push(
          `-- [${f.id}] Add CHECK constraint NOT VALID without scanning ${tblNorm}`,
          `ALTER TABLE ${tblSql} ADD CONSTRAINT ${cnameSql} CHECK (${expr}) NOT VALID;`,
          '',
        );
        phase1MaxLock = higher(phase1MaxLock, 'ACCESS EXCLUSIVE');

        contractTxLines.push(
          `-- [${f.id}] Validate CHECK constraint ${cname} online`,
          `ALTER TABLE ${tblSql} VALIDATE CONSTRAINT ${cnameSql};`,
          '',
        );
        phase3MaxLock = higher(phase3MaxLock, 'SHARE UPDATE EXCLUSIVE');
        hasExpandWork = true;
        hasContractWork = true;
        break;
      }

      case 'PG_LOCK_INDEX_NOT_CONCURRENT': {
        if (f.indexName && f.tableName) {
          const uniq = f.indexUnique ? 'UNIQUE ' : '';
          const idxSql = f.indexSqlName ?? quoteSqlIdent(f.indexName);
          const usingClause = f.indexMethod ? ` USING ${f.indexMethod}` : '';
          const cols = f.indexColumns || 'id';
          const includeClause = f.indexInclude ? ` INCLUDE (${f.indexInclude})` : '';
          const nullsClause = f.indexNullsNotDistinct ? ' NULLS NOT DISTINCT' : '';
          const whereClause = f.indexWhere ? ` WHERE ${f.indexWhere}` : '';
          expandNonTxLines.push(
            `-- [${f.id}] Non-transactional online index build (SHARE UPDATE EXCLUSIVE, zero write blocking)`,
            `CREATE ${uniq}INDEX CONCURRENTLY IF NOT EXISTS ${idxSql} ON ${tblSql}${usingClause} (${cols})${includeClause}${nullsClause}${whereClause};`,
          );
          phase1MaxLock = higher(phase1MaxLock, 'SHARE UPDATE EXCLUSIVE');
          hasExpandWork = true;
        }
        break;
      }

      case 'PG_LOCK_CONCURRENT_IN_TX': {
        if (f.concurrentStmtKind === 'CREATE_INDEX' && f.indexName && f.tableName) {
          const uniq = f.indexUnique ? 'UNIQUE ' : '';
          const idxSql = f.indexSqlName ?? quoteSqlIdent(f.indexName);
          const usingClause = f.indexMethod ? ` USING ${f.indexMethod}` : '';
          const cols = f.indexColumns || 'id';
          const includeClause = f.indexInclude ? ` INCLUDE (${f.indexInclude})` : '';
          const nullsClause = f.indexNullsNotDistinct ? ' NULLS NOT DISTINCT' : '';
          const whereClause = f.indexWhere ? ` WHERE ${f.indexWhere}` : '';
          expandNonTxLines.push(
            `-- [${f.id}] Moved outside BEGIN...COMMIT transaction block`,
            `CREATE ${uniq}INDEX CONCURRENTLY IF NOT EXISTS ${idxSql} ON ${tblSql}${usingClause} (${cols})${includeClause}${nullsClause}${whereClause};`,
          );
          phase1MaxLock = higher(phase1MaxLock, 'SHARE UPDATE EXCLUSIVE');
          hasExpandWork = true;
        } else if (f.concurrentStmtKind === 'DROP_INDEX') {
          const idxSql = f.indexSqlName ?? quoteSqlIdent(f.indexName ?? 'idx');
          contractNonTxLines.push(
            `-- [${f.id}] Moved DROP INDEX CONCURRENTLY outside transaction block`,
            `DROP INDEX CONCURRENTLY IF EXISTS ${idxSql};`,
          );
          phase3MaxLock = higher(phase3MaxLock, 'SHARE UPDATE EXCLUSIVE');
          hasContractWork = true;
        } else if (f.concurrentStmtKind === 'REINDEX' || f.concurrentStmtKind === 'DETACH_PARTITION') {
          contractNonTxLines.push(
            `-- [${f.id}] Moved CONCURRENTLY command outside BEGIN...COMMIT transaction block`,
            `${f.sqlSnippet.replace(/;?\s*$/, '')};`,
          );
          phase3MaxLock = higher(phase3MaxLock, 'SHARE UPDATE EXCLUSIVE');
          hasContractWork = true;
        }
        break;
      }

      case 'PG_LOCK_UNIQUE_WITHOUT_USING_INDEX':
      case 'PG_LOCK_UNIQUE_IMPLICIT_INDEX': {
        const cols = f.indexColumns || colSql;
        const isPrimary = /\bPRIMARY\s+KEY\b/i.test(f.sqlSnippet);
        const cname = f.constraintName ?? sanitizeLocalIdent(`${isPrimary ? 'pk' : 'uq'}_${tblNorm}_${cols}`);
        const cnameSql = f.constraintSqlName ?? quoteSqlIdent(cname);
        const idxName = sanitizeLocalIdent(`${cname}_idx`);
        const nullsClause = f.indexNullsNotDistinct ? ' NULLS NOT DISTINCT' : '';
        expandNonTxLines.push(
          `-- [${f.id}] Build backing unique index concurrently outside transaction block`,
          `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${idxName} ON ${tblSql} (${cols})${nullsClause};`,
        );
        phase1MaxLock = higher(phase1MaxLock, 'SHARE UPDATE EXCLUSIVE');

        contractTxLines.push(
          `-- [${f.id}] Attach concurrently built index as ${isPrimary ? 'PRIMARY KEY' : 'UNIQUE'} constraint in milliseconds`,
          `ALTER TABLE ${tblSql} ADD CONSTRAINT ${cnameSql} ${isPrimary ? 'PRIMARY KEY' : 'UNIQUE'} USING INDEX ${idxName};`,
          '',
        );
        phase3MaxLock = higher(phase3MaxLock, 'ACCESS EXCLUSIVE');
        hasExpandWork = true;
        hasContractWork = true;
        break;
      }

      case 'PG_LOCK_DROP_INDEX_NOT_CONCURRENT': {
        const idxSql = f.indexSqlName ?? quoteSqlIdent(f.indexName ?? 'legacy_idx');
        contractNonTxLines.push(
          `-- [${f.id}] Drop index concurrently outside transaction block`,
          `DROP INDEX CONCURRENTLY IF EXISTS ${idxSql};`,
        );
        phase3MaxLock = higher(phase3MaxLock, 'SHARE UPDATE EXCLUSIVE');
        hasContractWork = true;
        break;
      }

      case 'PG_ROLLING_DEPLOY_DROP_COLUMN': {
        if (f.dropIfExists) {
          expandTxLines.push(
            `-- [${f.id}] Defer DROP COLUMN IF EXISTS ${tblNorm}.${colNorm} until Phase 3 (skip DROP NOT NULL in Phase 1 in case column is absent)`,
            '',
          );
        } else {
          expandTxLines.push(
            `-- [${f.id}] Defer DROP COLUMN ${tblNorm}.${colNorm} until Phase 3 so N-1 pods keep running`,
            `ALTER TABLE ${tblSql} ALTER COLUMN ${colSql} DROP NOT NULL;`,
            '',
          );
          phase1MaxLock = higher(phase1MaxLock, 'ACCESS EXCLUSIVE');
        }

        contractTxLines.push(
          `-- [${f.id}] Drop ${tblNorm}.${colNorm} ONLY after 100% of app pods stop selecting or writing it`,
          `ALTER TABLE ${tblSql} DROP COLUMN IF EXISTS ${colSql}${f.dropCascade ? ' CASCADE' : ''};`,
          '',
        );
        phase3MaxLock = higher(phase3MaxLock, 'ACCESS EXCLUSIVE');
        hasExpandWork = true;
        hasContractWork = true;
        break;
      }

      case 'PG_ROLLING_DEPLOY_RENAME': {
        const newColSql = f.newDataType ?? quoteSqlIdent(`${colNorm}_new`);
        const newColNorm = newColSql.replace(/^"+|"+$/g, '').toLowerCase();
        const colType = getTable(catalog, tblNorm)?.columns[colNorm]?.dataType ?? 'text';
        const chkRename = sanitizeLocalIdent(`chk_${tblNorm}_${newColNorm}_not_null`);
        expandTxLines.push(
          `-- [${f.id}] Expand for rename ${tblNorm}.${colNorm} -> ${newColSql} without breaking N-1 pods`,
          `ALTER TABLE ${tblSql} ADD COLUMN IF NOT EXISTS ${newColSql} ${colType};`,
          ...(f.defaultExpression
            ? [
                `-- Preserve original column default on renamed column for new writes`,
                `ALTER TABLE ${tblSql} ALTER COLUMN ${newColSql} SET DEFAULT ${f.defaultExpression};`,
              ]
            : []),
          '',
        );
        phase1MaxLock = higher(phase1MaxLock, 'ACCESS EXCLUSIVE');

        backfillBlocks.push(
          buildBackfillLoop(
            tblSql,
            catalog,
            f.tableName,
            `${newColSql} = ${colSql}`,
            `${newColSql} IS NULL AND ${colSql} IS NOT NULL`,
            `[${f.id}] Backfill ${tblNorm}.${newColSql} from ${colNorm} while app dual-writes`,
          ),
          '',
        );

        contractTxLines.push(
          `-- [${f.id}] Finalize rename ${tblNorm}.${colNorm} -> ${newColSql} after verifying 0 remaining NULLs and switching reads`,
          `-- Note: Recreate any indexes referencing ${colSql} on ${newColSql} CONCURRENTLY before dropping ${colSql}.`,
          ...(f.wasNotNull
            ? [
                `ALTER TABLE ${tblSql} ADD CONSTRAINT ${chkRename} CHECK (${newColSql} IS NOT NULL) NOT VALID;`,
                `ALTER TABLE ${tblSql} VALIDATE CONSTRAINT ${chkRename};`,
                `ALTER TABLE ${tblSql} ALTER COLUMN ${newColSql} SET NOT NULL;`,
                `ALTER TABLE ${tblSql} DROP CONSTRAINT IF EXISTS ${chkRename};`,
              ]
            : []),
          `ALTER TABLE ${tblSql} DROP COLUMN IF EXISTS ${colSql};`,
          '',
        );
        if (f.wasNotNull) contractNeedsAutocommit = true;
        phase3MaxLock = higher(phase3MaxLock, 'ACCESS EXCLUSIVE');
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
        phase3MaxLock = higher(phase3MaxLock, 'SHARE UPDATE EXCLUSIVE');
        hasContractWork = true;
        break;
      }

      case 'PG_LOCK_REINDEX_NOT_CONCURRENT': {
        contractNonTxLines.push(
          `-- [${f.id}] Use CONCURRENTLY outside a transaction block`,
          f.sqlSnippet.replace(
            /\bREINDEX\s+(TABLE|INDEX|SCHEMA|DATABASE)\b/i,
            'REINDEX $1 CONCURRENTLY',
          ) + ';',
        );
        phase3MaxLock = higher(phase3MaxLock, 'SHARE UPDATE EXCLUSIVE');
        hasContractWork = true;
        break;
      }

      default:
        break;
    }
  }

  passthroughDdl.filter((pt) => pt.afterExpand).forEach(preserve);

  if (!hasExpandWork && !hasContractWork) {
    expandTxLines.push(
      `-- Original migration already uses online-safe DDL or only needs timeout guardrails.`,
      migrationSql.trim(),
    );
  }
  if (expandNonTxLines.length > 0) {
    expandTxLines.push(
      `-- =========================================================================`,
      `-- NON-TRANSACTIONAL SECTION (execute outside BEGIN/COMMIT, e.g. runInTransaction=false)`,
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

  if (settings.after.length > 0) {
    for (const lines of [expandTxLines, backfillBlocks, contractTxLines]) {
      if (lines[lines.length - 1] !== '') lines.push('');
      lines.push(...settings.after);
    }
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
      lockLevel: phase1MaxLock === 'NONE' ? 'SHARE UPDATE EXCLUSIVE' : phase1MaxLock,
      runInTransaction: expandNonTxLines.length === 0,
      deployOrderNote: 'Run BEFORE deploying application release N.',
      sql: expandTxLines.join('\n').trim() + '\n',
    },
    {
      phaseNumber: 2,
      filename: '02_backfill_batched.sql',
      title: 'Phase 2: Keyset/CTID Batched Backfill & Dual-Write',
      subtaskSummary: `[LockSmith Phase 2/3] Batched backfill (${lockedList})`,
      subtaskDescription:
        'Deploy dual-writing application code, then execute 5,000-row batched backfill iterations with FOR UPDATE SKIP LOCKED until convergence count returns 0.',
      lockLevel: 'ROW EXCLUSIVE',
      runInTransaction: false,
      deployOrderNote: 'Run repeatedly AFTER deploying dual-write application release N until 0 rows remain.',
      sql: backfillBlocks.join('\n').trim() + '\n',
    },
    {
      phaseNumber: 3,
      filename: '03_contract.sql',
      title: 'Phase 3: Online Validation & Contract Cleanup',
      subtaskSummary: `[LockSmith Phase 3/3] Validate constraints and contract (${lockedList})`,
      subtaskDescription:
        'Validate NOT VALID constraints under SHARE UPDATE EXCLUSIVE (non-blocking), flip metadata-only NOT NULL flags, and remove legacy columns or indexes after all N-1 pods terminate.',
      lockLevel: phase3MaxLock === 'NONE' ? 'SHARE UPDATE EXCLUSIVE' : phase3MaxLock,
      runInTransaction: contractNonTxLines.length === 0 && !contractNeedsAutocommit,
      deployOrderNote: 'Run ONLY AFTER 100% of N-1 application pods are retired and Phase 2 convergence is 0.',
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

  const applicable =
    findings.some((f) => f.autoRewritable) && !hasNonRewritableBlocking;

  const summary = hasNonRewritableBlocking
    ? 'Migration contains statements that cannot be automatically rewritten into zero-downtime phases; review flagged findings and use Option B or Option C.'
    : applicable
      ? `Synthesized 3-phase Expand-Contract plan eliminating sustained blocking locks across ${lockedList}${cascadeGraph.cascadedTables.length > 0 ? ` and ${cascadeGraph.cascadedTables.length} FK-cascaded table(s)` : ''}.`
      : 'Migration requires only timeout guardrails or is already online-safe.';

  return {
    applicable,
    manualReviewRequired: hasNonRewritableBlocking,
    summary,
    phases,
    guardedWrapperSql,
    waiverTemplate: buildWaiverTemplate(pgVersion, verdict, findings, cascadeGraph),
  };
}

function buildWaiverTemplate(
  pgVersion: PgVersion,
  verdict: Verdict,
  findings: Finding[],
  cascadeGraph: CascadeGraph,
): string {
  return [
    `DBA Maintenance-Window Waiver Record`,
    `- Target PostgreSQL Version: ${pgVersion}`,
    `- Verdict: ${verdict} (${findings.length} finding(s), ${cascadeGraph.directlyLockedTables.length} direct table(s), ${cascadeGraph.cascadedTables.length} FK-cascaded table(s))`,
    `- Directly Locked Tables: ${cascadeGraph.directlyLockedTables.join(', ') || 'none'}`,
    `- Cascaded Tables: ${cascadeGraph.cascadedTables.join(', ') || 'none'}`,
    `- Maintenance Window Approved: [Specify UTC start/end window]`,
    `- Connection Pool Drain / Read-Only Mode Confirmed: [Yes/No]`,
    `- Rollback Plan Verified: [Specify snapshot or down-migration]`,
  ].join('\n');
}
