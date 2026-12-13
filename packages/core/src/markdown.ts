import type { AuditReport, Finding } from './types.js';

function escapePipe(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function summarizeBlocked(f: Finding): string {
  const blocked: string[] = [];
  if (f.blockedOperations.reads) blocked.push('SELECT');
  if (f.blockedOperations.writes) blocked.push('INSERT/UPDATE/DELETE');
  if (f.tableRewrite) blocked.push('FULL TABLE REWRITE');
  if (f.rollingDeployBreak) blocked.push('BREAKS N-1 PODS');
  if (f.requiresManualDbaReview) blocked.push('MANUAL DBA REVIEW');
  return blocked.length > 0 ? blocked.join(', ') : 'Online-safe (DDL/VACUUM only)';
}

/**
 * Formats a Jira-safe Markdown audit report using collapsed <details> blocks.
 * Never emits <details open>, which Jira rejects.
 */
export function renderAuditMarkdown(report: AuditReport, issueKey?: string): string {
  const header = issueKey
    ? `### LockSmith PostgreSQL ${report.pgVersion} DDL Audit (${issueKey})`
    : `### LockSmith PostgreSQL ${report.pgVersion} DDL Audit`;

  const lines: string[] = [
    header,
    '',
    `**Verdict:** \`${report.verdict}\` | **Safety Score:** \`${report.safetyScore}/100\` | **Highest Lock:** \`${report.highestLock}\` | **Source:** \`${report.sourceName}\``,
    '',
    `- Statements parsed: **${report.statementCount}**`,
    `- Critical / High findings: **${report.metrics.criticalCount} critical**, **${report.metrics.highCount} high**, **${report.metrics.mediumCount} medium**`,
    `- Lock blast radius: **${report.metrics.tablesDirectlyLocked} direct table(s)**, **${report.metrics.tablesCascaded} FK-cascaded table(s)**`,
    `- Full-table rewrites: **${report.metrics.tableRewrites}** | Rolling-deploy breaks: **${report.metrics.rollingDeployBreaks}**`,
  ];

  if (report.failClosed) {
    lines.push(
      `- **FAIL-CLOSED:** Dynamic or unverified DDL detected. Manual DBA sign-off is required.`,
    );
  }

  lines.push('');

  if (report.findings.length > 0) {
    lines.push(
      '<details>',
      `<summary>DDL Lock & Rolling-Deploy Findings (${report.findings.length})</summary>`,
      '',
      '| ID | Line | Severity | Lock Level | Table | Impact |',
      '| --- | --- | --- | --- | --- | --- |',
    );
    for (const f of report.findings) {
      lines.push(
        `| \`${f.id}\` | L${f.lineStart} | **${f.severity}** | \`${f.lockLevel}\` | \`${f.tableName ?? 'global'}\` | ${escapePipe(summarizeBlocked(f))} |`,
      );
    }
    lines.push('');
    for (const f of report.findings) {
      lines.push(
        `**${f.id} (${f.ruleCode})**: ${f.title}`,
        `- Why: ${f.explanation}`,
        `- Fix: ${f.recommendation}`,
        '',
      );
    }
    lines.push('</details>', '');
  }

  if (report.cascadeGraph.nodes.length > 0) {
    lines.push(
      '<details>',
      `<summary>Foreign-Key Lock Cascade Graph (${report.cascadeGraph.directlyLockedTables.length} direct, ${report.cascadeGraph.cascadedTables.length} cascaded)</summary>`,
      '',
      '| Table | Role | Before Rewrite | After Expand-Contract | Cascade Detail |',
      '| --- | --- | --- | --- | --- |',
    );
    for (const node of report.cascadeGraph.nodes) {
      lines.push(
        `| \`${node.table}\` | ${node.role} | \`${node.beforeLock}\` | \`${node.afterLock}\` | ${escapePipe(node.cascadeReason)} |`,
      );
    }
    if (report.cascadeGraph.edges.length > 0) {
      lines.push('', '**Foreign-Key Edges:**');
      for (const edge of report.cascadeGraph.edges) {
        const tag = edge.cascadesLock ? '[CASCADES LOCK]' : '[OK]';
        lines.push(
          `- ${tag} \`${edge.fromTable}.${edge.fromColumn}\` -> \`${edge.toTable}.${edge.toColumn}\`: ${edge.reason}`,
        );
      }
    }
    lines.push('', '</details>', '');
  }

  return lines.join('\n').trim();
}

export function renderDecisionGateMarkdown(report: AuditReport, issueKey?: string): string {
  const base = renderAuditMarkdown(report, issueKey);
  const gate: string[] = [
    '',
    '---',
    '### Human-in-the-Loop Decision Required',
    '',
    'LockSmith paused before applying changes because this migration triggers blocking PostgreSQL locks or rolling-deploy breakage. Reply with **A**, **B**, or **C**:',
    '',
    '- **A** - Synthesize 3-phase zero-downtime Expand-Contract SQL (`01_expand.sql`, `02_backfill_batched.sql`, `03_contract.sql`) and create 3 sequenced Jira sub-tasks.',
    '- **B** - Wrap the migration with `SET lock_timeout = \'2s\'; SET statement_timeout = \'30s\';` maintenance guardrails.',
    '- **C** - Log an accountable DBA maintenance-window waiver on this ticket.',
  ];
  return `${base}\n${gate.join('\n')}`;
}

export function renderPhasePlanMarkdown(
  report: AuditReport,
  createdSubtasks: { key: string; summary: string }[] = [],
): string {
  const lines: string[] = [
    '### Option A Complete: 3-Phase Zero-Downtime Expand-Contract Plan',
    '',
    report.plan.summary,
    '',
  ];

  if (createdSubtasks.length > 0) {
    lines.push('**Sequenced Jira Sub-Tasks Created:**');
    for (const st of createdSubtasks) {
      lines.push(`- **${st.key}**: ${st.summary}`);
    }
    lines.push('');
  }

  for (const phase of report.plan.phases) {
    lines.push(
      '<details>',
      `<summary>${phase.filename} - ${phase.title} (${phase.lockLevel}, ${phase.deployOrderNote})</summary>`,
      '',
      '```sql',
      phase.sql.trim(),
      '```',
      '',
      '</details>',
      '',
    );
  }

  return lines.join('\n').trim();
}

export function renderOptionBMarkdown(report: AuditReport): string {
  return [
    '### Option B Complete: Maintenance Timeout Guardrails Applied',
    '',
    'Wrapped the migration with `SET lock_timeout = \'2s\'` and `SET statement_timeout = \'30s\'` so waiting DDL aborts cleanly instead of amplifying into a connection-pool outage.',
    '',
    '<details>',
    '<summary>Guarded SQL Wrapper (lock_timeout = 2s, statement_timeout = 30s)</summary>',
    '',
    '```sql',
    report.plan.guardedWrapperSql.trim(),
    '```',
    '',
    '</details>',
  ].join('\n');
}

export function renderOptionCMarkdown(report: AuditReport, actorLabel: string): string {
  return [
    '### Option C Complete: Accountable DBA Maintenance-Window Waiver Logged',
    '',
    `Recorded by: \`${actorLabel}\` at \`${new Date().toISOString()}\``,
    '',
    '<details>',
    '<summary>Waiver Record & Risk Summary</summary>',
    '',
    '```text',
    report.plan.waiverTemplate,
    '```',
    '',
    '</details>',
  ].join('\n');
}
