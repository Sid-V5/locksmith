export { analyzeMigration, blockedOpsForLock, higherLock, LOCK_RANK } from './analyzer.js';
export { buildCascadeGraph } from './cascade.js';
export {
  extractSafeGithubRawSqlUrls,
  extractSqlFromText,
  extractTextFromAdf,
  parseHumanDecision,
  type ExtractedSqlInput,
  type HumanDecision,
} from './extract.js';
export {
  renderAuditMarkdown,
  renderDecisionGateMarkdown,
  renderOptionBMarkdown,
  renderOptionCMarkdown,
  renderPhasePlanMarkdown,
} from './markdown.js';
export { synthesizeExpandContractPlan } from './rewriter.js';
export {
  BUILTIN_SAMPLES,
  SAMPLE_DYNAMIC_DDL,
  SAMPLE_PRODUCTION_OUTAGE,
  SAMPLE_SAFE_MIGRATION,
  type MigrationSample,
} from './samples.js';
export { buildSchemaCatalog } from './schema.js';
export {
  normalizeIdentifier,
  readQualifiedName,
  splitTopLevelCommas,
  tokenizeStatements,
  tokensToSql,
} from './tokenizer.js';
export type {
  AuditMetrics,
  AuditOptions,
  AuditReport,
  BlockedOperations,
  CascadeEdge,
  CascadeGraph,
  CascadeNode,
  ColumnDef,
  ExpandContractPlan,
  Finding,
  ForeignKeyDef,
  LockLevel,
  NodeTone,
  ParsedStatement,
  PgVersion,
  RewritePhase,
  SchemaCatalog,
  Severity,
  StatementKind,
  TableSchema,
  Token,
  Verdict,
} from './types.js';
