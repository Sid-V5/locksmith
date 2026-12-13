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

export type Severity = 'SAFE' | 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export type Verdict = 'SAFE' | 'WARN' | 'BLOCK';

export type NodeTone = 'crimson' | 'amber' | 'blue' | 'green';

export type StatementKind =
  | 'ALTER_TABLE'
  | 'CREATE_INDEX'
  | 'DROP_INDEX'
  | 'CREATE_TABLE'
  | 'DROP_TABLE'
  | 'TRUNCATE'
  | 'VACUUM_FULL'
  | 'CLUSTER'
  | 'REINDEX'
  | 'LOCK_TABLE'
  | 'ALTER_TYPE'
  | 'DYNAMIC_DDL'
  | 'TRANSACTION_CONTROL'
  | 'SET_CONFIG'
  | 'DML'
  | 'UNKNOWN_DDL';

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

export interface ParsedStatement {
  index: number;
  rawSql: string;
  lineStart: number;
  lineEnd: number;
  tokens: Token[];
  kind: StatementKind;
}

export interface ColumnDef {
  name: string;
  dataType: string;
  nullable: boolean;
  hasDefault: boolean;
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

export interface TableSchema {
  name: string;
  columns: Record<string, ColumnDef>;
  primaryKey: string;
  checkNotNullColumns: string[];
}

export interface SchemaCatalog {
  tables: Record<string, TableSchema>;
  foreignKeys: ForeignKeyDef[];
}

export interface Finding {
  id: string;
  ruleCode: string;
  title: string;
  severity: Severity;
  lockLevel: LockLevel;
  tableName: string | null;
  secondaryTables: string[];
  columnName?: string;
  constraintName?: string;
  indexName?: string;
  newDataType?: string;
  oldDataType?: string;
  defaultExpression?: string;
  checkExpression?: string;
  fkTargetTable?: string;
  fkTargetColumn?: string;
  indexColumns?: string;
  indexMethod?: string;
  indexWhere?: string;
  indexUnique?: boolean;
  wasNotNull?: boolean;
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
  role: 'DIRECT_LOCK' | 'FK_CASCADE' | 'SAFE';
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
