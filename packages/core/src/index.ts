export { analyzeMigration, blockedOpsForLock, higherLock } from './analyzer.js';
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
  quoteSqlIdent,
  readQualifiedName,
  sanitizeLocalIdent,
  splitTopLevelCommas,
  tokenizeSqlWithDiagnostics,
  tokenizeStatements,
  tokensToSql,
} from './tokenizer.js';
export {
  LOCK_RANK,
  type AuditMetrics,
  type AuditOptions,
  type AuditReport,
  type BlockedOperations,
  type CascadeEdge,
  type CascadeGraph,
  type CascadeNode,
  type CheckNotNullConstraint,
  type ColumnDef,
  type ExpandContractPlan,
  type Finding,
  type ForeignKeyDef,
  type LockLevel,
  type NodeTone,
  type PassthroughDdl,
  type PgVersion,
  type RewritePhase,
  type SchemaCatalog,
  type Severity,
  type TableSchema,
  type Token,
  type Verdict,
} from './types.js';
