import { buildCascadeGraph } from './cascade.js';
import { synthesizeExpandContractPlan } from './rewriter.js';
import {
  addForeignKey,
  buildSchemaCatalog,
  dropCheckConstraintFromTable,
  ensureTable,
  extractCheckNotNullColumn,
  findIndexTable,
  getColumn,
  getTable,
  markCheckConstraintValidated,
  recordIndex,
} from './schema.js';
import {
  formatTokenIdent,
  normalizeIdentifier,
  readQualifiedName,
  sanitizeLocalIdent,
  splitTopLevelCommas,
  tokenizeSqlWithDiagnostics,
  tokensToSql,
} from './tokenizer.js';
import {
  LOCK_RANK,
  type AuditOptions,
  type AuditReport,
  type BlockedOperations,
  type Finding,
  type LockLevel,
  type PassthroughDdl,
  type PgVersion,
  type SchemaCatalog,
  type SessionSettings,
  type Token,
  type Verdict,
} from './types.js';

export { LOCK_RANK };

export function blockedOpsForLock(lock: LockLevel): BlockedOperations {
  switch (lock) {
    case 'ACCESS EXCLUSIVE':
      return {
        reads: true,
        writes: true,
        ddl: true,
        vacuum: true,
        lockQueueAmplification: true,
      };
    case 'EXCLUSIVE':
    case 'SHARE ROW EXCLUSIVE':
    case 'SHARE':
      return {
        reads: false,
        writes: true,
        ddl: true,
        vacuum: true,
        lockQueueAmplification: true,
      };
    case 'SHARE UPDATE EXCLUSIVE':
      return {
        reads: false,
        writes: false,
        ddl: true,
        vacuum: true,
        lockQueueAmplification: false,
      };
    default:
      return {
        reads: false,
        writes: false,
        ddl: false,
        vacuum: false,
        lockQueueAmplification: false,
      };
  }
}

export function higherLock(a: LockLevel, b: LockLevel): LockLevel {
  return LOCK_RANK[a] >= LOCK_RANK[b] ? a : b;
}

const KNOWN_VOLATILE_FUNCTIONS = new Set([
  'GEN_RANDOM_UUID',
  'UUID_GENERATE_V4',
  'UUID_GENERATE_V1',
  'UUID_GENERATE_V1MC',
  'RANDOM',
  'CLOCK_TIMESTAMP',
  'TIMEOFDAY',
  'NEXTVAL',
  'CURRVAL',
  'SETVAL',
  'TXID_CURRENT',
  'PG_CURRENT_XACT_ID',
]);

const KNOWN_SAFE_DEFAULT_FUNCTIONS = new Set([
  'NOW',
  'CURRENT_TIMESTAMP',
  'CURRENT_DATE',
  'CURRENT_TIME',
  'LOCALTIME',
  'LOCALTIMESTAMP',
  'STATEMENT_TIMESTAMP',
  'TRANSACTION_TIMESTAMP',
  'COALESCE',
  'NULLIF',
  'LOWER',
  'UPPER',
  'BTRIM',
  'LTRIM',
  'RTRIM',
  'TRIM',
  'SUBSTR',
  'SUBSTRING',
  'CONCAT',
  'CONCAT_WS',
  'TO_TIMESTAMP',
  'TO_DATE',
  'MAKE_DATE',
  'MAKE_TIMESTAMP',
  'MAKE_TIMESTAMPTZ',
  'JSONB_BUILD_OBJECT',
  'JSON_BUILD_OBJECT',
  'JSONB_BUILD_ARRAY',
  'JSON_BUILD_ARRAY',
  'ARRAY',
  'CAST',
  'GREATEST',
  'LEAST',
  'ABS',
  'ROUND',
  'FLOOR',
  'CEIL',
  'CEILING',
  'EXTRACT',
  'DATE_TRUNC',
]);

/** Built-in functions that a plain SELECT may call. Any other one could run SQL that isn't in the file. */
const KNOWN_SELECT_FUNCTIONS = new Set([
  ...KNOWN_VOLATILE_FUNCTIONS,
  ...KNOWN_SAFE_DEFAULT_FUNCTIONS,
  ...`SET_CONFIG CURRENT_SETTING LASTVAL VERSION CURRENT_DATABASE CURRENT_SCHEMA CURRENT_SCHEMAS FORMAT
  QUOTE_IDENT QUOTE_LITERAL TO_CHAR TO_NUMBER TO_REGCLASS TO_JSON TO_JSONB ROW_TO_JSON LENGTH CHAR_LENGTH
  OCTET_LENGTH POSITION OVERLAY REPLACE TRANSLATE REVERSE REPEAT INITCAP REGEXP_REPLACE REGEXP_MATCH
  REGEXP_MATCHES SPLIT_PART LEFT RIGHT LPAD RPAD MD5 ENCODE DECODE COUNT SUM AVG MIN MAX BOOL_AND BOOL_OR
  EVERY ARRAY_AGG STRING_AGG JSON_AGG JSONB_AGG JSON_OBJECT_AGG JSONB_OBJECT_AGG JSONB_SET UNNEST CARDINALITY
  ARRAY_LENGTH GENERATE_SERIES ROW_NUMBER RANK DENSE_RANK NTILE LAG LEAD FIRST_VALUE LAST_VALUE AGE DATE_PART
  MOD POWER SQRT SIGN TRUNC OBJ_DESCRIPTION COL_DESCRIPTION HAS_TABLE_PRIVILEGE HASHTEXT`.split(/\s+/),
]);

/** Words that can stand before a bracket without being a function call. */
const NOT_A_CALL = new Set(
  `IN EXISTS ANY ALL SOME VALUES AND OR NOT AS ON USING WHERE HAVING SELECT FROM JOIN BY OVER FILTER GROUP WHEN
  THEN ELSE CASE UNION EXCEPT INTERSECT LATERAL ROW ROWS LIMIT OFFSET DISTINCT BETWEEN LIKE ILIKE IS TO SETS CUBE
  ROLLUP GROUPING BERNOULLI SYSTEM MATERIALIZED RETURNING SET`.split(/\s+/),
);

/**
 * Finds a call to a function that isn't built in or defined in this file.
 * LockSmith can't see what that function does or which tables it locks.
 */
function findOutsideCall(tokens: Token[], checkedRoutines: Set<string>): string | null {
  for (let i = 1; i < tokens.length - 1; i++) {
    const tok = tokens[i];
    const prev = tokens[i - 1];
    if (tokens[i + 1].value !== '(' || (tok.type !== 'word' && tok.type !== 'quoted_ident')) continue;
    if (tok.type === 'word' && NOT_A_CALL.has(tok.upper)) continue;
    // Casts such as ::numeric(10, 2) and aliases such as AS t(a, b)
    if (prev.value === '::' || prev.value === ')' || prev.upper === 'AS') continue;
    // WITH recent (id) AS (...)
    const close = findMatchingParen(tokens, i + 1);
    if (tokens[close + 1]?.upper === 'AS' && /^(\(|NOT|MATERIALIZED)$/.test(tokens[close + 2]?.upper ?? '')) continue;

    const schema = prev.value === '.' ? tokens[i - 2] : undefined;
    const builtIn =
      (!schema || schema.upper === 'PG_CATALOG') &&
      (KNOWN_SELECT_FUNCTIONS.has(tok.upper) || tok.upper.startsWith('PG_'));
    if (!builtIn && !checkedRoutines.has(normalizeIdentifier(tok.value))) {
      return schema ? `${schema.value}.${tok.value}` : tok.value;
    }
  }
  return null;
}

/** psql commands that don't run any SQL. */
const HARMLESS_PSQL = new Set(
  '\\SET \\UNSET \\ECHO \\QECHO \\WARN \\TIMING \\PSET \\ENCODING \\X \\T \\A \\CONNINFO \\RESTRICT \\UNRESTRICT'.split(' '),
);

/** Statements that never hold up reads or writes. Whatever isn't known goes to a person. */
const HARMLESS_STATEMENTS = new Set(
  'SELECT VALUES WITH CALL SHOW ANALYZE VACUUM COMMENT GRANT REVOKE COPY MERGE NOTIFY CHECKPOINT'.split(' '),
);

/** Settings that decide which table a name like "orders" points to, or who owns the change. */
const PICKS_TABLES = new Set(['SEARCH_PATH', 'SCHEMA', 'ROLE', 'AUTHORIZATION', 'ALL']);

/** Reads SET, RESET and SELECT set_config(...), apart from the timeouts and transaction modes. */
function readSetting(tokens: Token[]): { picksTables: boolean } | null {
  if (tokens[0]?.upper === 'SELECT') {
    const call = tokens.findIndex((t, i) => t.upper === 'SET_CONFIG' && tokens[i + 1]?.value === '(');
    if (call === -1) return null;
    return { picksTables: /search_path|role|session_authorization/i.test(tokens[call + 2]?.value ?? '') };
  }
  if (tokens[0]?.upper !== 'SET' && tokens[0]?.upper !== 'RESET') return null;
  const name = tokens.slice(1).find((t) => t.upper !== 'LOCAL' && t.upper !== 'SESSION')?.upper ?? '';
  if (['LOCK_TIMEOUT', 'STATEMENT_TIMEOUT', 'TRANSACTION', 'CONSTRAINTS', 'CHARACTERISTICS'].includes(name)) return null;
  return { picksTables: PICKS_TABLES.has(name) };
}

type DefaultVolatility = 'safe' | 'volatile' | 'unknown_function';

/**
 * Inspects AST tokens (ignoring string literals!) to classify DEFAULT expression
 * volatility accurately in PostgreSQL 14-17.
 */
function classifyDefaultVolatility(exprTokens: Token[]): {
  volatility: DefaultVolatility;
  funcName?: string;
} {
  for (let i = 0; i < exprTokens.length - 1; i++) {
    const tok = exprTokens[i];
    const next = exprTokens[i + 1];
    // Only inspect unquoted/quoted function calls, NEVER string literals!
    if ((tok.type === 'word' || tok.type === 'quoted_ident') && next.value === '(') {
      const fn = tok.upper;
      // Skip type casts like numeric(10, 2) or varchar(50)
      if (['NUMERIC', 'DECIMAL', 'VARCHAR', 'CHAR', 'CHARACTER', 'BIT', 'TIME', 'TIMESTAMP', 'INTERVAL'].includes(fn)) {
        continue;
      }
      if (KNOWN_VOLATILE_FUNCTIONS.has(fn)) {
        return { volatility: 'volatile', funcName: tok.value };
      }
      if (!KNOWN_SAFE_DEFAULT_FUNCTIONS.has(fn)) {
        return { volatility: 'unknown_function', funcName: tok.value };
      }
    }
  }
  return { volatility: 'safe' };
}

interface ParsedTypeInfo {
  base: string;
  length?: number;
  precision?: number;
  scale?: number;
}

function parsePgType(rawType: string): ParsedTypeInfo {
  const clean = rawType.trim().toLowerCase().replace(/\s+/g, ' ');
  const varcharMatch = /^(character varying|varchar)\s*(?:\(\s*(\d+)\s*\))?$/.exec(clean);
  if (varcharMatch) {
    return {
      base: 'varchar',
      length: varcharMatch[2] ? Number(varcharMatch[2]) : undefined,
    };
  }
  const numericMatch = /^(numeric|decimal)\s*(?:\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\))?$/.exec(clean);
  if (numericMatch) {
    return {
      base: 'numeric',
      precision: numericMatch[2] ? Number(numericMatch[2]) : undefined,
      scale: numericMatch[3] ? Number(numericMatch[3]) : numericMatch[2] ? 0 : undefined,
    };
  }
  if (clean === 'text') return { base: 'text' };
  if (clean === 'int' || clean === 'int4' || clean === 'integer') return { base: 'integer' };
  if (clean === 'bigint' || clean === 'int8') return { base: 'bigint' };
  if (clean === 'smallint' || clean === 'int2') return { base: 'smallint' };
  if (clean === 'timestamp' || clean === 'timestamp without time zone') {
    return { base: 'timestamp' };
  }
  if (clean === 'timestamptz' || clean === 'timestamp with time zone') {
    return { base: 'timestamptz' };
  }
  return { base: clean };
}

function isBinaryCoercibleWidening(
  oldTypeRaw: string | undefined,
  newTypeRaw: string,
  hasUsingClause: boolean,
): boolean {
  if (hasUsingClause || !oldTypeRaw) return false;
  const oldT = parsePgType(oldTypeRaw);
  const newT = parsePgType(newTypeRaw);

  if (oldT.base === newT.base && oldT.base === 'varchar') {
    if (newT.length === undefined) return true;
    if (oldT.length !== undefined && newT.length >= oldT.length) return true;
    return false;
  }
  if (oldT.base === 'varchar' && newT.base === 'text') return true;
  if (oldT.base === 'text' && newT.base === 'varchar' && newT.length === undefined) return true;
  if (oldT.base === 'numeric' && newT.base === 'numeric') {
    if (newT.precision === undefined) return true;
    if (
      oldT.precision !== undefined &&
      oldT.scale === newT.scale &&
      newT.precision >= oldT.precision
    ) {
      return true;
    }
  }
  if (
    oldT.base === newT.base &&
    oldT.length === newT.length &&
    oldT.precision === newT.precision &&
    oldT.scale === newT.scale
  ) {
    return true;
  }
  return false;
}

function findMatchingParen(tokens: Token[], openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    if (tokens[i].value === '(') depth++;
    else if (tokens[i].value === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

function parseTimeoutSetting(tokens: Token[]): { isLocal: boolean; isPositive: boolean } {
  const isLocal = tokens.some((t) => t.upper === 'LOCAL');
  const valTokens = tokens.filter(
    (t) =>
      t.upper !== 'SET' &&
      t.upper !== 'LOCAL' &&
      t.upper !== 'SESSION' &&
      t.upper !== 'LOCK_TIMEOUT' &&
      t.upper !== 'STATEMENT_TIMEOUT' &&
      t.upper !== 'TO' &&
      t.value !== '=',
  );
  if (valTokens.length === 0) return { isLocal, isPositive: false };
  const raw = valTokens[0].value.replace(/^'+|'+$/g, '').trim().toLowerCase();
  if (raw === '0' || raw === '0ms' || raw === '0s' || raw === 'default') {
    return { isLocal, isPositive: false };
  }
  return { isLocal, isPositive: /^\d+/.test(raw) && !/^0+(?:ms|s|min|h|d)?$/.test(raw) };
}

function containsDynamicOrDdlInBody(body: string): boolean {
  return /\b(EXECUTE|ALTER\s+TABLE|DROP\s+TABLE|DROP\s+INDEX|CREATE\s+(?:UNIQUE\s+)?INDEX|TRUNCATE|VACUUM\s+FULL|CLUSTER|REINDEX|LOCK\s+TABLE)\b/i.test(
    body,
  );
}

export function analyzeMigration(
  migrationSql: string,
  options: AuditOptions = {},
  internalPass = false,
): AuditReport {
  const pgVersion: PgVersion = options.pgVersion ?? 16;
  const sourceName = options.sourceName ?? 'migration.sql';
  // Chronological catalog: initialize strictly from schemaSql (not future migration lines!)
  const catalog: SchemaCatalog = buildSchemaCatalog(options.schemaSql, '');
  const { statements, lexicalIssues } = tokenizeSqlWithDiagnostics(migrationSql);

  const findings: Finding[] = [];
  const passthroughDdl: PassthroughDdl[] = [];
  let findingSeq = 1;
  const nextId = () => `F-${String(findingSeq++).padStart(3, '0')}`;

  let inTransaction = false;
  let hasTransactionBlock = false;
  let sessionLockTimeout = false;
  let localLockTimeout: boolean | null = null;
  let preTxSessionLockTimeout = false;
  let sessionStmtTimeout = false;
  let localStmtTimeout: boolean | null = null;
  let preTxSessionStmtTimeout = false;
  let sawDdlInCurrentTx = false;
  let everHadLockTimeout = false;
  let everHadStmtTimeout = false;
  const settings: SessionSettings = { before: [], after: [] };
  const checkedRoutines = new Set<string>();
  let sawStatement = false;
  let switchedAtLine: number | null = null;

  const isLockTimeoutActive = (): boolean =>
    localLockTimeout !== null ? localLockTimeout : sessionLockTimeout;

  let highestLock: LockLevel = 'NONE';
  let sawHighRiskLockWithoutTimeout = false;
  let firstUnprotectedLockLine = 1;

  const pushFinding = (finding: Omit<Finding, 'id' | 'blockedOperations'>) => {
    highestLock = higherLock(highestLock, finding.lockLevel);
    if (
      !isLockTimeoutActive() &&
      LOCK_RANK[finding.lockLevel] >= LOCK_RANK['SHARE ROW EXCLUSIVE'] &&
      finding.ruleCode !== 'PG_MISSING_LOCK_TIMEOUT' &&
      finding.ruleCode !== 'PG_SYNTAX_UNTERMINATED_TOKEN'
    ) {
      if (!sawHighRiskLockWithoutTimeout) {
        firstUnprotectedLockLine = finding.lineStart;
      }
      sawHighRiskLockWithoutTimeout = true;
    }
    findings.push({
      ...finding,
      id: nextId(),
      blockedOperations: blockedOpsForLock(finding.lockLevel),
    });
  };

  // Fail closed on lexical errors (unterminated /* comments, strings, dollar quotes)
  for (const lex of lexicalIssues) {
    pushFinding({
      ruleCode: 'PG_SYNTAX_UNTERMINATED_TOKEN',
      title: `Lexical syntax error at line ${lex.line}: ${lex.kind}`,
      severity: 'CRITICAL',
      lockLevel: 'NONE',
      tableName: null,
      secondaryTables: [],
      lineStart: lex.line,
      lineEnd: lex.line,
      sqlSnippet: lex.message,
      tableRewrite: false,
      fullTableScan: false,
      rollingDeployBreak: false,
      requiresManualDbaReview: true,
      autoRewritable: false,
      explanation: `${lex.message} PostgreSQL rejects unterminated comments, strings, or quoted identifiers with SQLSTATE 42601.`,
      recommendation: 'Fix the unterminated SQL syntax before deploying or re-auditing.',
      pgVersionNotes: `PostgreSQL ${pgVersion} rejects this migration at parse time (SQLSTATE 42601).`,
    });
  }

  for (const stmt of statements) {
    const tokens = stmt.tokens;
    const t0 = tokens[0]?.upper ?? '';
    const t1 = tokens[1]?.upper ?? '';
    const t2 = tokens[2]?.upper ?? '';

    // 0. psql commands that only change how psql itself behaves
    if (HARMLESS_PSQL.has(t0) && !stmt.rawSql.includes('\\', 1)) continue;

    const setting = readSetting(tokens);
    if (setting) {
      const isSwitch = setting.picksTables && sawStatement;
      if (isSwitch) switchedAtLine ??= stmt.lineStart;
      const sql = `${stmt.rawSql.replace(/;?\s*$/, '').replace(/^SET\s+LOCAL\s+/i, 'SET ')};`;
      (isSwitch || t0 === 'RESET' ? settings.after : settings.before).push(sql);
      if (t0 === 'SELECT') continue;
    }

    // 1. Transaction control (handle SAVEPOINT + ROLLBACK reverting session SETs!)
    if (t0 === 'BEGIN' || (t0 === 'START' && t1 === 'TRANSACTION')) {
      inTransaction = true;
      hasTransactionBlock = true;
      preTxSessionLockTimeout = sessionLockTimeout;
      preTxSessionStmtTimeout = sessionStmtTimeout;
      sawDdlInCurrentTx = false;
      continue;
    }
    if (t0 === 'SAVEPOINT' || (t0 === 'RELEASE' && t1 === 'SAVEPOINT')) {
      continue;
    }
    if ((t0 === 'ROLLBACK' || t0 === 'ABORT') && t1 === 'TO') {
      // ROLLBACK TO [SAVEPOINT] stays inside the open transaction, and fails closed if DDL preceded it
      if (sawDdlInCurrentTx) {
        pushFinding({
          ruleCode: 'PG_TX_SAVEPOINT_ROLLBACK',
          title: 'ROLLBACK TO SAVEPOINT reverts preceding transactional DDL',
          severity: 'HIGH',
          lockLevel: 'NONE',
          tableName: null,
          secondaryTables: [],
          lineStart: stmt.lineStart,
          lineEnd: stmt.lineEnd,
          sqlSnippet: stmt.rawSql,
          tableRewrite: false,
          fullTableScan: false,
          rollingDeployBreak: false,
          requiresManualDbaReview: true,
          autoRewritable: false,
          explanation:
            'This script rolls back to a savepoint after executing DDL. Splitting into separate Expand-Contract phases could commit statements the savepoint rollback discards.',
          recommendation:
            'Remove rolled-back savepoint branches before synthesizing Expand-Contract phases, or run manually.',
          pgVersionNotes: `PostgreSQL ${pgVersion} discards DDL executed after the named savepoint while keeping the enclosing transaction open.`,
        });
      }
      continue;
    }
    if (t0 === 'COMMIT' || t0 === 'END') {
      inTransaction = false;
      localLockTimeout = null;
      localStmtTimeout = null;
      sawDdlInCurrentTx = false;
      continue;
    }
    if (t0 === 'ROLLBACK' || t0 === 'ABORT') {
      if (inTransaction) {
        // PostgreSQL reverts session SET calls executed inside a rolled-back transaction!
        sessionLockTimeout = preTxSessionLockTimeout;
        sessionStmtTimeout = preTxSessionStmtTimeout;
        if (sawDdlInCurrentTx) {
          pushFinding({
            ruleCode: 'PG_TX_EXPLICIT_ROLLBACK',
            title: 'Explicit ROLLBACK aborts preceding DDL in transaction block',
            severity: 'HIGH',
            lockLevel: 'NONE',
            tableName: null,
            secondaryTables: [],
            lineStart: stmt.lineStart,
            lineEnd: stmt.lineEnd,
            sqlSnippet: stmt.rawSql,
            tableRewrite: false,
            fullTableScan: false,
            rollingDeployBreak: false,
            requiresManualDbaReview: true,
            autoRewritable: false,
            explanation:
              'This script contains an explicit ROLLBACK after DDL statements. Rewriting into separate phases would commit changes that the original script rolls back.',
            recommendation:
              'Remove dry-run ROLLBACK before synthesizing production Expand-Contract phases, or execute manually.',
            pgVersionNotes: `PostgreSQL ${pgVersion} discards all DDL and session SET changes executed inside a rolled-back transaction.`,
          });
        }
      }
      inTransaction = false;
      localLockTimeout = null;
      localStmtTimeout = null;
      sawDdlInCurrentTx = false;
      continue;
    }

    // 2. SET / RESET config guardrails (scoped accurately!)
    if (t0 === 'SET') {
      if (tokens.some((t) => t.upper === 'LOCK_TIMEOUT')) {
        const parsed = parseTimeoutSetting(tokens);
        if (parsed.isLocal) {
          localLockTimeout = parsed.isPositive;
        } else {
          sessionLockTimeout = parsed.isPositive;
        }
        if (parsed.isPositive) everHadLockTimeout = true;
      }
      if (tokens.some((t) => t.upper === 'STATEMENT_TIMEOUT')) {
        const parsed = parseTimeoutSetting(tokens);
        if (parsed.isLocal) {
          localStmtTimeout = parsed.isPositive;
        } else {
          sessionStmtTimeout = parsed.isPositive;
        }
        if (parsed.isPositive) everHadStmtTimeout = true;
      }
      if (['TRANSACTION', 'CONSTRAINTS'].includes(t1) || t2 === 'CHARACTERISTICS') {
        passthroughDdl.push({
          sql: `${stmt.rawSql.replace(/;?\s*$/, '')};`,
          runInTransaction: true,
          lockLevel: 'NONE',
        });
      }
      continue;
    }
    if (t0 === 'RESET') {
      if (t1 === 'LOCK_TIMEOUT' || t1 === 'ALL') {
        sessionLockTimeout = false;
        localLockTimeout = null;
      }
      if (t1 === 'STATEMENT_TIMEOUT' || t1 === 'ALL') {
        sessionStmtTimeout = false;
        localStmtTimeout = null;
      }
      continue;
    }

    if (switchedAtLine !== null) {
      pushFinding({
        ruleCode: 'PG_UNKNOWN_DDL_FAIL_CLOSED',
        title: 'The schema or role changes halfway through this file',
        severity: 'HIGH',
        lockLevel: 'NONE',
        tableName: null,
        secondaryTables: [],
        lineStart: switchedAtLine,
        lineEnd: switchedAtLine,
        sqlSnippet: settings.after.join('\n'),
        tableRewrite: false,
        fullTableScan: false,
        rollingDeployBreak: false,
        requiresManualDbaReview: true,
        autoRewritable: false,
        explanation:
          'After this line, the same table name can point to a different table. Splitting the file into phases could change the wrong one.',
        recommendation: 'Split it into one file per schema and role, then check each file.',
        pgVersionNotes: `PostgreSQL ${pgVersion} looks up table names with the search_path and role that are set at that moment.`,
      });
      switchedAtLine = null;
      sawStatement = false;
    }
    sawStatement = true;

    // 3. Fail-closed: DO $$ ... $$ anonymous procedural blocks
    if (t0 === 'DO') {
      pushFinding({
        ruleCode: 'PG_DYNAMIC_DDL_FAIL_CLOSED',
        title: 'Procedural DO block cannot be statically verified',
        severity: 'CRITICAL',
        lockLevel: 'ACCESS EXCLUSIVE',
        tableName: null,
        secondaryTables: [],
        lineStart: stmt.lineStart,
        lineEnd: stmt.lineEnd,
        sqlSnippet: stmt.rawSql,
        tableRewrite: false,
        fullTableScan: false,
        rollingDeployBreak: false,
        requiresManualDbaReview: true,
        autoRewritable: false,
        explanation:
          'Anonymous PL/pgSQL DO blocks can execute dynamic DDL via EXECUTE or hold long-lived locks across loops. Static analysis fails closed and requires manual DBA sign-off.',
        recommendation:
          'Extract declarative DDL statements out of the DO block or schedule a DBA-reviewed maintenance window.',
        pgVersionNotes: `PostgreSQL ${pgVersion} executes DO blocks atomically inside a single transaction, retaining all acquired table locks until block completion.`,
      });
      continue;
    }

    // 4. Fail-closed: EXECUTE or CREATE FUNCTION/PROCEDURE with dynamic DDL
    if (t0 === 'EXECUTE') {
      pushFinding({
        ruleCode: 'PG_DYNAMIC_DDL_FAIL_CLOSED',
        title: 'Dynamic EXECUTE statement requires manual DBA review',
        severity: 'CRITICAL',
        lockLevel: 'ACCESS EXCLUSIVE',
        tableName: null,
        secondaryTables: [],
        lineStart: stmt.lineStart,
        lineEnd: stmt.lineEnd,
        sqlSnippet: stmt.rawSql,
        tableRewrite: false,
        fullTableScan: false,
        rollingDeployBreak: false,
        requiresManualDbaReview: true,
        autoRewritable: false,
        explanation:
          'Dynamic SQL via EXECUTE hides target tables and lock modes until runtime. LockSmith fails closed on dynamic DDL.',
        recommendation:
          'Replace dynamic EXECUTE DDL with explicit static migration statements.',
        pgVersionNotes: `PostgreSQL ${pgVersion} resolves locks for EXECUTE at runtime inside the active transaction.`,
      });
      continue;
    }

    if (
      t0 === 'CREATE' &&
      (t1 === 'FUNCTION' ||
        t1 === 'PROCEDURE' ||
        (t1 === 'OR' &&
          t2 === 'REPLACE' &&
          (tokens[3]?.upper === 'FUNCTION' || tokens[3]?.upper === 'PROCEDURE')))
    ) {
      const dollarBodies = tokens
        .filter((t) => t.type === 'dollar_string' || t.type === 'string')
        .map((t) => t.value)
        .join('\n');
      if (containsDynamicOrDdlInBody(dollarBodies)) {
        pushFinding({
          ruleCode: 'PG_DYNAMIC_DDL_FAIL_CLOSED',
          title: 'Function or procedure contains dynamic DDL or EXECUTE',
          severity: 'CRITICAL',
          lockLevel: 'ACCESS EXCLUSIVE',
          tableName: null,
          secondaryTables: [],
          lineStart: stmt.lineStart,
          lineEnd: stmt.lineEnd,
          sqlSnippet: stmt.rawSql,
          tableRewrite: false,
          fullTableScan: false,
          rollingDeployBreak: false,
          requiresManualDbaReview: true,
          autoRewritable: false,
          explanation:
            'Routine body contains EXECUTE or DDL operations that acquire opaque runtime locks. Static verification fails closed.',
          recommendation:
            'Audit the routine body manually with a DBA and decouple schema mutations from stored routines.',
          pgVersionNotes: `PostgreSQL ${pgVersion} acquires routine DDL locks when the procedure is invoked.`,
        });
      } else {
        const nameIdx = tokens.findIndex((t) => t.upper === 'FUNCTION' || t.upper === 'PROCEDURE') + 1;
        checkedRoutines.add(readQualifiedName(tokens, nameIdx)?.name ?? '');
        passthroughDdl.push({
          sql: `${stmt.rawSql.replace(/;?\s*$/, '')};`,
          runInTransaction: true,
          lockLevel: 'NONE',
        });
      }
      continue;
    }

    // 5. CREATE [UNIQUE] INDEX [CONCURRENTLY] ... [USING method] (cols) [INCLUDE (...)] [WHERE ...]
    if (t0 === 'CREATE' && (t1 === 'INDEX' || (t1 === 'UNIQUE' && t2 === 'INDEX'))) {
      recordIndex(catalog, tokens);
      const isUnique = t1 === 'UNIQUE';
      let cursor = isUnique ? 3 : 2;
      const isConcurrent = tokens[cursor]?.upper === 'CONCURRENTLY';
      if (isConcurrent) cursor++;
      if (
        tokens[cursor]?.upper === 'IF' &&
        tokens[cursor + 1]?.upper === 'NOT' &&
        tokens[cursor + 2]?.upper === 'EXISTS'
      ) {
        cursor += 3;
      }
      let indexName = '';
      let indexSqlName = '';
      if (tokens[cursor] && tokens[cursor].upper !== 'ON') {
        indexName = normalizeIdentifier(tokens[cursor].value);
        indexSqlName = formatTokenIdent(tokens[cursor]);
        cursor++;
      }
      const onIdx = tokens.findIndex((t, i) => i >= cursor && t.upper === 'ON');
      let tablePos = onIdx !== -1 ? onIdx + 1 : -1;
      if (tablePos !== -1 && tokens[tablePos]?.upper === 'ONLY') {
        tablePos++;
      }
      const tableRef = tablePos !== -1 ? readQualifiedName(tokens, tablePos) : null;
      const tableName = tableRef?.fullName ?? 'unknown_table';
      const tableSqlName = tableRef?.sqlName ?? tableName;

      let indexCols = '';
      let indexMethod: string | undefined;
      let indexInclude: string | undefined;
      let indexWhere: string | undefined;
      let indexNullsNotDistinct = false;
      if (tableRef) {
        let afterTable = tableRef.nextIndex;
        if (tokens[afterTable]?.upper === 'USING' && tokens[afterTable + 1]) {
          indexMethod = tokens[afterTable + 1].value.toLowerCase();
          afterTable += 2;
        }
        const parenOpen = tokens.findIndex((t, i) => i >= afterTable && t.value === '(');
        if (parenOpen !== -1) {
          const parenClose = findMatchingParen(tokens, parenOpen);
          indexCols = tokensToSql(tokens.slice(parenOpen + 1, parenClose));
          const tail = tokens.slice(parenClose + 1);
          const incIdx = tail.findIndex((t) => t.upper === 'INCLUDE');
          if (incIdx !== -1) {
            const incOpen = tail.findIndex((t, i) => i > incIdx && t.value === '(');
            if (incOpen !== -1) {
              const incClose = findMatchingParen(tail, incOpen);
              indexInclude = tokensToSql(tail.slice(incOpen + 1, incClose));
            }
          }
          if (
            tail.some(
              (t, idx2) =>
                t.upper === 'NULLS' &&
                tail[idx2 + 1]?.upper === 'NOT' &&
                tail[idx2 + 2]?.upper === 'DISTINCT',
            )
          ) {
            indexNullsNotDistinct = true;
          }
          const whereIdx = tail.findIndex((t) => t.upper === 'WHERE');
          if (whereIdx !== -1) {
            indexWhere = tokensToSql(tail.slice(whereIdx + 1));
          }
        }
      }

      if (inTransaction) sawDdlInCurrentTx = true;
      const fallbackIdx = sanitizeLocalIdent(`idx_${tableName}_${indexCols || 'col'}`);
      const isPartitionedParent = Boolean(getTable(catalog, tableName)?.isPartitioned);

      if (isConcurrent && inTransaction) {
        pushFinding({
          ruleCode: 'PG_LOCK_CONCURRENT_IN_TX',
          title: `CREATE INDEX CONCURRENTLY inside transaction block on ${tableName}`,
          severity: 'CRITICAL',
          lockLevel: 'SHARE UPDATE EXCLUSIVE',
          tableName,
          tableSqlName,
          secondaryTables: [],
          indexName: indexName || fallbackIdx,
          indexSqlName: indexSqlName || fallbackIdx,
          indexColumns: indexCols,
          indexMethod,
          indexInclude,
          indexWhere,
          indexUnique: isUnique,
          indexNullsNotDistinct,
          concurrentStmtKind: 'CREATE_INDEX',
          stmtIndex: stmt.index,
          lineStart: stmt.lineStart,
          lineEnd: stmt.lineEnd,
          sqlSnippet: stmt.rawSql,
          tableRewrite: false,
          fullTableScan: false,
          rollingDeployBreak: false,
          requiresManualDbaReview: isPartitionedParent,
          autoRewritable: !isPartitionedParent,
          explanation:
            'PostgreSQL forbids CREATE INDEX CONCURRENTLY inside an explicit BEGIN...COMMIT transaction block and aborts the deployment at runtime.',
          recommendation: isPartitionedParent
            ? 'For partitioned tables, run CREATE INDEX ON ONLY parent, build CONCURRENTLY on each partition, then ALTER INDEX parent ATTACH PARTITION.'
            : 'Move CREATE INDEX CONCURRENTLY into a non-transactional migration step outside BEGIN/COMMIT.',
          pgVersionNotes: `PostgreSQL ${pgVersion} raises SQLSTATE 25001 (CREATE INDEX CONCURRENTLY cannot run inside a transaction block).`,
        });
      } else if (!isConcurrent) {
        pushFinding({
          ruleCode: 'PG_LOCK_INDEX_NOT_CONCURRENT',
          title: `Non-concurrent ${isUnique ? 'UNIQUE ' : ''}INDEX blocks all writes on ${tableName}`,
          severity: 'CRITICAL',
          lockLevel: 'SHARE',
          tableName,
          tableSqlName,
          secondaryTables: [],
          indexName: indexName || fallbackIdx,
          indexSqlName: indexSqlName || fallbackIdx,
          indexColumns: indexCols || 'id',
          indexMethod,
          indexInclude,
          indexWhere,
          indexUnique: isUnique,
          indexNullsNotDistinct,
          stmtIndex: stmt.index,
          lineStart: stmt.lineStart,
          lineEnd: stmt.lineEnd,
          sqlSnippet: stmt.rawSql,
          tableRewrite: false,
          fullTableScan: true,
          rollingDeployBreak: false,
          requiresManualDbaReview: isPartitionedParent,
          autoRewritable: !isPartitionedParent,
          explanation: isPartitionedParent
            ? `CREATE INDEX on partitioned parent ${tableName} locks all partitions under SHARE, and PostgreSQL forbids CREATE INDEX CONCURRENTLY directly on partitioned tables (SQLSTATE 0A000).`
            : `CREATE ${isUnique ? 'UNIQUE ' : ''}INDEX without CONCURRENTLY acquires a SHARE lock on ${tableName} for the entire index build, blocking every INSERT, UPDATE, and DELETE until completion.`,
          recommendation: isPartitionedParent
            ? `Create an invalid parent index via CREATE INDEX ON ONLY ${tableSqlName}, build indexes CONCURRENTLY on each leaf partition, then attach via ALTER INDEX ... ATTACH PARTITION.`
            : `Use CREATE ${isUnique ? 'UNIQUE ' : ''}INDEX CONCURRENTLY IF NOT EXISTS outside a transaction block (SHARE UPDATE EXCLUSIVE allows concurrent reads and writes).`,
          pgVersionNotes: `PostgreSQL ${pgVersion} ${isPartitionedParent ? 'rejects CREATE INDEX CONCURRENTLY on partitioned parent tables (SQLSTATE 0A000).' : 'CREATE INDEX CONCURRENTLY uses SHARE UPDATE EXCLUSIVE across two table scans without blocking DML.'}`,
        });
      } else {
        // Already CONCURRENTLY outside tx: record lock & preserve in non-tx Expand section
        highestLock = higherLock(highestLock, 'SHARE UPDATE EXCLUSIVE');
        passthroughDdl.push({
          sql: `${stmt.rawSql.replace(/;?\s*$/, '')};`,
          runInTransaction: false,
          lockLevel: 'SHARE UPDATE EXCLUSIVE',
          tableName,
          stmtIndex: stmt.index,
        });
      }
      continue;
    }

    // 6. DROP INDEX [CONCURRENTLY]
    if (t0 === 'DROP' && t1 === 'INDEX') {
      let cursor = 2;
      const isConcurrent = tokens[cursor]?.upper === 'CONCURRENTLY';
      if (isConcurrent) cursor++;
      if (tokens[cursor]?.upper === 'IF' && tokens[cursor + 1]?.upper === 'EXISTS') {
        cursor += 2;
      }
      const idxRef = readQualifiedName(tokens, cursor);
      const indexName = idxRef?.fullName ?? 'unknown_index';
      const indexSqlName = idxRef?.sqlName ?? indexName;

      if (isConcurrent && inTransaction) {
        pushFinding({
          ruleCode: 'PG_LOCK_CONCURRENT_IN_TX',
          title: `DROP INDEX CONCURRENTLY inside transaction block (${indexName})`,
          severity: 'CRITICAL',
          lockLevel: 'SHARE UPDATE EXCLUSIVE',
          tableName: null,
          secondaryTables: [],
          indexName,
          indexSqlName,
          concurrentStmtKind: 'DROP_INDEX',
          lineStart: stmt.lineStart,
          lineEnd: stmt.lineEnd,
          sqlSnippet: stmt.rawSql,
          tableRewrite: false,
          fullTableScan: false,
          rollingDeployBreak: false,
          requiresManualDbaReview: false,
          autoRewritable: true,
          explanation:
            'PostgreSQL rejects DROP INDEX CONCURRENTLY inside a BEGIN...COMMIT transaction block.',
          recommendation:
            'Run DROP INDEX CONCURRENTLY outside any transaction block in Phase 3 (Contract).',
          pgVersionNotes: `PostgreSQL ${pgVersion} requires DROP INDEX CONCURRENTLY to execute outside a transaction block.`,
        });
      } else if (!isConcurrent) {
        for (const part of splitTopLevelCommas(tokens.slice(cursor))) {
          const ref = readQualifiedName(part, 0);
          const name = ref?.fullName ?? 'unknown_index';
          const sqlName = ref?.sqlName ?? name;
          const tableName = findIndexTable(catalog, name);
          pushFinding({
            ruleCode: 'PG_LOCK_DROP_INDEX_NOT_CONCURRENT',
            title: `DROP INDEX without CONCURRENTLY acquires ACCESS EXCLUSIVE (${name})`,
            severity: 'HIGH',
            lockLevel: 'ACCESS EXCLUSIVE',
            tableName,
            secondaryTables: [],
            indexName: name,
            indexSqlName: sqlName,
            lineStart: stmt.lineStart,
            lineEnd: stmt.lineEnd,
            sqlSnippet: stmt.rawSql,
            tableRewrite: false,
            fullTableScan: false,
            rollingDeployBreak: false,
            requiresManualDbaReview: false,
            autoRewritable: true,
            explanation: `DROP INDEX ${name} acquires ACCESS EXCLUSIVE on ${tableName ?? 'the parent table'}, blocking all reads and writes while queued.`,
            recommendation: `Use DROP INDEX CONCURRENTLY IF EXISTS ${sqlName} outside a transaction block.`,
            pgVersionNotes: `PostgreSQL ${pgVersion} supports DROP INDEX CONCURRENTLY using SHARE UPDATE EXCLUSIVE.`,
          });
        }
      } else {
        highestLock = higherLock(highestLock, 'SHARE UPDATE EXCLUSIVE');
        passthroughDdl.push({
          sql: `${stmt.rawSql.replace(/;?\s*$/, '')};`,
          runInTransaction: false,
          lockLevel: 'SHARE UPDATE EXCLUSIVE',
        });
      }
      continue;
    }

    // 7. DROP TABLE
    if (t0 === 'DROP' && t1 === 'TABLE') {
      let cursor = 2;
      if (tokens[cursor]?.upper === 'IF' && tokens[cursor + 1]?.upper === 'EXISTS') {
        cursor += 2;
      }
      const tableRef = readQualifiedName(tokens, cursor);
      const tableName = tableRef?.fullName ?? 'unknown_table';
      pushFinding({
        ruleCode: 'PG_ROLLING_DEPLOY_DROP_TABLE',
        title: `DROP TABLE ${tableName} breaks running application pods`,
        severity: 'CRITICAL',
        lockLevel: 'ACCESS EXCLUSIVE',
        tableName,
        tableSqlName: tableRef?.sqlName,
        secondaryTables: [],
        lineStart: stmt.lineStart,
        lineEnd: stmt.lineEnd,
        sqlSnippet: stmt.rawSql,
        tableRewrite: false,
        fullTableScan: false,
        rollingDeployBreak: true,
        requiresManualDbaReview: true,
        autoRewritable: false,
        explanation: `Dropping ${tableName} acquires ACCESS EXCLUSIVE and immediately fails any running application instances still querying the table.`,
        recommendation:
          'Stop all reads and writes to the table in application code first, verify zero query traffic, then drop the table in a separate Contract phase.',
        pgVersionNotes: `PostgreSQL ${pgVersion} holds ACCESS EXCLUSIVE on ${tableName} (and cascaded objects if CASCADE is specified).`,
      });
      continue;
    }

    // 8. TRUNCATE / VACUUM FULL / CLUSTER / REINDEX / LOCK TABLE
    if (t0 === 'TRUNCATE') {
      let cursor = 1;
      if (tokens[cursor]?.upper === 'TABLE') cursor++;
      if (tokens[cursor]?.upper === 'ONLY') cursor++;
      const tableRef = readQualifiedName(tokens, cursor);
      const tableName = tableRef?.fullName ?? 'unknown_table';
      pushFinding({
        ruleCode: 'PG_LOCK_TRUNCATE',
        title: `TRUNCATE ${tableName} acquires ACCESS EXCLUSIVE`,
        severity: 'CRITICAL',
        lockLevel: 'ACCESS EXCLUSIVE',
        tableName,
        tableSqlName: tableRef?.sqlName,
        secondaryTables: [],
        lineStart: stmt.lineStart,
        lineEnd: stmt.lineEnd,
        sqlSnippet: stmt.rawSql,
        tableRewrite: true,
        fullTableScan: false,
        rollingDeployBreak: true,
        requiresManualDbaReview: true,
        autoRewritable: false,
        explanation: `TRUNCATE acquires ACCESS EXCLUSIVE on ${tableName} and removes all rows instantaneously, breaking concurrent readers and writers.`,
        recommendation:
          'Use batched DELETE statements with keyset pagination during live traffic, or schedule a maintenance window.',
        pgVersionNotes: `PostgreSQL ${pgVersion} requires ACCESS EXCLUSIVE for TRUNCATE.`,
      });
      continue;
    }

    if (t0 === 'VACUUM' && tokens.some((t) => t.upper === 'FULL')) {
      const lastRef = readQualifiedName(tokens, tokens.length - 1);
      const tableName =
        lastRef && lastRef.name !== 'full' && lastRef.name !== 'analyze'
          ? lastRef.fullName
          : null;
      pushFinding({
        ruleCode: 'PG_LOCK_VACUUM_FULL',
        title: `VACUUM FULL rewrites entire table under ACCESS EXCLUSIVE${tableName ? ` (${tableName})` : ''}`,
        severity: 'CRITICAL',
        lockLevel: 'ACCESS EXCLUSIVE',
        tableName,
        secondaryTables: [],
        lineStart: stmt.lineStart,
        lineEnd: stmt.lineEnd,
        sqlSnippet: stmt.rawSql,
        tableRewrite: true,
        fullTableScan: true,
        rollingDeployBreak: false,
        requiresManualDbaReview: true,
        autoRewritable: false,
        explanation:
          'VACUUM FULL copies every live row into a new heap file while holding ACCESS EXCLUSIVE, causing full read and write downtime proportional to table size.',
        recommendation:
          'Use online compaction (pg_repack) or standard non-blocking VACUUM instead of VACUUM FULL.',
        pgVersionNotes: `PostgreSQL ${pgVersion} VACUUM FULL always requires ACCESS EXCLUSIVE.`,
      });
      continue;
    }

    if (t0 === 'CLUSTER') {
      const tableRef = readQualifiedName(tokens, 1);
      const tableName = tableRef?.fullName ?? null;
      pushFinding({
        ruleCode: 'PG_LOCK_CLUSTER',
        title: `CLUSTER rewrites table under ACCESS EXCLUSIVE${tableName ? ` (${tableName})` : ''}`,
        severity: 'CRITICAL',
        lockLevel: 'ACCESS EXCLUSIVE',
        tableName,
        secondaryTables: [],
        lineStart: stmt.lineStart,
        lineEnd: stmt.lineEnd,
        sqlSnippet: stmt.rawSql,
        tableRewrite: true,
        fullTableScan: true,
        rollingDeployBreak: false,
        requiresManualDbaReview: true,
        autoRewritable: false,
        explanation:
          'CLUSTER physically reorders and rewrites the table while holding ACCESS EXCLUSIVE, blocking all reads and writes.',
        recommendation: 'Run pg_repack --order-by instead of CLUSTER on live tables.',
        pgVersionNotes: `PostgreSQL ${pgVersion} CLUSTER holds ACCESS EXCLUSIVE for the duration of the rewrite.`,
      });
      continue;
    }

    if (t0 === 'REINDEX') {
      const isConcurrent = tokens.some((t) => t.upper === 'CONCURRENTLY');
      const targetIdx = tokens.findIndex((t) =>
        ['TABLE', 'INDEX', 'SCHEMA', 'DATABASE'].includes(t.upper),
      );
      let refPos = targetIdx !== -1 ? targetIdx + 1 : 1;
      if (tokens[refPos]?.upper === 'CONCURRENTLY') refPos++;
      const targetRef = readQualifiedName(tokens, refPos);
      const isTableTarget = tokens[targetIdx]?.upper === 'TABLE';
      const isIndexTarget = tokens[targetIdx]?.upper === 'INDEX';
      const tableName = isTableTarget
        ? (targetRef?.fullName ?? null)
        : isIndexTarget && targetRef
          ? findIndexTable(catalog, targetRef.fullName)
          : null;

      if (isConcurrent && inTransaction) {
        pushFinding({
          ruleCode: 'PG_LOCK_CONCURRENT_IN_TX',
          title: 'REINDEX CONCURRENTLY cannot run inside a transaction block',
          severity: 'CRITICAL',
          lockLevel: 'SHARE UPDATE EXCLUSIVE',
          tableName,
          secondaryTables: [],
          concurrentStmtKind: 'REINDEX',
          lineStart: stmt.lineStart,
          lineEnd: stmt.lineEnd,
          sqlSnippet: stmt.rawSql,
          tableRewrite: false,
          fullTableScan: false,
          rollingDeployBreak: false,
          requiresManualDbaReview: false,
          autoRewritable: true,
          explanation:
            'REINDEX CONCURRENTLY fails at runtime (SQLSTATE 25001) if invoked inside BEGIN...COMMIT.',
          recommendation: 'Run REINDEX CONCURRENTLY outside any transaction block.',
          pgVersionNotes: `PostgreSQL ${pgVersion} forbids REINDEX CONCURRENTLY inside a transaction block.`,
        });
      } else if (!isConcurrent) {
        pushFinding({
          ruleCode: 'PG_LOCK_REINDEX_NOT_CONCURRENT',
          title: 'Non-concurrent REINDEX blocks table writes and indexed reads',
          severity: 'CRITICAL',
          // Table heap holds SHARE (blocks all writes); index relation holds ACCESS EXCLUSIVE
          lockLevel: tableName ? 'SHARE' : 'ACCESS EXCLUSIVE',
          tableName,
          secondaryTables: [],
          lineStart: stmt.lineStart,
          lineEnd: stmt.lineEnd,
          sqlSnippet: stmt.rawSql,
          tableRewrite: true,
          fullTableScan: true,
          rollingDeployBreak: false,
          requiresManualDbaReview: false,
          autoRewritable: true,
          explanation:
            'REINDEX without CONCURRENTLY acquires SHARE on the parent table (blocking all INSERT/UPDATE/DELETE) and ACCESS EXCLUSIVE on each index being rebuilt (blocking indexed queries).',
          recommendation: 'Use REINDEX ... CONCURRENTLY outside a transaction block.',
          pgVersionNotes: `PostgreSQL ${pgVersion} supports REINDEX CONCURRENTLY with SHARE UPDATE EXCLUSIVE.`,
        });
      } else {
        highestLock = higherLock(highestLock, 'SHARE UPDATE EXCLUSIVE');
        passthroughDdl.push({
          sql: `${stmt.rawSql.replace(/;?\s*$/, '')};`,
          runInTransaction: false,
          lockLevel: 'SHARE UPDATE EXCLUSIVE',
        });
      }
      continue;
    }

    if (t0 === 'LOCK') {
      let cursor = 1;
      if (tokens[cursor]?.upper === 'TABLE') cursor++;
      if (tokens[cursor]?.upper === 'ONLY') cursor++;
      const tableRef = readQualifiedName(tokens, cursor);
      const tableName = tableRef?.fullName ?? 'unknown_table';
      const upperSql = stmt.rawSql.toUpperCase();
      const lockLevel: LockLevel =
        upperSql.includes('ACCESS EXCLUSIVE') || !upperSql.includes('MODE')
          ? 'ACCESS EXCLUSIVE'
          : upperSql.includes('SHARE ROW EXCLUSIVE')
            ? 'SHARE ROW EXCLUSIVE'
            : upperSql.includes('SHARE UPDATE EXCLUSIVE')
              ? 'SHARE UPDATE EXCLUSIVE'
              : upperSql.includes('EXCLUSIVE')
                ? 'EXCLUSIVE'
                : 'SHARE';
      pushFinding({
        ruleCode: 'PG_LOCK_EXPLICIT_LOCK_TABLE',
        title: `Explicit LOCK TABLE ${tableName} (${lockLevel})`,
        severity: LOCK_RANK[lockLevel] >= LOCK_RANK.SHARE ? 'HIGH' : 'MEDIUM',
        lockLevel,
        tableName,
        secondaryTables: [],
        lineStart: stmt.lineStart,
        lineEnd: stmt.lineEnd,
        sqlSnippet: stmt.rawSql,
        tableRewrite: false,
        fullTableScan: false,
        rollingDeployBreak: false,
        requiresManualDbaReview: true,
        autoRewritable: false,
        explanation: `Explicit LOCK TABLE acquires ${lockLevel} on ${tableName} until transaction commit.`,
        recommendation:
          "Avoid manual LOCK TABLE in online migrations; pair any unavoidable lock with SET lock_timeout = '2s'.",
        pgVersionNotes: `PostgreSQL ${pgVersion} defaults LOCK TABLE without a mode clause to ACCESS EXCLUSIVE.`,
      });
      continue;
    }

    // 9. CREATE TABLE (including CREATE TABLE child PARTITION OF parent!)
    if (
      t0 === 'CREATE' &&
      (t1 === 'TABLE' ||
        ((t1 === 'TEMP' || t1 === 'TEMPORARY' || t1 === 'UNLOGGED') && t2 === 'TABLE'))
    ) {
      // Chronologically add created table to catalog for subsequent migration statements
      const tmpCat = buildSchemaCatalog(stmt.rawSql, '');
      for (const [k, tbl] of Object.entries(tmpCat.tables)) {
        catalog.tables[k] = tbl;
      }
      for (const fk of tmpCat.foreignKeys) {
        addForeignKey(catalog, { ...fk, source: 'migration' });
      }

      const partOfIdx = tokens.findIndex(
        (t, i) => t.upper === 'PARTITION' && tokens[i + 1]?.upper === 'OF',
      );
      if (partOfIdx !== -1) {
        const parentRef = readQualifiedName(tokens, partOfIdx + 2);
        const parentName = parentRef?.fullName ?? 'parent_table';
        pushFinding({
          ruleCode: 'PG_LOCK_CREATE_PARTITION_OF',
          title: `CREATE TABLE ... PARTITION OF ${parentName} acquires ACCESS EXCLUSIVE on parent`,
          severity: isLockTimeoutActive() ? 'HIGH' : 'CRITICAL',
          lockLevel: 'ACCESS EXCLUSIVE',
          tableName: parentName,
          tableSqlName: parentRef?.sqlName,
          secondaryTables: [],
          lineStart: stmt.lineStart,
          lineEnd: stmt.lineEnd,
          sqlSnippet: stmt.rawSql,
          tableRewrite: false,
          fullTableScan: false,
          rollingDeployBreak: false,
          requiresManualDbaReview: false,
          autoRewritable: false,
          explanation: `CREATE TABLE ... PARTITION OF ${parentName} acquires ACCESS EXCLUSIVE on the existing partitioned parent table ${parentName}, blocking all reads and writes across the parent until committed.`,
          recommendation: `Create a standalone table with matching CHECK constraint first, then attach via ALTER TABLE ${parentName} ATTACH PARTITION (SHARE UPDATE EXCLUSIVE on parent) with SET lock_timeout = '2s'.`,
          pgVersionNotes: `PostgreSQL ${pgVersion} acquires ACCESS EXCLUSIVE on ${parentName} during CREATE TABLE ... PARTITION OF, whereas ATTACH PARTITION lowers the parent lock to SHARE UPDATE EXCLUSIVE.`,
        });
      } else {
        passthroughDdl.push({
          sql: `${stmt.rawSql.replace(/;?\s*$/, '')};`,
          runInTransaction: true,
          lockLevel: 'NONE',
        });
      }
      continue;
    }

    // 10. ALTER TABLE (multi-action recursive descent with chronological catalog updates)
    if (t0 === 'ALTER' && t1 === 'TABLE') {
      let cursor = 2;
      if (tokens[cursor]?.upper === 'IF' && tokens[cursor + 1]?.upper === 'EXISTS') {
        cursor += 2;
      }
      if (tokens[cursor]?.upper === 'ONLY') {
        cursor += 1;
      }
      const tableRef = readQualifiedName(tokens, cursor);
      if (!tableRef) {
        pushFinding({
          ruleCode: 'PG_UNKNOWN_DDL_FAIL_CLOSED',
          title: 'Unparseable ALTER TABLE target requires manual DBA review',
          severity: 'HIGH',
          lockLevel: 'ACCESS EXCLUSIVE',
          tableName: null,
          secondaryTables: [],
          lineStart: stmt.lineStart,
          lineEnd: stmt.lineEnd,
          sqlSnippet: stmt.rawSql,
          tableRewrite: false,
          fullTableScan: false,
          rollingDeployBreak: false,
          requiresManualDbaReview: true,
          autoRewritable: false,
          explanation:
            'Could not determine target table for ALTER TABLE; failing closed to ACCESS EXCLUSIVE.',
          recommendation: 'Verify statement syntax and run under DBA supervision.',
          pgVersionNotes: `PostgreSQL ${pgVersion} ALTER TABLE defaults to ACCESS EXCLUSIVE unless specifically lowered.`,
        });
        continue;
      }

      if (inTransaction) sawDdlInCurrentTx = true;
      const tableName = tableRef.fullName;
      const tableSqlName = tableRef.sqlName;
      const tableMeta = ensureTable(catalog, tableName, tableSqlName);
      const actions = splitTopLevelCommas(tokens.slice(tableRef.nextIndex));

      // Pre-apply any DROP CONSTRAINT in this same ALTER TABLE before evaluating SET NOT NULL
      // because PostgreSQL excludes constraints dropped by the same command from NOT NULL proof.
      for (const act of actions) {
        if (act[0]?.upper === 'DROP' && act[1]?.upper === 'CONSTRAINT') {
          let dcIdx = 2;
          if (act[dcIdx]?.upper === 'IF' && act[dcIdx + 1]?.upper === 'EXISTS') dcIdx += 2;
          if (act[dcIdx]) dropCheckConstraintFromTable(tableMeta, act[dcIdx].value);
        }
      }

      for (const action of actions) {
        if (action.length === 0) continue;
        const a0 = action[0]?.upper ?? '';
        const a1 = action[1]?.upper ?? '';
        const actionSql = `ALTER TABLE ${tableSqlName} ${tokensToSql(action)}`;

        // 10a. VALIDATE CONSTRAINT (SAFE + updates chronological catalog!)
        if (a0 === 'VALIDATE' && a1 === 'CONSTRAINT') {
          const constraintName = action[2] ? normalizeIdentifier(action[2].value) : 'constraint';
          markCheckConstraintValidated(tableMeta, constraintName);
          highestLock = higherLock(highestLock, 'SHARE UPDATE EXCLUSIVE');
          passthroughDdl.push({
            sql: `${actionSql};`,
            runInTransaction: true,
            lockLevel: 'SHARE UPDATE EXCLUSIVE',
          });
          continue;
        }

        // 10b. DROP COLUMN
        if (a0 === 'DROP' && (a1 === 'COLUMN' || (a1 !== 'CONSTRAINT' && a1 !== 'DEFAULT'))) {
          let cIdx = a1 === 'COLUMN' ? 2 : 1;
          let dropIfExists = false;
          if (action[cIdx]?.upper === 'IF' && action[cIdx + 1]?.upper === 'EXISTS') {
            dropIfExists = true;
            cIdx += 2;
          }
          const colTok = action[cIdx];
          const colName = colTok ? normalizeIdentifier(colTok.value) : 'unknown_column';
          const colSqlName = colTok ? formatTokenIdent(colTok) : colName;
          const hasCascade = action.some((t) => t.upper === 'CASCADE');
          const colMeta = getColumn(tableMeta, colName);
          const isPkCol = Boolean(
            colMeta?.isPrimaryKey || tableMeta.primaryKeyColumns.includes(colName),
          );

          pushFinding({
            ruleCode: 'PG_ROLLING_DEPLOY_DROP_COLUMN',
            title: `DROP COLUMN ${tableName}.${colName} breaks old application code`,
            severity: 'CRITICAL',
            lockLevel: 'ACCESS EXCLUSIVE',
            tableName,
            tableSqlName,
            secondaryTables: [],
            columnName: colName,
            columnSqlName: colSqlName,
            dropCascade: hasCascade,
            dropIfExists,
            stmtIndex: stmt.index,
            lineStart: stmt.lineStart,
            lineEnd: stmt.lineEnd,
            sqlSnippet: actionSql,
            tableRewrite: false,
            fullTableScan: false,
            rollingDeployBreak: true,
            requiresManualDbaReview: isPkCol,
            autoRewritable: !isPkCol,
            explanation: `Dropping ${tableName}.${colName} acquires ACCESS EXCLUSIVE and immediately breaks running N-1 application pods executing SELECT * or referencing ${colName}.${hasCascade ? ' CASCADE will also drop dependent views and constraints.' : ''}${isPkCol ? ' Column is part of the PRIMARY KEY and cannot have NOT NULL dropped safely without PK redesign.' : ''}`,
            recommendation: isPkCol
              ? 'Redesign and swap the PRIMARY KEY before dropping this column; requires manual DBA review.'
              : 'Remove all application references to the column in an earlier deploy, drop NOT NULL if needed, then defer DROP COLUMN to Phase 3 (Contract) with SET lock_timeout.',
            pgVersionNotes: `PostgreSQL ${pgVersion} marks dropped columns invisible in pg_attribute (metadata-only), but still requires ACCESS EXCLUSIVE and breaks active N-1 SQL queries.`,
          });
          continue;
        }

        // 10c. RENAME CONSTRAINT, RENAME COLUMN, or RENAME TO table
        if (a0 === 'RENAME') {
          if (a1 === 'CONSTRAINT') {
            // ALTER TABLE ... RENAME CONSTRAINT old TO new is metadata-only and does not break queries
            highestLock = higherLock(highestLock, 'ACCESS EXCLUSIVE');
            if (!isLockTimeoutActive()) {
              if (!sawHighRiskLockWithoutTimeout) firstUnprotectedLockLine = stmt.lineStart;
              sawHighRiskLockWithoutTimeout = true;
            }
            passthroughDdl.push({
              sql: `${actionSql};`,
              runInTransaction: true,
              lockLevel: 'ACCESS EXCLUSIVE',
              tableName,
              stmtIndex: stmt.index,
            });
          } else if (a1 === 'TO') {
            const newName = action[2] ? normalizeIdentifier(action[2].value) : 'new_table';
            pushFinding({
              ruleCode: 'PG_ROLLING_DEPLOY_RENAME',
              title: `RENAME TABLE ${tableName} -> ${newName} breaks running application pods`,
              severity: 'CRITICAL',
              lockLevel: 'ACCESS EXCLUSIVE',
              tableName,
              tableSqlName,
              secondaryTables: [],
              lineStart: stmt.lineStart,
              lineEnd: stmt.lineEnd,
              sqlSnippet: actionSql,
              tableRewrite: false,
              fullTableScan: false,
              rollingDeployBreak: true,
              requiresManualDbaReview: true,
              autoRewritable: false,
              explanation: `Renaming ${tableName} to ${newName} acquires ACCESS EXCLUSIVE and causes immediate relation-not-found errors on in-flight app pods.`,
              recommendation:
                'Create a compatibility view or dual-write table during Expand, cut traffic over, then drop the legacy name in Contract.',
              pgVersionNotes: `PostgreSQL ${pgVersion} RENAME TABLE requires ACCESS EXCLUSIVE.`,
            });
          } else {
            const cIdx = a1 === 'COLUMN' ? 2 : 1;
            const oldColTok = action[cIdx];
            const oldCol = oldColTok ? normalizeIdentifier(oldColTok.value) : 'old_col';
            const oldColSql = oldColTok ? formatTokenIdent(oldColTok) : oldCol;
            const toIdx = action.findIndex((t, i) => i > cIdx && t.upper === 'TO');
            const newColTok = toIdx !== -1 ? action[toIdx + 1] : undefined;
            const newCol = newColTok ? normalizeIdentifier(newColTok.value) : 'new_col';
            const newColSql = newColTok ? formatTokenIdent(newColTok) : newCol;
            const colMeta = getColumn(tableMeta, oldCol);
            const isPkCol = Boolean(
              colMeta?.isPrimaryKey || tableMeta.primaryKeyColumns.includes(oldCol),
            );
            pushFinding({
              ruleCode: 'PG_ROLLING_DEPLOY_RENAME',
              title: `RENAME COLUMN ${tableName}.${oldCol} -> ${newCol} breaks rolling deploys`,
              severity: 'CRITICAL',
              lockLevel: 'ACCESS EXCLUSIVE',
              tableName,
              tableSqlName,
              secondaryTables: [],
              columnName: oldCol,
              columnSqlName: oldColSql,
              newDataType: newColSql,
              wasNotNull: colMeta?.nullable === false,
              defaultExpression: colMeta?.defaultSql,
              stmtIndex: stmt.index,
              lineStart: stmt.lineStart,
              lineEnd: stmt.lineEnd,
              sqlSnippet: actionSql,
              tableRewrite: false,
              fullTableScan: false,
              rollingDeployBreak: true,
              requiresManualDbaReview: isPkCol,
              autoRewritable: !isPkCol,
              explanation: `Renaming ${tableName}.${oldCol} to ${newCol} acquires ACCESS EXCLUSIVE and immediately breaks running N-1 pods reading or writing ${oldCol}.${isPkCol ? ' Column is part of the PRIMARY KEY and requires manual DBA coordination.' : ''}`,
              recommendation: isPkCol
                ? 'Coordinate a planned PRIMARY KEY rename/swap with DBA supervision.'
                : `Use Expand-Contract: add nullable ${newCol} in Phase 1, backfill and dual-write in Phase 2, switch reads, then drop ${oldCol} in Phase 3.`,
              pgVersionNotes: `PostgreSQL ${pgVersion} RENAME COLUMN acquires ACCESS EXCLUSIVE and invalidates cached plans referencing ${oldCol}.`,
            });
          }
          continue;
        }

        // 10d. ALTER [COLUMN] col ...
        if (a0 === 'ALTER') {
          const cIdx = a1 === 'COLUMN' ? 2 : 1;
          const colTok = action[cIdx];
          const colName = colTok ? normalizeIdentifier(colTok.value) : 'unknown_col';
          const colSqlName = colTok ? formatTokenIdent(colTok) : colName;
          const rest = action.slice(cIdx + 1);
          const r0 = rest[0]?.upper ?? '';
          const r1 = rest[1]?.upper ?? '';
          const r2 = rest[2]?.upper ?? '';
          const colMeta = getColumn(tableMeta, colName);

          // ALTER COLUMN col [SET DATA] TYPE ... [USING expr]
          if (r0 === 'TYPE' || (r0 === 'SET' && r1 === 'DATA' && r2 === 'TYPE')) {
            const typeStart = r0 === 'TYPE' ? 1 : 3;
            const usingIdx = rest.findIndex((t, i) => i >= typeStart && t.upper === 'USING');
            const collateIdx = rest.findIndex((t, i) => i >= typeStart && t.upper === 'COLLATE');
            const typeEnd =
              usingIdx !== -1
                ? usingIdx
                : collateIdx !== -1
                  ? collateIdx
                  : rest.length;
            const newType = tokensToSql(rest.slice(typeStart, typeEnd));
            const usingExpression =
              usingIdx !== -1 ? tokensToSql(rest.slice(usingIdx + 1)) : undefined;
            const oldType = colMeta?.dataType;
            const safeWidening = isBinaryCoercibleWidening(oldType, newType, usingIdx !== -1);

            if (safeWidening) {
              pushFinding({
                ruleCode: 'PG_LOCK_TYPE_WIDENING_BRIEF',
                title: `Safe type widening ${tableName}.${colName} (${oldType} -> ${newType}) still needs lock_timeout`,
                severity: isLockTimeoutActive() ? 'LOW' : 'MEDIUM',
                lockLevel: 'ACCESS EXCLUSIVE',
                tableName,
                tableSqlName,
                secondaryTables: [],
                columnName: colName,
                columnSqlName: colSqlName,
                oldDataType: oldType,
                newDataType: newType,
                lineStart: stmt.lineStart,
                lineEnd: stmt.lineEnd,
                sqlSnippet: actionSql,
                tableRewrite: false,
                fullTableScan: false,
                rollingDeployBreak: false,
                requiresManualDbaReview: false,
                autoRewritable: false,
                explanation: `Widening ${oldType} to ${newType} avoids a table rewrite in PostgreSQL ${pgVersion}, but still acquires a brief ACCESS EXCLUSIVE lock that can queue behind long-running SELECT queries.`,
                recommendation: "Guard with SET lock_timeout = '2s' and retry on lock timeout.",
                pgVersionNotes: `PostgreSQL ${pgVersion} optimizes binary-coercible widening (${oldType} -> ${newType}) to a catalog-only update.`,
              });
              passthroughDdl.push({
                sql: `${actionSql};`,
                runInTransaction: true,
                lockLevel: 'ACCESS EXCLUSIVE',
              });
            } else {
              const isPkCol = Boolean(
                colMeta?.isPrimaryKey || tableMeta.primaryKeyColumns.includes(colName),
              );
              pushFinding({
                ruleCode: 'PG_LOCK_ALTER_COLUMN_TYPE_REWRITE',
                title: `ALTER COLUMN ${tableName}.${colName} TYPE ${newType} forces full-table rewrite`,
                severity: 'CRITICAL',
                lockLevel: 'ACCESS EXCLUSIVE',
                tableName,
                tableSqlName,
                secondaryTables: [],
                columnName: colName,
                columnSqlName: colSqlName,
                oldDataType: oldType,
                newDataType: newType,
                usingExpression,
                wasNotNull: colMeta?.nullable === false,
                defaultExpression: colMeta?.defaultSql,
                lineStart: stmt.lineStart,
                lineEnd: stmt.lineEnd,
                sqlSnippet: actionSql,
                tableRewrite: true,
                fullTableScan: true,
                rollingDeployBreak: true,
                requiresManualDbaReview: isPkCol,
                autoRewritable: !isPkCol,
                explanation: `Changing ${tableName}.${colName}${oldType ? ` from ${oldType}` : ''} to ${newType}${usingExpression ? ` USING ${usingExpression}` : ''} rewrites the entire heap and rebuilds all indexes on ${tableName} while holding ACCESS EXCLUSIVE, causing total read/write downtime and breaking N-1 pods expecting the previous type.${isPkCol ? ' Column is part of the PRIMARY KEY and requires manual DBA coordination.' : ''}`,
                recommendation: isPkCol
                  ? 'PRIMARY KEY type migrations require coordinated FK and PK cutover under DBA review.'
                  : `Expand-Contract: add nullable shadow column ${colName}_v2 ${newType} in Phase 1, backfill using ${usingExpression ? `(${usingExpression})` : `${colName}::${newType}`} in keyset batches with dual-write in Phase 2, then validate NOT NULL, transfer defaults/indexes, and swap in Phase 3.`,
                pgVersionNotes: `PostgreSQL ${pgVersion} requires a full heap rewrite and index rebuild under ACCESS EXCLUSIVE for non-binary-coercible type changes.`,
              });
            }
            continue;
          }

          // ALTER COLUMN col SET NOT NULL
          if (r0 === 'SET' && r1 === 'NOT' && r2 === 'NULL') {
            const hasValidatedCheck = tableMeta.checkNotNullColumns.includes(colName);
            if (hasValidatedCheck) {
              pushFinding({
                ruleCode: 'PG_LOCK_SET_NOT_NULL_FAST',
                title: `SET NOT NULL on ${tableName}.${colName} verified via existing CHECK constraint`,
                severity: isLockTimeoutActive() ? 'LOW' : 'MEDIUM',
                lockLevel: 'ACCESS EXCLUSIVE',
                tableName,
                tableSqlName,
                secondaryTables: [],
                columnName: colName,
                columnSqlName: colSqlName,
                lineStart: stmt.lineStart,
                lineEnd: stmt.lineEnd,
                sqlSnippet: actionSql,
                tableRewrite: false,
                fullTableScan: false,
                rollingDeployBreak: false,
                requiresManualDbaReview: false,
                autoRewritable: false,
                explanation: `Existing validated CHECK (${colName} IS NOT NULL) allows PostgreSQL ${pgVersion} to skip the table scan, though a brief ACCESS EXCLUSIVE lock is still acquired.`,
                recommendation: "Pair with SET lock_timeout = '2s' to avoid lock-queue amplification.",
                pgVersionNotes: `PostgreSQL 12+ (including PG ${pgVersion}) skips scanning when a validated CHECK (col IS NOT NULL) exists.`,
              });
              passthroughDdl.push({
                sql: `${actionSql};`,
                runInTransaction: true,
                lockLevel: 'ACCESS EXCLUSIVE',
              });
            } else {
              pushFinding({
                ruleCode: 'PG_LOCK_SET_NOT_NULL_SCAN',
                title: `SET NOT NULL on ${tableName}.${colName} scans full table under ACCESS EXCLUSIVE`,
                severity: 'CRITICAL',
                lockLevel: 'ACCESS EXCLUSIVE',
                tableName,
                tableSqlName,
                secondaryTables: [],
                columnName: colName,
                columnSqlName: colSqlName,
                defaultExpression: colMeta?.defaultSql,
                lineStart: stmt.lineStart,
                lineEnd: stmt.lineEnd,
                sqlSnippet: actionSql,
                tableRewrite: false,
                fullTableScan: true,
                rollingDeployBreak: true,
                requiresManualDbaReview: false,
                autoRewritable: true,
                explanation: `ALTER COLUMN ${colName} SET NOT NULL without a pre-validated CHECK constraint scans every row of ${tableName} while holding ACCESS EXCLUSIVE, blocking all reads and writes and rejecting inserts from N-1 pods that omit ${colName}.`,
                recommendation: `Phase 1: deploy application writers that prevent NULLs in ${colSqlName}. Phase 2: backfill existing NULLs with a business-approved value. Phase 3: ADD CONSTRAINT ${sanitizeLocalIdent(`chk_${tableName}_${colName}_not_null`)} CHECK (${colSqlName} IS NOT NULL) NOT VALID, VALIDATE CONSTRAINT (SHARE UPDATE EXCLUSIVE), then metadata-only SET NOT NULL.`,
                pgVersionNotes: `PostgreSQL ${pgVersion} validates NOT VALID CHECK constraints with SHARE UPDATE EXCLUSIVE (non-blocking), enabling a millisecond metadata-only SET NOT NULL afterward.`,
              });
            }
            continue;
          }

          // ALTER COLUMN col DROP DEFAULT
          if (r0 === 'DROP' && r1 === 'DEFAULT') {
            const isColNotNull = colMeta?.nullable === false;
            if (isColNotNull) {
              pushFinding({
                ruleCode: 'PG_ROLLING_DEPLOY_DROP_DEFAULT',
                title: `DROP DEFAULT on NOT NULL column ${tableName}.${colName} risks N-1 insert failures`,
                severity: 'HIGH',
                lockLevel: 'ACCESS EXCLUSIVE',
                tableName,
                tableSqlName,
                secondaryTables: [],
                columnName: colName,
                columnSqlName: colSqlName,
                lineStart: stmt.lineStart,
                lineEnd: stmt.lineEnd,
                sqlSnippet: actionSql,
                tableRewrite: false,
                fullTableScan: false,
                rollingDeployBreak: true,
                requiresManualDbaReview: false,
                autoRewritable: false,
                explanation: `Dropping the default on NOT NULL column ${tableName}.${colName} breaks older app pods that omit ${colName} in INSERT statements.`,
                recommendation:
                  'Deploy application code that explicitly supplies the column before removing the database default.',
                pgVersionNotes: `PostgreSQL ${pgVersion} acquires brief ACCESS EXCLUSIVE for DROP DEFAULT.`,
              });
            }
            passthroughDdl.push({
              sql: `${actionSql};`,
              runInTransaction: true,
              lockLevel: 'ACCESS EXCLUSIVE',
            });
            continue;
          }

          // ALTER COLUMN col SET DEFAULT / DROP NOT NULL -> preserve in Phase 1!
          if (
            (r0 === 'SET' && r1 === 'DEFAULT') ||
            (r0 === 'DROP' && r1 === 'NOT' && r2 === 'NULL')
          ) {
            highestLock = higherLock(highestLock, 'ACCESS EXCLUSIVE');
            if (!isLockTimeoutActive()) {
              if (!sawHighRiskLockWithoutTimeout) firstUnprotectedLockLine = stmt.lineStart;
              sawHighRiskLockWithoutTimeout = true;
            }
            passthroughDdl.push({
              sql: `${actionSql};`,
              runInTransaction: true,
              lockLevel: 'ACCESS EXCLUSIVE',
            });
            continue;
          }
        }

        // 10e. ADD [CONSTRAINT name] FOREIGN KEY / CHECK / UNIQUE / PRIMARY KEY / COLUMN
        if (a0 === 'ADD') {
          let actCursor = 1;
          let constraintName = '';
          let constraintSqlName = '';
          let isExplicitConstraint = false;

          if (action[actCursor]?.upper === 'CONSTRAINT' && action[actCursor + 1]) {
            constraintName = normalizeIdentifier(action[actCursor + 1].value);
            constraintSqlName = formatTokenIdent(action[actCursor + 1]);
            actCursor += 2;
            isExplicitConstraint = true;
          }

          const head = action[actCursor]?.upper ?? '';
          const hasNotValid = action.some(
            (t, i) => t.upper === 'NOT' && action[i + 1]?.upper === 'VALID',
          );

          // ADD FOREIGN KEY (preserves composite keys, ON DELETE, ON UPDATE, DEFERRABLE!)
          if (head === 'FOREIGN' && action[actCursor + 1]?.upper === 'KEY') {
            const fkOpen = action.findIndex((t, i) => i > actCursor && t.value === '(');
            const fkClose = fkOpen !== -1 ? findMatchingParen(action, fkOpen) : -1;
            const fromCol =
              fkOpen !== -1 && action[fkOpen + 1]
                ? normalizeIdentifier(action[fkOpen + 1].value)
                : 'fk_col';
            const refIdx = action.findIndex((t, i) => i > fkClose && t.upper === 'REFERENCES');
            const targetRef = refIdx !== -1 ? readQualifiedName(action, refIdx + 1) : null;
            const targetTable = targetRef?.fullName ?? 'parent_table';
            let targetCol = 'id';
            if (
              targetRef &&
              action[targetRef.nextIndex]?.value === '(' &&
              action[targetRef.nextIndex + 1]
            ) {
              targetCol = normalizeIdentifier(action[targetRef.nextIndex + 1].value);
            }
            const cname =
              constraintName || sanitizeLocalIdent(`fk_${tableName}_${fromCol}_${targetTable}`);
            const cnameSql = constraintSqlName || cname;

            // Update chronological FK graph
            ensureTable(catalog, targetTable, targetRef?.sqlName);
            addForeignKey(catalog, {
              constraintName: cname,
              fromTable: tableName,
              fromColumn: fromCol,
              toTable: targetTable,
              toColumn: targetCol,
              source: 'migration',
            });

            // Capture full FOREIGN KEY (...) REFERENCES ... [ON DELETE ...] [DEFERRABLE ...] clause
            const fkDefinitionSql = tokensToSql(action.slice(actCursor));

            if (!hasNotValid) {
              const isPartitionedRef = Boolean(tableMeta.isPartitioned);
              pushFinding({
                ruleCode: 'PG_LOCK_FK_WITHOUT_NOT_VALID',
                title: `ADD FOREIGN KEY ${tableName}.${fromCol} -> ${targetTable} locks both tables`,
                severity: 'CRITICAL',
                lockLevel: 'SHARE ROW EXCLUSIVE',
                tableName,
                tableSqlName,
                secondaryTables: [targetTable],
                columnName: fromCol,
                constraintName: cname,
                constraintSqlName: cnameSql,
                fkTargetTable: targetTable,
                fkTargetColumn: targetCol,
                fkDefinitionSql,
                stmtIndex: stmt.index,
                lineStart: stmt.lineStart,
                lineEnd: stmt.lineEnd,
                sqlSnippet: actionSql,
                tableRewrite: false,
                fullTableScan: true,
                rollingDeployBreak: false,
                requiresManualDbaReview: isPartitionedRef,
                autoRewritable: !isPartitionedRef,
                explanation: isPartitionedRef
                  ? `Adding foreign key ${cname} on partitioned table ${tableName} locks both tables, and PostgreSQL forbids ADD CONSTRAINT ... FOREIGN KEY ... NOT VALID on partitioned tables (SQLSTATE 42809).`
                  : `Adding foreign key ${cname} without NOT VALID acquires SHARE ROW EXCLUSIVE on BOTH ${tableName} AND ${targetTable} while scanning ${tableName}, blocking all writes on both tables simultaneously.`,
                recommendation: isPartitionedRef
                  ? `Add NOT VALID foreign keys per leaf partition or schedule a brief lock_timeout-guarded maintenance window on partitioned table ${tableName}.`
                  : `Phase 1: ADD CONSTRAINT ${cnameSql} ${fkDefinitionSql} NOT VALID (brief lock, no scan). Phase 3: ALTER TABLE ${tableSqlName} VALIDATE CONSTRAINT ${cnameSql} (SHARE UPDATE EXCLUSIVE).`,
                pgVersionNotes: `PostgreSQL ${pgVersion} ${isPartitionedRef ? 'rejects NOT VALID foreign keys on partitioned tables (SQLSTATE 42809).' : 'acquires SHARE ROW EXCLUSIVE on both referencing and referenced tables during ADD FOREIGN KEY, and drops validation to SHARE UPDATE EXCLUSIVE when split via NOT VALID + VALIDATE CONSTRAINT.'}`,
              });
            } else {
              highestLock = higherLock(highestLock, 'SHARE ROW EXCLUSIVE');
              if (!isLockTimeoutActive()) {
                if (!sawHighRiskLockWithoutTimeout) firstUnprotectedLockLine = stmt.lineStart;
                sawHighRiskLockWithoutTimeout = true;
              }
              passthroughDdl.push({
                sql: `${actionSql};`,
                runInTransaction: true,
                lockLevel: 'SHARE ROW EXCLUSIVE',
              });
            }
            continue;
          }

          // ADD CHECK
          if (head === 'CHECK') {
            const chkOpen = action.findIndex((t, i) => i > actCursor && t.value === '(');
            const chkClose =
              chkOpen !== -1 ? findMatchingParen(action, chkOpen) : action.length - 1;
            const checkExpr =
              chkOpen !== -1 ? tokensToSql(action.slice(chkOpen + 1, chkClose)) : '';
            const cname = constraintName || sanitizeLocalIdent(`chk_${tableName}_rule`);
            const cnameSql = constraintSqlName || cname;

            // Update chronological CHECK catalog
            if (chkOpen !== -1) {
              const nnCol = extractCheckNotNullColumn(action.slice(chkOpen, chkClose + 1));
              if (nnCol) {
                tableMeta.checkNotNullConstraints.push({
                  constraintName: cname,
                  columnName: nnCol,
                  validated: !hasNotValid,
                });
                if (!hasNotValid && !tableMeta.checkNotNullColumns.includes(nnCol)) {
                  tableMeta.checkNotNullColumns.push(nnCol);
                }
              }
            }

            if (!hasNotValid) {
              pushFinding({
                ruleCode: 'PG_LOCK_CHECK_WITHOUT_NOT_VALID',
                title: `ADD CHECK (${cname}) on ${tableName} scans table under ACCESS EXCLUSIVE`,
                severity: 'CRITICAL',
                lockLevel: 'ACCESS EXCLUSIVE',
                tableName,
                tableSqlName,
                secondaryTables: [],
                constraintName: cname,
                constraintSqlName: cnameSql,
                checkExpression: checkExpr,
                lineStart: stmt.lineStart,
                lineEnd: stmt.lineEnd,
                sqlSnippet: actionSql,
                tableRewrite: false,
                fullTableScan: true,
                rollingDeployBreak: false,
                requiresManualDbaReview: false,
                autoRewritable: true,
                explanation: `ADD CONSTRAINT ${cname} CHECK (...) without NOT VALID performs a full-table scan of ${tableName} while holding ACCESS EXCLUSIVE, blocking all reads and writes.`,
                recommendation: `Split into ADD CONSTRAINT ${cnameSql} CHECK (${checkExpr}) NOT VALID in Phase 1 and VALIDATE CONSTRAINT ${cnameSql} in Phase 3.`,
                pgVersionNotes: `PostgreSQL ${pgVersion} validates NOT VALID CHECK constraints with SHARE UPDATE EXCLUSIVE.`,
              });
            } else {
              highestLock = higherLock(highestLock, 'ACCESS EXCLUSIVE');
              if (!isLockTimeoutActive()) {
                if (!sawHighRiskLockWithoutTimeout) firstUnprotectedLockLine = stmt.lineStart;
                sawHighRiskLockWithoutTimeout = true;
              }
              passthroughDdl.push({
                sql: `${actionSql};`,
                runInTransaction: true,
                lockLevel: 'ACCESS EXCLUSIVE',
              });
            }
            continue;
          }

          // ADD UNIQUE / PRIMARY KEY
          if (head === 'UNIQUE' || (head === 'PRIMARY' && action[actCursor + 1]?.upper === 'KEY')) {
            const usesExistingIndex = action.some(
              (t, i) => t.upper === 'USING' && action[i + 1]?.upper === 'INDEX',
            );
            const hasNullsNotDistinct = action.some(
              (t, i) =>
                t.upper === 'NULLS' &&
                action[i + 1]?.upper === 'NOT' &&
                action[i + 2]?.upper === 'DISTINCT',
            );
            const uOpen = action.findIndex((t, i) => i > actCursor && t.value === '(');
            const uClose = uOpen !== -1 ? findMatchingParen(action, uOpen) : -1;
            const cols = uOpen !== -1 ? tokensToSql(action.slice(uOpen + 1, uClose)) : 'id';
            const cname =
              constraintName || sanitizeLocalIdent(`uq_${tableName}_${cols}`);
            const cnameSql = constraintSqlName || cname;

            if (!usesExistingIndex) {
              pushFinding({
                ruleCode: 'PG_LOCK_UNIQUE_WITHOUT_USING_INDEX',
                title: `ADD ${head} constraint on ${tableName} builds blocking index under ACCESS EXCLUSIVE`,
                severity: 'CRITICAL',
                lockLevel: 'ACCESS EXCLUSIVE',
                tableName,
                tableSqlName,
                secondaryTables: [],
                constraintName: cname,
                constraintSqlName: cnameSql,
                indexColumns: cols,
                indexUnique: true,
                indexNullsNotDistinct: hasNullsNotDistinct,
                lineStart: stmt.lineStart,
                lineEnd: stmt.lineEnd,
                sqlSnippet: actionSql,
                tableRewrite: false,
                fullTableScan: true,
                rollingDeployBreak: false,
                requiresManualDbaReview: false,
                autoRewritable: true,
                explanation: `ADD ${head} without USING INDEX builds the backing unique index while holding ACCESS EXCLUSIVE on ${tableName}, blocking all reads and writes.`,
                recommendation: `Build the index online with CREATE UNIQUE INDEX CONCURRENTLY ${sanitizeLocalIdent(`${cname}_idx`)} ON ${tableSqlName} (${cols})${hasNullsNotDistinct ? ' NULLS NOT DISTINCT' : ''}, then attach via ADD CONSTRAINT ${cnameSql} ${head === 'PRIMARY' ? 'PRIMARY KEY' : 'UNIQUE'} USING INDEX ${sanitizeLocalIdent(`${cname}_idx`)}.`,
                pgVersionNotes: `PostgreSQL ${pgVersion} supports attaching a concurrently built unique index via USING INDEX in milliseconds.`,
              });
            } else {
              highestLock = higherLock(highestLock, 'ACCESS EXCLUSIVE');
              if (!isLockTimeoutActive()) {
                if (!sawHighRiskLockWithoutTimeout) firstUnprotectedLockLine = stmt.lineStart;
                sawHighRiskLockWithoutTimeout = true;
              }
              passthroughDdl.push({
                sql: `${actionSql};`,
                runInTransaction: true,
                lockLevel: 'ACCESS EXCLUSIVE',
              });
            }
            continue;
          }

          // ADD [COLUMN] [IF NOT EXISTS] col type ...
          if (!isExplicitConstraint) {
            let cIdx = 1;
            if (action[cIdx]?.upper === 'COLUMN') cIdx++;
            if (
              action[cIdx]?.upper === 'IF' &&
              action[cIdx + 1]?.upper === 'NOT' &&
              action[cIdx + 2]?.upper === 'EXISTS'
            ) {
              cIdx += 3;
            }
            const colTok = action[cIdx];
            const colName = colTok ? normalizeIdentifier(colTok.value) : 'new_col';
            const colSqlName = colTok ? formatTokenIdent(colTok) : colName;
            const rest = action.slice(cIdx + 1);

            const constraintKeywords = new Set([
              'NOT',
              'NULL',
              'DEFAULT',
              'PRIMARY',
              'UNIQUE',
              'CHECK',
              'REFERENCES',
              'CONSTRAINT',
              'GENERATED',
              'COLLATE',
            ]);
            const typeTokens: Token[] = [];
            let tIdx = 0;
            let depth = 0;
            while (tIdx < rest.length) {
              if (rest[tIdx].value === '(') depth++;
              else if (rest[tIdx].value === ')') depth = Math.max(0, depth - 1);
              if (depth === 0 && constraintKeywords.has(rest[tIdx].upper)) break;
              typeTokens.push(rest[tIdx]);
              tIdx++;
            }
            const colType = tokensToSql(typeTokens) || 'text';
            const colTypeLower = colType.toLowerCase();
            const isSerialType =
              colTypeLower === 'serial' ||
              colTypeLower === 'bigserial' ||
              colTypeLower === 'smallserial' ||
              colTypeLower === 'serial4' ||
              colTypeLower === 'serial8' ||
              colTypeLower === 'serial2';
            const colRest = rest.slice(tIdx);

            const hasNotNull = colRest.some(
              (t, idx2) => t.upper === 'NOT' && colRest[idx2 + 1]?.upper === 'NULL',
            );
            const hasPrimaryKey = colRest.some(
              (t, idx2) => t.upper === 'PRIMARY' && colRest[idx2 + 1]?.upper === 'KEY',
            );
            const hasGeneratedStored =
              colRest.some((t) => t.upper === 'GENERATED') &&
              colRest.some((t) => t.upper === 'STORED');
            const hasGeneratedIdentity =
              colRest.some((t) => t.upper === 'GENERATED') &&
              colRest.some((t) => t.upper === 'IDENTITY');
            const defaultIdx = colRest.findIndex((t) => t.upper === 'DEFAULT');
            const hasUnique = colRest.some((t) => t.upper === 'UNIQUE');
            const refIdx = colRest.findIndex((t) => t.upper === 'REFERENCES');

            let defaultExpr = '';
            let defaultVol: DefaultVolatility = 'safe';
            let unknownFnName: string | undefined;
            if (defaultIdx !== -1) {
              const exprTokens: Token[] = [];
              let d = 0;
              for (let j = defaultIdx + 1; j < colRest.length; j++) {
                if (colRest[j].value === '(') d++;
                else if (colRest[j].value === ')') d = Math.max(0, d - 1);
                if (
                  d === 0 &&
                  ['NOT', 'NULL', 'UNIQUE', 'PRIMARY', 'CHECK', 'REFERENCES', 'CONSTRAINT'].includes(
                    colRest[j].upper,
                  )
                ) {
                  break;
                }
                exprTokens.push(colRest[j]);
              }
              defaultExpr = tokensToSql(exprTokens);
              const classified = classifyDefaultVolatility(exprTokens);
              defaultVol = classified.volatility;
              unknownFnName = classified.funcName;
            }

            let emittedColumnFinding = false;

            // SERIAL / BIGSERIAL / SMALLSERIAL / GENERATED AS IDENTITY
            if (isSerialType || hasGeneratedIdentity) {
              const baseInt =
                colTypeLower === 'bigserial' || colTypeLower === 'serial8'
                  ? 'BIGINT'
                  : colTypeLower === 'smallserial' || colTypeLower === 'serial2'
                    ? 'SMALLINT'
                    : 'INTEGER';
              const seqName = sanitizeLocalIdent(`${tableName}_${colName}_seq`);
              const seqDefaultExpr = `nextval('${seqName}')`;
              // Fail closed if GENERATED AS IDENTITY (preserving is_identity=YES requires ADD GENERATED AS IDENTITY post-backfill)
              // OR if combined with inline PRIMARY KEY (cannot safely drop/skip PRIMARY KEY constraint).
              const needsManual = hasGeneratedIdentity || hasPrimaryKey;
              pushFinding({
                ruleCode: 'PG_LOCK_VOLATILE_DEFAULT_REWRITE',
                title: `ADD COLUMN ${tableName}.${colName} (${hasGeneratedIdentity ? 'IDENTITY' : colType}${hasPrimaryKey ? ' PRIMARY KEY' : ''}) forces full-table rewrite`,
                severity: 'CRITICAL',
                lockLevel: 'ACCESS EXCLUSIVE',
                tableName,
                tableSqlName,
                secondaryTables: [],
                columnName: colName,
                columnSqlName: colSqlName,
                newDataType: isSerialType ? baseInt : colType,
                defaultExpression: seqDefaultExpr,
                hasNotNull: true,
                isSerialType: true,
                sequenceName: seqName,
                stmtIndex: stmt.index,
                lineStart: stmt.lineStart,
                lineEnd: stmt.lineEnd,
                sqlSnippet: actionSql,
                tableRewrite: true,
                fullTableScan: true,
                rollingDeployBreak: true,
                requiresManualDbaReview: needsManual,
                autoRewritable: !needsManual,
                explanation: `${isSerialType ? colType.toUpperCase() : 'GENERATED AS IDENTITY'} implicitly attaches a volatile sequence nextval() default and NOT NULL constraint, forcing PostgreSQL to rewrite every row of ${tableName} under ACCESS EXCLUSIVE.${hasPrimaryKey ? ' Inline PRIMARY KEY also builds a blocking unique index and requires explicit PK attachment via USING INDEX.' : ''}${hasGeneratedIdentity ? ' Preserving SQL-standard IDENTITY metadata (is_identity=YES) requires ALTER COLUMN ... ADD GENERATED AS IDENTITY after backfill.' : ''}`,
                recommendation: needsManual
                  ? `Add nullable ${colSqlName} ${isSerialType ? baseInt : colType}, backfill unique sequence values in batches, validate NOT NULL, ${hasGeneratedIdentity ? 'attach ADD GENERATED AS IDENTITY + setval, ' : ''}${hasPrimaryKey ? 'build CREATE UNIQUE INDEX CONCURRENTLY, and attach PRIMARY KEY USING INDEX' : 'then cut over'}.`
                  : `Create sequence ${seqName}, add nullable ${colSqlName} ${isSerialType ? baseInt : colType} in Phase 1, backfill in batches in Phase 2, then validate NOT NULL and bind sequence ownership in Phase 3.`,
                pgVersionNotes: `PostgreSQL ${pgVersion} cannot use fast defaults for SERIAL or IDENTITY columns on populated tables and rewrites the heap under ACCESS EXCLUSIVE.`,
              });
              emittedColumnFinding = true;
            } else if (hasGeneratedStored) {
              const asIdx = colRest.findIndex((t) => t.upper === 'AS');
              const genOpen =
                asIdx !== -1 ? colRest.findIndex((t, i) => i > asIdx && t.value === '(') : -1;
              const genClose = genOpen !== -1 ? findMatchingParen(colRest, genOpen) : -1;
              const generatedExpression =
                genOpen !== -1 && genClose > genOpen
                  ? tokensToSql(colRest.slice(genOpen + 1, genClose))
                  : undefined;

              pushFinding({
                ruleCode: 'PG_LOCK_GENERATED_STORED_REWRITE',
                title: `ADD COLUMN ${tableName}.${colName} GENERATED ALWAYS AS ... STORED rewrites table`,
                severity: 'CRITICAL',
                lockLevel: 'ACCESS EXCLUSIVE',
                tableName,
                tableSqlName,
                secondaryTables: [],
                columnName: colName,
                columnSqlName: colSqlName,
                newDataType: colType,
                generatedExpression,
                hasNotNull,
                stmtIndex: stmt.index,
                lineStart: stmt.lineStart,
                lineEnd: stmt.lineEnd,
                sqlSnippet: actionSql,
                tableRewrite: true,
                fullTableScan: true,
                rollingDeployBreak: false,
                // Replacing a STORED generated column with a plain column requires a trigger to keep values updated on future writes
                requiresManualDbaReview: true,
                autoRewritable: false,
                explanation: `Adding a STORED generated column forces PostgreSQL to rewrite the entire ${tableName} heap while holding ACCESS EXCLUSIVE. Converting it to a regular column online requires a BEFORE INSERT OR UPDATE trigger so subsequent row updates stay synchronized.`,
                recommendation: `Add nullable ${colSqlName} ${colType} plus a synchronization trigger computing (${generatedExpression ?? 'expression'}), backfill existing rows in batches, or run during a DBA-approved maintenance window.`,
                pgVersionNotes: `PostgreSQL ${pgVersion} requires a full-table rewrite under ACCESS EXCLUSIVE for ADD COLUMN ... GENERATED ALWAYS AS (...) STORED.`,
              });
              emittedColumnFinding = true;
            } else if (defaultIdx !== -1 && defaultVol === 'volatile') {
              pushFinding({
                ruleCode: 'PG_LOCK_VOLATILE_DEFAULT_REWRITE',
                title: `ADD COLUMN ${tableName}.${colName} with volatile DEFAULT (${defaultExpr}) forces full-table rewrite`,
                severity: 'CRITICAL',
                lockLevel: 'ACCESS EXCLUSIVE',
                tableName,
                tableSqlName,
                secondaryTables: [],
                columnName: colName,
                columnSqlName: colSqlName,
                newDataType: colType,
                defaultExpression: defaultExpr,
                hasNotNull,
                lineStart: stmt.lineStart,
                lineEnd: stmt.lineEnd,
                sqlSnippet: actionSql,
                tableRewrite: true,
                fullTableScan: true,
                rollingDeployBreak: hasNotNull,
                requiresManualDbaReview: false,
                autoRewritable: true,
                explanation: `Because ${defaultExpr} is VOLATILE, PostgreSQL cannot use the PG 11+ fast default optimization. It rewrites every row of ${tableName} under ACCESS EXCLUSIVE, causing total read and write downtime.`,
                recommendation: `Phase 1: ADD COLUMN ${colSqlName} ${colType} (nullable, no volatile default) + SET DEFAULT ${defaultExpr} for new rows. Phase 2: backfill existing NULLs in batches.${hasNotNull ? ' Phase 3: validate CHECK NOT NULL and SET NOT NULL.' : ''}`,
                pgVersionNotes: `PostgreSQL ${pgVersion} fast-default optimization applies ONLY to non-volatile defaults; volatile defaults (${defaultExpr}) trigger a full heap rewrite.`,
              });
              emittedColumnFinding = true;
            } else if (defaultIdx !== -1 && defaultVol === 'unknown_function') {
              pushFinding({
                ruleCode: 'PG_LOCK_UNKNOWN_DEFAULT_VOLATILITY',
                title: `ADD COLUMN ${tableName}.${colName} calls custom DEFAULT function ${unknownFnName}() with unverified volatility`,
                severity: 'CRITICAL',
                lockLevel: 'ACCESS EXCLUSIVE',
                tableName,
                tableSqlName,
                secondaryTables: [],
                columnName: colName,
                columnSqlName: colSqlName,
                newDataType: colType,
                defaultExpression: defaultExpr,
                hasNotNull,
                lineStart: stmt.lineStart,
                lineEnd: stmt.lineEnd,
                sqlSnippet: actionSql,
                tableRewrite: true,
                fullTableScan: true,
                rollingDeployBreak: hasNotNull,
                requiresManualDbaReview: true,
                autoRewritable: false,
                explanation: `Custom function ${unknownFnName}() is not a built-in IMMUTABLE/STABLE function. If defined as VOLATILE in pg_proc (PostgreSQL's default for functions), ADD COLUMN rewrites the entire ${tableName} heap under ACCESS EXCLUSIVE. LockSmith fails closed.`,
                recommendation: `Verify provolatile in pg_proc for ${unknownFnName}(), or split into nullable ADD COLUMN + SET DEFAULT + batched backfill.`,
                pgVersionNotes: `PostgreSQL ${pgVersion} treats user-defined functions as VOLATILE by default unless explicitly declared IMMUTABLE or STABLE.`,
              });
              emittedColumnFinding = true;
            } else if (hasNotNull && defaultIdx === -1) {
              pushFinding({
                ruleCode: 'PG_LOCK_ADD_NOT_NULL_NO_DEFAULT',
                title: `ADD COLUMN ${tableName}.${colName} NOT NULL without DEFAULT fails on populated tables`,
                severity: 'CRITICAL',
                lockLevel: 'ACCESS EXCLUSIVE',
                tableName,
                tableSqlName,
                secondaryTables: [],
                columnName: colName,
                columnSqlName: colSqlName,
                newDataType: colType,
                hasNotNull: true,
                lineStart: stmt.lineStart,
                lineEnd: stmt.lineEnd,
                sqlSnippet: actionSql,
                tableRewrite: false,
                fullTableScan: true,
                rollingDeployBreak: true,
                requiresManualDbaReview: false,
                autoRewritable: true,
                explanation: `Adding NOT NULL column ${tableName}.${colName} without a DEFAULT immediately fails if ${tableName} has any existing rows and breaks N-1 inserts.`,
                recommendation:
                  'Add the column nullable in Phase 1, backfill in Phase 2, and enforce NOT NULL via NOT VALID CHECK + VALIDATE CONSTRAINT in Phase 3.',
                pgVersionNotes: `PostgreSQL ${pgVersion} rejects ADD COLUMN ... NOT NULL without DEFAULT on non-empty tables.`,
              });
              emittedColumnFinding = true;
            } else {
              // Fast PG 11+ metadata-only ADD COLUMN (safe): preserve in passthroughDdl!
              highestLock = higherLock(highestLock, 'ACCESS EXCLUSIVE');
              if (!isLockTimeoutActive()) {
                if (!sawHighRiskLockWithoutTimeout) firstUnprotectedLockLine = stmt.lineStart;
                sawHighRiskLockWithoutTimeout = true;
              }
              if (!hasUnique && !hasPrimaryKey && refIdx === -1) {
                passthroughDdl.push({
                  sql: `${actionSql};`,
                  runInTransaction: true,
                  lockLevel: 'ACCESS EXCLUSIVE',
                });
              }
            }

            if (hasPrimaryKey && !isSerialType && !hasGeneratedIdentity) {
              pushFinding({
                ruleCode: 'PG_LOCK_UNIQUE_IMPLICIT_INDEX',
                title: `Inline PRIMARY KEY on ADD COLUMN ${tableName}.${colName} builds blocking index under ACCESS EXCLUSIVE`,
                severity: 'CRITICAL',
                lockLevel: 'ACCESS EXCLUSIVE',
                tableName,
                tableSqlName,
                secondaryTables: [],
                columnName: colName,
                columnSqlName: colSqlName,
                indexColumns: colSqlName,
                indexUnique: true,
                lineStart: stmt.lineStart,
                lineEnd: stmt.lineEnd,
                sqlSnippet: actionSql,
                tableRewrite: false,
                fullTableScan: true,
                rollingDeployBreak: true,
                requiresManualDbaReview: true,
                autoRewritable: false,
                explanation: `Adding a column with inline PRIMARY KEY forces NOT NULL + synchronous unique index creation under ACCESS EXCLUSIVE on ${tableName}.`,
                recommendation: `Add nullable ${colSqlName}, backfill unique values, validate NOT NULL, build CREATE UNIQUE INDEX CONCURRENTLY, then attach PRIMARY KEY USING INDEX.`,
                pgVersionNotes: `PostgreSQL ${pgVersion} builds inline PRIMARY KEY indexes synchronously under ACCESS EXCLUSIVE.`,
              });
            }

            if (hasUnique) {
              pushFinding({
                ruleCode: 'PG_LOCK_UNIQUE_IMPLICIT_INDEX',
                title: `Inline UNIQUE on ${tableName}.${colName} builds non-concurrent index under ACCESS EXCLUSIVE`,
                severity: 'CRITICAL',
                lockLevel: 'ACCESS EXCLUSIVE',
                tableName,
                tableSqlName,
                secondaryTables: [],
                columnName: colName,
                columnSqlName: colSqlName,
                indexColumns: colSqlName,
                indexUnique: true,
                lineStart: stmt.lineStart,
                lineEnd: stmt.lineEnd,
                sqlSnippet: actionSql,
                tableRewrite: false,
                fullTableScan: true,
                rollingDeployBreak: false,
                requiresManualDbaReview: false,
                autoRewritable: true,
                explanation: `Inline UNIQUE on ADD COLUMN builds an index while holding ACCESS EXCLUSIVE on ${tableName}.`,
                recommendation: `Add the column without UNIQUE, build CREATE UNIQUE INDEX CONCURRENTLY, then attach via ADD CONSTRAINT ... UNIQUE USING INDEX.`,
                pgVersionNotes: `PostgreSQL ${pgVersion} builds inline UNIQUE indexes synchronously under ACCESS EXCLUSIVE.`,
              });
              if (!emittedColumnFinding) {
                passthroughDdl.push({
                  sql: `ALTER TABLE ${tableSqlName} ADD COLUMN IF NOT EXISTS ${colSqlName} ${colType};`,
                  runInTransaction: true,
                  lockLevel: 'ACCESS EXCLUSIVE',
                });
              }
            }

            if (refIdx !== -1) {
              const targetRef = readQualifiedName(colRest, refIdx + 1);
              const targetTable = targetRef?.fullName ?? 'parent_table';
              let targetCol = 'id';
              if (
                targetRef &&
                colRest[targetRef.nextIndex]?.value === '(' &&
                colRest[targetRef.nextIndex + 1]
              ) {
                targetCol = normalizeIdentifier(colRest[targetRef.nextIndex + 1].value);
              }
              const cname = sanitizeLocalIdent(`fk_${tableName}_${colName}_${targetTable}`);
              ensureTable(catalog, targetTable, targetRef?.sqlName);
              addForeignKey(catalog, {
                constraintName: cname,
                fromTable: tableName,
                fromColumn: colName,
                toTable: targetTable,
                toColumn: targetCol,
                source: 'migration',
              });
              const refClauseSql = tokensToSql(colRest.slice(refIdx));
              pushFinding({
                ruleCode: 'PG_LOCK_FK_WITHOUT_NOT_VALID',
                title: `Inline REFERENCES ${tableName}.${colName} -> ${targetTable} locks both tables`,
                severity: 'HIGH',
                lockLevel: 'SHARE ROW EXCLUSIVE',
                tableName,
                tableSqlName,
                secondaryTables: [targetTable],
                columnName: colName,
                columnSqlName: colSqlName,
                constraintName: cname,
                constraintSqlName: cname,
                fkTargetTable: targetTable,
                fkTargetColumn: targetCol,
                fkDefinitionSql: `FOREIGN KEY (${colSqlName}) ${refClauseSql}`,
                lineStart: stmt.lineStart,
                lineEnd: stmt.lineEnd,
                sqlSnippet: actionSql,
                tableRewrite: false,
                fullTableScan: true,
                rollingDeployBreak: false,
                requiresManualDbaReview: false,
                autoRewritable: true,
                explanation: `Inline REFERENCES creates a validated foreign key immediately, acquiring SHARE ROW EXCLUSIVE on both ${tableName} and ${targetTable}.`,
                recommendation: `Add column first, then ADD CONSTRAINT ${cname} FOREIGN KEY (${colSqlName}) ${refClauseSql} NOT VALID, and VALIDATE CONSTRAINT in Phase 3.`,
                pgVersionNotes: `PostgreSQL ${pgVersion} locks both child and parent tables during inline FK creation.`,
              });
              if (!emittedColumnFinding) {
                passthroughDdl.push({
                  sql: `ALTER TABLE ${tableSqlName} ADD COLUMN IF NOT EXISTS ${colSqlName} ${colType};`,
                  runInTransaction: true,
                  lockLevel: 'ACCESS EXCLUSIVE',
                });
              }
            }
            continue;
          }
        }

        // 10f. ATTACH / DETACH PARTITION
        if (a0 === 'DETACH' && a1 === 'PARTITION') {
          const isConcurrent = action.some((t) => t.upper === 'CONCURRENTLY');
          if (!isConcurrent) {
            pushFinding({
              ruleCode: 'PG_LOCK_DETACH_PARTITION_NOT_CONCURRENT',
              title: `DETACH PARTITION on ${tableName} without CONCURRENTLY acquires ACCESS EXCLUSIVE`,
              severity: 'CRITICAL',
              lockLevel: 'ACCESS EXCLUSIVE',
              tableName,
              tableSqlName,
              secondaryTables: [],
              lineStart: stmt.lineStart,
              lineEnd: stmt.lineEnd,
              sqlSnippet: actionSql,
              tableRewrite: false,
              fullTableScan: false,
              rollingDeployBreak: false,
              requiresManualDbaReview: false,
              autoRewritable: true,
              explanation: `DETACH PARTITION without CONCURRENTLY acquires ACCESS EXCLUSIVE on parent table ${tableName}, blocking all queries across every partition.`,
              recommendation: `Use ALTER TABLE ${tableSqlName} DETACH PARTITION ... CONCURRENTLY outside a transaction block.`,
              pgVersionNotes: `PostgreSQL 14+ (including PG ${pgVersion}) supports DETACH PARTITION CONCURRENTLY using SHARE UPDATE EXCLUSIVE.`,
            });
          } else if (inTransaction) {
            pushFinding({
              ruleCode: 'PG_LOCK_CONCURRENT_IN_TX',
              title: `DETACH PARTITION CONCURRENTLY inside transaction block on ${tableName}`,
              severity: 'CRITICAL',
              lockLevel: 'SHARE UPDATE EXCLUSIVE',
              tableName,
              tableSqlName,
              secondaryTables: [],
              concurrentStmtKind: 'DETACH_PARTITION',
              lineStart: stmt.lineStart,
              lineEnd: stmt.lineEnd,
              sqlSnippet: actionSql,
              tableRewrite: false,
              fullTableScan: false,
              rollingDeployBreak: false,
              requiresManualDbaReview: false,
              autoRewritable: true,
              explanation:
                'DETACH PARTITION CONCURRENTLY cannot execute inside an explicit transaction block.',
              recommendation: 'Run DETACH PARTITION CONCURRENTLY outside BEGIN/COMMIT.',
              pgVersionNotes: `PostgreSQL ${pgVersion} requires DETACH PARTITION CONCURRENTLY to run outside a transaction.`,
            });
          } else {
            highestLock = higherLock(highestLock, 'SHARE UPDATE EXCLUSIVE');
            passthroughDdl.push({
              sql: `${actionSql};`,
              runInTransaction: false,
              lockLevel: 'SHARE UPDATE EXCLUSIVE',
            });
          }
          continue;
        }

        if (a0 === 'ATTACH' && a1 === 'PARTITION') {
          const childRef = readQualifiedName(action, 2);
          const childTable = childRef?.fullName;
          pushFinding({
            ruleCode: 'PG_LOCK_ATTACH_PARTITION',
            title: `ATTACH PARTITION on ${tableName} acquires ACCESS EXCLUSIVE on child${childTable ? ` (${childTable})` : ''} and default partition`,
            severity: 'HIGH',
            lockLevel: 'ACCESS EXCLUSIVE',
            tableName,
            tableSqlName,
            secondaryTables: childTable ? [childTable] : [],
            lineStart: stmt.lineStart,
            lineEnd: stmt.lineEnd,
            sqlSnippet: actionSql,
            tableRewrite: false,
            fullTableScan: true,
            rollingDeployBreak: false,
            requiresManualDbaReview: false,
            autoRewritable: false,
            explanation: `ATTACH PARTITION acquires SHARE UPDATE EXCLUSIVE on parent ${tableName}, ACCESS EXCLUSIVE on incoming partition ${childTable ?? 'child'}, and ACCESS EXCLUSIVE on any default partition while validating bounds.`,
            recommendation:
              'Pre-validate a matching CHECK constraint on the incoming child table before running ATTACH PARTITION to skip the scan, and guard with SET lock_timeout.',
            pgVersionNotes: `PostgreSQL ${pgVersion} acquires ACCESS EXCLUSIVE on the attached partition and default partition during ATTACH PARTITION.`,
          });
          passthroughDdl.push({
            sql: `${actionSql};`,
            runInTransaction: true,
            lockLevel: 'ACCESS EXCLUSIVE',
          });
          continue;
        }

        // 10g. DROP CONSTRAINT -> brief ACCESS EXCLUSIVE + update chronological catalog
        if (a0 === 'DROP' && a1 === 'CONSTRAINT') {
          let cIdx = 2;
          if (action[cIdx]?.upper === 'IF' && action[cIdx + 1]?.upper === 'EXISTS') cIdx += 2;
          const droppedName = action[cIdx] ? normalizeIdentifier(action[cIdx].value) : undefined;
          if (droppedName) {
            dropCheckConstraintFromTable(tableMeta, droppedName);
          }
          highestLock = higherLock(highestLock, 'ACCESS EXCLUSIVE');
          if (!isLockTimeoutActive()) {
            if (!sawHighRiskLockWithoutTimeout) firstUnprotectedLockLine = stmt.lineStart;
            sawHighRiskLockWithoutTimeout = true;
          }
          passthroughDdl.push({
            sql: `${actionSql};`,
            runInTransaction: true,
            lockLevel: 'ACCESS EXCLUSIVE',
            tableName,
            dropsConstraint: droppedName,
            stmtIndex: stmt.index,
          });
          continue;
        }

        // 10h. Fail-closed on unrecognized ALTER TABLE action
        pushFinding({
          ruleCode: 'PG_UNKNOWN_ALTER_ACTION',
          title: `Unrecognized ALTER TABLE action on ${tableName} requires DBA review`,
          severity: 'HIGH',
          lockLevel: 'ACCESS EXCLUSIVE',
          tableName,
          tableSqlName,
          secondaryTables: [],
          lineStart: stmt.lineStart,
          lineEnd: stmt.lineEnd,
          sqlSnippet: actionSql,
          tableRewrite: false,
          fullTableScan: false,
          rollingDeployBreak: false,
          requiresManualDbaReview: true,
          autoRewritable: false,
          explanation: `LockSmith could not prove an online lock mode for "${tokensToSql(action).slice(0, 80)}". Failing closed to ACCESS EXCLUSIVE.`,
          recommendation:
            'Verify PostgreSQL lock behavior against staging with pg_locks before production rollout.',
          pgVersionNotes: `PostgreSQL ${pgVersion} ALTER TABLE actions default to ACCESS EXCLUSIVE unless explicitly reduced.`,
        });
      }
      continue;
    }

    // 11. ALTER TYPE
    if (t0 === 'ALTER' && t1 === 'TYPE') {
      const upperSql = stmt.rawSql.toUpperCase();
      if (upperSql.includes('RENAME VALUE') || upperSql.includes('RENAME ATTRIBUTE')) {
        pushFinding({
          ruleCode: 'PG_ROLLING_DEPLOY_ALTER_TYPE',
          title: 'ALTER TYPE RENAME breaks running application code',
          severity: 'HIGH',
          lockLevel: 'ACCESS EXCLUSIVE',
          tableName: null,
          secondaryTables: [],
          lineStart: stmt.lineStart,
          lineEnd: stmt.lineEnd,
          sqlSnippet: stmt.rawSql,
          tableRewrite: false,
          fullTableScan: false,
          rollingDeployBreak: true,
          requiresManualDbaReview: true,
          autoRewritable: false,
          explanation:
            'Renaming an enum value or composite attribute breaks running application instances serializing the previous label.',
          recommendation:
            'Add the new enum label first, deploy code reading both values, migrate rows, then deprecate the old label.',
          pgVersionNotes: `PostgreSQL ${pgVersion} ALTER TYPE RENAME VALUE takes immediate effect across queries.`,
        });
      } else {
        passthroughDdl.push({
          sql: `${stmt.rawSql.replace(/;?\s*$/, '')};`,
          runInTransaction: !upperSql.includes('ADD VALUE'),
          lockLevel: 'NONE',
        });
      }
      continue;
    }

    // 12. DML statements (including CTE-wrapped WITH ... UPDATE/DELETE/INSERT)
    let dmlHead = t0;
    let dmlHeadIdx = 0;
    if (t0 === 'WITH') {
      let depth = 0;
      for (let i = 1; i < tokens.length; i++) {
        if (tokens[i].value === '(') depth++;
        else if (tokens[i].value === ')') depth = Math.max(0, depth - 1);
        else if (
          depth === 0 &&
          (tokens[i].upper === 'UPDATE' ||
            tokens[i].upper === 'DELETE' ||
            tokens[i].upper === 'INSERT')
        ) {
          dmlHead = tokens[i].upper;
          dmlHeadIdx = i;
          break;
        }
      }
    }

    if (dmlHead === 'UPDATE' || dmlHead === 'DELETE' || dmlHead === 'INSERT') {
      highestLock = higherLock(highestLock, 'ROW EXCLUSIVE');
      const targetPos =
        dmlHead === 'UPDATE'
          ? tokens[dmlHeadIdx + 1]?.upper === 'ONLY'
            ? dmlHeadIdx + 2
            : dmlHeadIdx + 1
          : dmlHead === 'DELETE'
            ? tokens[dmlHeadIdx + 1]?.upper === 'FROM'
              ? tokens[dmlHeadIdx + 2]?.upper === 'ONLY'
                ? dmlHeadIdx + 3
                : dmlHeadIdx + 2
              : dmlHeadIdx + 1
            : tokens[dmlHeadIdx + 1]?.upper === 'INTO'
              ? dmlHeadIdx + 2
              : dmlHeadIdx + 1;
      const targetRef = readQualifiedName(tokens, targetPos);
      const tailTokens = tokens.slice(dmlHeadIdx + 1);
      const hasWhere = tailTokens.some((t) => t.upper === 'WHERE');
      if ((dmlHead === 'UPDATE' || dmlHead === 'DELETE') && !hasWhere) {
        pushFinding({
          ruleCode: 'PG_DML_UNBATCHED_FULL_TABLE',
          title: `Unbatched full-table ${dmlHead} on ${targetRef?.fullName ?? 'table'} holds row locks across entire table`,
          severity: 'HIGH',
          lockLevel: 'ROW EXCLUSIVE',
          tableName: targetRef?.fullName ?? null,
          tableSqlName: targetRef?.sqlName,
          secondaryTables: [],
          stmtIndex: stmt.index,
          lineStart: stmt.lineStart,
          lineEnd: stmt.lineEnd,
          sqlSnippet: stmt.rawSql,
          tableRewrite: false,
          fullTableScan: true,
          rollingDeployBreak: false,
          requiresManualDbaReview: false,
          autoRewritable: false,
          explanation: `A single-transaction ${dmlHead} without a WHERE clause locks every row in ${targetRef?.fullName ?? 'the table'} (ROW EXCLUSIVE + tuple locks), blocks concurrent updates, and causes massive dead-tuple bloat.`,
          recommendation: 'Split into 5,000-row batched updates/deletes outside a single transaction.',
          pgVersionNotes: `PostgreSQL ${pgVersion} acquires ROW EXCLUSIVE on the table and FOR NO KEY UPDATE row locks on every modified tuple until COMMIT.`,
        });
      } else if (t0 === 'WITH') {
        // CTE-wrapped DML still acquires ROW EXCLUSIVE on target table; treat as non-auto-rewritable if combined with DDL
        pushFinding({
          ruleCode: 'PG_DML_CTE_WRITE',
          title: `CTE-wrapped ${dmlHead} on ${targetRef?.fullName ?? 'table'} acquires ROW EXCLUSIVE`,
          severity: 'MEDIUM',
          lockLevel: 'ROW EXCLUSIVE',
          tableName: targetRef?.fullName ?? null,
          tableSqlName: targetRef?.sqlName,
          secondaryTables: [],
          stmtIndex: stmt.index,
          lineStart: stmt.lineStart,
          lineEnd: stmt.lineEnd,
          sqlSnippet: stmt.rawSql,
          tableRewrite: false,
          fullTableScan: false,
          rollingDeployBreak: false,
          requiresManualDbaReview: false,
          autoRewritable: false,
          explanation: `CTE-wrapped ${dmlHead} acquires ROW EXCLUSIVE and row-level tuple locks on ${targetRef?.fullName ?? 'the target table'} until transaction commit.`,
          recommendation: 'Ensure the CTE targets a bounded batch size (for example LIMIT 5000) to avoid long row-lock holds.',
          pgVersionNotes: `PostgreSQL ${pgVersion} acquires ROW EXCLUSIVE on tables modified by writable CTEs.`,
        });
      }
      passthroughDdl.push({
        sql: `${stmt.rawSql.replace(/;?\s*$/, '')};`,
        runInTransaction: true,
        lockLevel: 'ROW EXCLUSIVE',
        tableName: targetRef?.fullName ?? null,
        stmtIndex: stmt.index,
      });
      continue;
    }

    // 13. Fail-closed on code that isn't in this file: procedures, custom functions and psql includes
    const isPsql = t0.startsWith('\\');
    const routine =
      t0 === 'CALL' || t0 === 'SELECT' || t0 === 'WITH' || t0 === 'VALUES'
        ? findOutsideCall(tokens, checkedRoutines)
        : null;
    if (isPsql || routine) {
      pushFinding({
        ruleCode: isPsql || t0 === 'CALL' ? 'PG_DYNAMIC_DDL_FAIL_CLOSED' : 'PG_UNKNOWN_DDL_FAIL_CLOSED',
        title: isPsql
          ? `${tokens[0].value} runs something that isn't in this file`
          : `${routine}() runs code that isn't in this file`,
        severity: isPsql || t0 === 'CALL' ? 'CRITICAL' : 'HIGH',
        lockLevel: 'ACCESS EXCLUSIVE',
        tableName: null,
        secondaryTables: [],
        lineStart: stmt.lineStart,
        lineEnd: stmt.lineEnd,
        sqlSnippet: stmt.rawSql,
        tableRewrite: false,
        fullTableScan: false,
        rollingDeployBreak: false,
        requiresManualDbaReview: true,
        autoRewritable: false,
        explanation: `LockSmith reads SQL without running it, so it can't see what ${isPsql ? `"${stmt.rawSql}"` : `${routine}()`} does or which tables it locks.`,
        recommendation: isPsql
          ? 'Paste the SQL it runs into this file, or check that file on its own.'
          : `Add the CREATE FUNCTION or CREATE PROCEDURE for ${routine}() to this file, or ask a DBA to check it.`,
        pgVersionNotes: `PostgreSQL ${pgVersion} takes these locks only when the code runs.`,
      });
      continue;
    }

    // 14. Statements that never hold up reads or writes. They stay in the plan.
    if (HARMLESS_STATEMENTS.has(t0)) {
      const writesRows = t0 === 'COPY' || t0 === 'MERGE';
      if (writesRows) highestLock = higherLock(highestLock, 'ROW EXCLUSIVE');
      passthroughDdl.push({
        sql: stmt.rawSql.endsWith('\\.') ? stmt.rawSql : `${stmt.rawSql.replace(/;?\s*$/, '')};`,
        runInTransaction: t0 !== 'VACUUM',
        lockLevel: writesRows ? 'ROW EXCLUSIVE' : 'NONE',
        afterExpand: !writesRows,
      });
      continue;
    }
    if (
      t0 === 'CREATE' &&
      (['SEQUENCE', 'VIEW', 'TYPE', 'DOMAIN', 'SCHEMA', 'EXTENSION', 'ROLE', 'USER'].includes(t1) ||
        (t1 === 'OR' && tokens[3]?.upper === 'VIEW'))
    ) {
      passthroughDdl.push({
        sql: `${stmt.rawSql.replace(/;?\s*$/, '')};`,
        runInTransaction: true,
        lockLevel: 'NONE',
      });
      continue;
    }

    // 15. Fail-closed on every other statement (e.g. ALTER VIEW, DROP SCHEMA, or a typo)
    pushFinding({
      ruleCode: 'PG_UNKNOWN_DDL_FAIL_CLOSED',
      title: `Unverified DDL statement (${t0} ${t1}) requires manual DBA review`,
      severity: 'HIGH',
      lockLevel: 'ACCESS EXCLUSIVE',
      tableName: null,
      secondaryTables: [],
      lineStart: stmt.lineStart,
      lineEnd: stmt.lineEnd,
      sqlSnippet: stmt.rawSql,
      tableRewrite: false,
      fullTableScan: false,
      rollingDeployBreak: false,
      requiresManualDbaReview: true,
      autoRewritable: false,
      explanation: `LockSmith does not have a verified online rewrite rule for "${t0} ${t1}" and fails closed to manual DBA review.`,
      recommendation: 'Verify PostgreSQL lock modes in staging with pg_locks before production rollout.',
      pgVersionNotes: `PostgreSQL ${pgVersion} DDL statements outside explicit online forms can acquire ACCESS EXCLUSIVE.`,
    });
  }

  // Check for cross-statement ordering conflict: dropping a constraint that was added earlier in the same migration
  const addedConstraints = new Set(
    findings
      .filter((f) => f.constraintName && f.tableName)
      .map((f) => `${f.tableName}:${f.constraintName}`),
  );
  for (const pt of passthroughDdl) {
    if (pt.dropsConstraint && pt.tableName && addedConstraints.has(`${pt.tableName}:${pt.dropsConstraint}`)) {
      pushFinding({
        ruleCode: 'PG_ORDER_DEPENDENCY_CONFLICT',
        title: `DROP CONSTRAINT ${pt.dropsConstraint} depends on constraint added earlier in the same migration`,
        severity: 'HIGH',
        lockLevel: 'ACCESS EXCLUSIVE',
        tableName: pt.tableName,
        secondaryTables: [],
        lineStart: 1,
        lineEnd: 1,
        sqlSnippet: pt.sql,
        tableRewrite: false,
        fullTableScan: false,
        rollingDeployBreak: false,
        requiresManualDbaReview: true,
        autoRewritable: false,
        explanation: `This migration both adds and drops constraint ${pt.dropsConstraint} on ${pt.tableName}. Reordering across Expand-Contract phases would invert statement order.`,
        recommendation: 'Split conflicting add/drop constraint operations into sequential migrations.',
        pgVersionNotes: `PostgreSQL ${pgVersion} requires DROP CONSTRAINT to execute after the referenced constraint exists.`,
      });
    }
  }

  // Emit lock_timeout guardrail finding if any high-risk lock ran without active lock_timeout
  if (sawHighRiskLockWithoutTimeout) {
    pushFinding({
      ruleCode: 'PG_MISSING_LOCK_TIMEOUT',
      title: 'Missing SET lock_timeout guardrail exposes production to lock-queue outage',
      severity: 'HIGH',
      lockLevel: highestLock,
      tableName: null,
      secondaryTables: [],
      lineStart: firstUnprotectedLockLine,
      lineEnd: firstUnprotectedLockLine,
      sqlSnippet: "SET lock_timeout = '2s'; SET statement_timeout = '30s';",
      tableRewrite: false,
      fullTableScan: false,
      rollingDeployBreak: false,
      requiresManualDbaReview: false,
      autoRewritable: true,
      explanation:
        'Without an active SET lock_timeout, even a 5ms ACCESS EXCLUSIVE or SHARE ROW EXCLUSIVE DDL statement waiting behind an active SELECT causes every subsequent SELECT, INSERT, UPDATE, and DELETE to pile up in the lock queue and exhaust application connection pools.',
      recommendation:
        "Add SET lock_timeout = '2s'; and SET statement_timeout = '30s'; at the top of every transactional migration phase.",
      pgVersionNotes: `PostgreSQL ${pgVersion} cancels waiting lock acquisition cleanly once lock_timeout expires instead of cascading into a connection-pool outage.`,
    });
  }

  const cascadeGraph = buildCascadeGraph(catalog, findings);

  const criticalCount = findings.filter((f) => f.severity === 'CRITICAL').length;
  const highCount = findings.filter((f) => f.severity === 'HIGH').length;
  const mediumCount = findings.filter((f) => f.severity === 'MEDIUM').length;
  const lowCount = findings.filter((f) => f.severity === 'LOW').length;
  const tableRewrites = findings.filter((f) => f.tableRewrite).length;
  const rollingDeployBreaks = findings.filter((f) => f.rollingDeployBreak).length;
  const dynamicDdlBlocks = findings.filter(
    (f) =>
      f.ruleCode === 'PG_DYNAMIC_DDL_FAIL_CLOSED' ||
      f.ruleCode === 'PG_SYNTAX_UNTERMINATED_TOKEN',
  ).length;
  const failClosed = findings.some((f) => f.requiresManualDbaReview);

  let score = 100;
  score -= criticalCount * 24;
  score -= highCount * 14;
  score -= mediumCount * 6;
  score -= lowCount * 2;
  score -= cascadeGraph.cascadedTables.length * 5;
  score = Math.max(0, Math.min(100, score));

  const verdict: Verdict =
    criticalCount > 0 || rollingDeployBreaks > 0 || dynamicDdlBlocks > 0
      ? 'BLOCK'
      : highCount > 0 || mediumCount > 0
        ? 'WARN'
        : 'SAFE';

  const requiresHumanGate =
    verdict === 'BLOCK' ||
    rollingDeployBreaks > 0 ||
    failClosed ||
    findings.some(
      (f) =>
        (f.severity === 'CRITICAL' || f.severity === 'HIGH') &&
        LOCK_RANK[f.lockLevel] >= LOCK_RANK['SHARE ROW EXCLUSIVE'],
    );

  const plan = synthesizeExpandContractPlan({
    migrationSql,
    pgVersion,
    catalog,
    findings,
    passthroughDdl,
    settings,
    cascadeGraph,
    verdict,
    failClosed,
  });

  // Mathematically verify Phase 1 (Expand) safety score via second deterministic pass
  let postRewriteVerdict: Verdict = verdict;
  let postRewriteSafetyScore = score;
  let postRewriteHighestLock: LockLevel = highestLock;
  if (!internalPass && plan.applicable && !failClosed) {
    const phase1Audit = analyzeMigration(
      plan.phases[0].sql,
      { pgVersion, schemaSql: options.schemaSql, sourceName: '01_expand.sql' },
      true,
    );
    postRewriteVerdict = phase1Audit.verdict;
    postRewriteSafetyScore = phase1Audit.safetyScore;
    postRewriteHighestLock = phase1Audit.highestLock;
  }

  return {
    pgVersion,
    sourceName,
    verdict,
    safetyScore: score,
    postRewriteVerdict,
    postRewriteSafetyScore,
    postRewriteHighestLock,
    highestLock,
    statementCount: statements.length,
    hasTransactionBlock,
    hasLockTimeout: everHadLockTimeout && !sawHighRiskLockWithoutTimeout,
    hasStatementTimeout: everHadStmtTimeout,
    requiresHumanGate,
    failClosed,
    findings,
    cascadeGraph,
    plan,
    metrics: {
      criticalCount,
      highCount,
      mediumCount,
      lowCount,
      tablesDirectlyLocked: cascadeGraph.directlyLockedTables.length,
      tablesCascaded: cascadeGraph.cascadedTables.length,
      tableRewrites,
      rollingDeployBreaks,
      dynamicDdlBlocks,
    },
    analyzedAt: new Date().toISOString(),
  };
}
