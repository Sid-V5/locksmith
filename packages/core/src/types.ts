export type PgVersion = 14 | 15 | 16 | 17;

export type LockLevel =
  | 'NONE'
  | 'ACCESS SHARE'
  | 'ROW SHARE'
  | 'ROW EXCLUSIVE'
  | 'SHARE UPDATE EXCLUSIVE'
  | 'SHARE'
  | 'SHARE ROW EXCLUSIVE'
  | 'EXCLUSIVE'
  | 'ACCESS EXCLUSIVE';

export const LOCK_RANK: Record<LockLevel, number> = {
  NONE: 0,
  'ACCESS SHARE': 1,
  'ROW SHARE': 2,
  'ROW EXCLUSIVE': 3,
  'SHARE UPDATE EXCLUSIVE': 4,
  SHARE: 5,
  'SHARE ROW EXCLUSIVE': 6,
  EXCLUSIVE: 7,
  'ACCESS EXCLUSIVE': 8,
};

export type Severity = 'SAFE' | 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export type Verdict = 'SAFE' | 'WARN' | 'BLOCK';

export type NodeTone = 'crimson' | 'amber' | 'blue' | 'green' | 'neutral';

export interface BlockedOperations {
  reads: boolean;
  writes: boolean;
  ddl: boolean;
  vacuum: boolean;
  lockQueueAmplification: boolean;
}

export interface Token {
  type: 'word' | 'string' | 'dollar_string' | 'quoted_ident' | 'number' | 'symbol';
  value: string;
  upper: string;
  line: number;
  column: number;
}

export interface ColumnDef {
  name: string;
  sqlName: string;
  dataType: string;
  nullable: boolean;
  hasDefault: boolean;
  defaultSql?: string;
  isPrimaryKey: boolean;
}

export interface ForeignKeyDef {
  constraintName: string;
  fromTable: string;
  fromColumn: string;
  toTable: string;
  toColumn: string;
  source: 'schema' | 'migration';
}

export interface CheckNotNullConstraint {
  constraintName: string;
  columnName: string;
  validated: boolean;
}

export interface TableSchema {
  name: string;
  sqlName: string;
  columns: Record<string, ColumnDef>;
  primaryKeyColumns: string[];
  primaryKey: string | null;
  checkNotNullColumns: string[];
  checkNotNullConstraints: CheckNotNullConstraint[];
  isPartitioned?: boolean;
}

export interface SchemaCatalog {
  tables: Record<string, TableSchema>;
  foreignKeys: ForeignKeyDef[];
  /** Index name to table name. Null when two tables have an index with the same name. */
  indexTables: Record<string, string | null>;
}

export interface PassthroughDdl {
  sql: string;
  runInTransaction: boolean;
  lockLevel: LockLevel;
  tableName?: string | null;
  dropsConstraint?: string;
  stmtIndex?: number;
  /** Runs at the end of Phase 1, because it may mention the new columns. */
  afterExpand?: boolean;
}

/** Settings such as search_path that every phase needs to start with and undo. */
export interface SessionSettings {
  before: string[];
  after: string[];
}

export interface Finding {
  id: string;
  ruleCode: string;
  title: string;
  severity: Severity;
  lockLevel: LockLevel;
  tableName: string | null;
  tableSqlName?: string;
  secondaryTables: string[];
  columnName?: string;
  columnSqlName?: string;
  constraintName?: string;
  constraintSqlName?: string;
  indexName?: string;
  indexSqlName?: string;
  newDataType?: string;
  oldDataType?: string;
  usingExpression?: string;
  defaultExpression?: string;
  generatedExpression?: string;
  checkExpression?: string;
  fkTargetTable?: string;
  fkTargetColumn?: string;
  fkDefinitionSql?: string;
  indexColumns?: string;
  indexMethod?: string;
  indexInclude?: string;
  indexWhere?: string;
  indexUnique?: boolean;
  indexNullsNotDistinct?: boolean;
  wasNotNull?: boolean;
  hasNotNull?: boolean;
  dropCascade?: boolean;
  dropIfExists?: boolean;
  isSerialType?: boolean;
  sequenceName?: string;
  concurrentStmtKind?: 'CREATE_INDEX' | 'DROP_INDEX' | 'REINDEX' | 'DETACH_PARTITION';
  stmtIndex?: number;
  lineStart: number;
  lineEnd: number;
  sqlSnippet: string;
  tableRewrite: boolean;
  fullTableScan: boolean;
  rollingDeployBreak: boolean;
  requiresManualDbaReview: boolean;
  autoRewritable: boolean;
  blockedOperations: BlockedOperations;
  explanation: string;
  recommendation: string;
  pgVersionNotes: string;
}

export interface CascadeNode {
  table: string;
  /** UNKNOWN: part of the SQL hides which tables it changes, so this one isn't proven free of locks. */
  role: 'DIRECT_LOCK' | 'FK_CASCADE' | 'SAFE' | 'UNKNOWN';
  beforeLock: LockLevel;
  afterLock: LockLevel;
  beforeTone: NodeTone;
  afterTone: NodeTone;
  hopDistance: number;
  cascadeReason: string;
  findingIds: string[];
  columnCount: number;
}

export interface CascadeEdge {
  id: string;
  fromTable: string;
  fromColumn: string;
  toTable: string;
  toColumn: string;
  constraintName: string;
  cascadesLock: boolean;
  reason: string;
}

export interface CascadeGraph {
  nodes: CascadeNode[];
  edges: CascadeEdge[];
  directlyLockedTables: string[];
  cascadedTables: string[];
}

export interface RewritePhase {
  phaseNumber: 1 | 2 | 3;
  filename: '01_expand.sql' | '02_backfill_batched.sql' | '03_contract.sql';
  title: string;
  subtaskSummary: string;
  subtaskDescription: string;
  lockLevel: LockLevel;
  runInTransaction: boolean;
  deployOrderNote: string;
  sql: string;
}

export interface ExpandContractPlan {
  applicable: boolean;
  manualReviewRequired: boolean;
  summary: string;
  phases: [RewritePhase, RewritePhase, RewritePhase];
  guardedWrapperSql: string;
  waiverTemplate: string;
}

export interface AuditMetrics {
  criticalCount: number;
  highCount: number;
  mediumCount: number;
  lowCount: number;
  tablesDirectlyLocked: number;
  tablesCascaded: number;
  tableRewrites: number;
  rollingDeployBreaks: number;
  dynamicDdlBlocks: number;
}

export interface AuditOptions {
  pgVersion?: PgVersion;
  schemaSql?: string;
  sourceName?: string;
}

export interface AuditReport {
  pgVersion: PgVersion;
  sourceName: string;
  verdict: Verdict;
  safetyScore: number;
  postRewriteVerdict: Verdict;
  postRewriteSafetyScore: number;
  postRewriteHighestLock: LockLevel;
  highestLock: LockLevel;
  statementCount: number;
  hasTransactionBlock: boolean;
  hasLockTimeout: boolean;
  hasStatementTimeout: boolean;
  requiresHumanGate: boolean;
  failClosed: boolean;
  findings: Finding[];
  cascadeGraph: CascadeGraph;
  plan: ExpandContractPlan;
  metrics: AuditMetrics;
  analyzedAt: string;
}
