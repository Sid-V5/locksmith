import type { AuditReport, Finding } from './types.js';

function safeInlineCode(value: string): string {
  const singleLine = value.replace(/\r?\n/g, ' ');
  const matches = singleLine.match(/`+/g);
  const longest = matches ? Math.max(...matches.map((m) => m.length)) : 0;
  const delim = '`'.repeat(longest + 1);
  const needsPad = singleLine.startsWith('`') || singleLine.endsWith('`');
  return needsPad ? `${delim} ${singleLine} ${delim}` : `${delim}${singleLine}${delim}`;
}

function safeCodeFence(content: string, language: string): string {
  const trimmed = content.trim();
  const matches = trimmed.match(/`{3,}/g);
  const longest = matches ? Math.max(...matches.map((m) => m.length)) : 2;
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}${language}\n${trimmed}\n${fence}`;
}

/**
 * Sanitizes text for both Jira Issue Agent Sessions and Rovo Chat CommonMark:
 * - Strips/neutralizes any raw HTML tags without emitting HTML entities (&lt;/&gt;).
 * - Never emits \( or \) which Rovo Chat's KaTeX parser turns into inline math.
 * - Wraps bare *.id column refs (e.g. orders.id) in inline code so GFM autolink
 *   never turns Indonesia's .id TLD into http://orders.id/.
 */
function sanitizeMarkdownText(value: string): string {
  let clean = value
    .replace(/\r?\n/g, ' ')
    // Neutralize any HTML comments or tag tokens from untrusted SQL/titles without raw HTML or entities
    .replace(/<!--[\s\S]*?-->/g, (comment) => safeInlineCode(comment))
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s+[^<>]*)?\/?>/g, (tag) => safeInlineCode(tag))
    // Guard bare *.id identifiers from being autolinked as http://<table>.id/
    .replace(/(^|[\s(])([a-zA-Z_][a-zA-Z0-9_]*\.id)\b/g, '$1`$2`');
  // Avoid stray unclosed '<tag' openers
  clean = clean.replace(/<(?=[a-zA-Z!/])/g, '< ');
  return clean;
}

function escapeTableCell(value: string): string {
  return sanitizeMarkdownText(value).replace(/\|/g, '\\|');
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
 * Formats a pure CommonMark audit report that renders cleanly across
 * Jira Issue Agent Sessions, Rovo Chat, and Rovo Studio with zero raw HTML.
 */
export function renderAuditMarkdown(report: AuditReport, issueKey?: string): string {
  const header = issueKey
    ? `### LockSmith PostgreSQL ${report.pgVersion} DDL Audit (${sanitizeMarkdownText(issueKey)})`
    : `### LockSmith PostgreSQL ${report.pgVersion} DDL Audit`;

  const lines: string[] = [
    header,
    '',
    `**Verdict:** ${safeInlineCode(report.verdict)} | **Safety Score:** ${safeInlineCode(`${report.safetyScore}/100`)} | **Highest Lock:** ${safeInlineCode(report.highestLock)} | **Source:** ${safeInlineCode(report.sourceName)}`,
    '',
    `- Statements parsed: **${report.statementCount}**`,
    `- Critical / High findings: **${report.metrics.criticalCount} critical**, **${report.metrics.highCount} high**, **${report.metrics.mediumCount} medium**`,
    `- Lock blast radius: **${report.metrics.tablesDirectlyLocked} direct table(s)**, **${report.metrics.tablesCascaded} FK-cascaded table(s)**`,
    `- Full-table rewrites: **${report.metrics.tableRewrites}** | Rolling-deploy breaks: **${report.metrics.rollingDeployBreaks}**`,
  ];

  if (report.failClosed) {
    lines.push(
      '- **FAIL-CLOSED:** Dynamic, syntactically invalid, or unverified DDL detected. Manual DBA sign-off is required; automated Option A rewrite is withheld.',
    );
  }

  lines.push('');

  if (report.findings.length > 0) {
    lines.push(
      `#### DDL Lock and Rolling-Deploy Findings (${report.findings.length})`,
      '',
      '| ID | Line | Severity | Lock Level | Table | Impact |',
      '| --- | --- | --- | --- | --- | --- |',
    );
    for (const f of report.findings) {
      lines.push(
        `| ${safeInlineCode(f.id)} | L${f.lineStart} | **${f.severity}** | ${safeInlineCode(f.lockLevel)} | ${safeInlineCode(f.tableName ?? 'global')} | ${escapeTableCell(summarizeBlocked(f))} |`,
      );
    }
    lines.push('');
    for (const f of report.findings) {
      lines.push(
        `**${f.id} (${f.ruleCode})**: ${sanitizeMarkdownText(f.title)}`,
        `- Why: ${sanitizeMarkdownText(f.explanation)}`,
        `- Fix: ${sanitizeMarkdownText(f.recommendation)}`,
        '',
      );
    }
  }

  if (report.cascadeGraph.nodes.length > 0) {
    lines.push(
      `#### Foreign-Key Lock Cascade Graph (${report.cascadeGraph.directlyLockedTables.length} direct, ${report.cascadeGraph.cascadedTables.length} cascaded)`,
      '',
      '| Table | Role | Before Rewrite | After Expand-Contract | Cascade Detail |',
      '| --- | --- | --- | --- | --- |',
    );
    for (const node of report.cascadeGraph.nodes) {
      lines.push(
        `| ${safeInlineCode(node.table)} | ${node.role} | ${safeInlineCode(node.beforeLock)} | ${safeInlineCode(node.afterLock)} | ${escapeTableCell(node.cascadeReason)} |`,
      );
    }
    if (report.cascadeGraph.edges.length > 0) {
      lines.push('', '**Foreign-Key Edges:**');
      for (const edge of report.cascadeGraph.edges) {
        const tag = edge.cascadesLock ? '[CASCADES LOCK]' : '[OK]';
        lines.push(
          `- ${tag} ${safeInlineCode(`${edge.fromTable}.${edge.fromColumn}`)} -> ${safeInlineCode(`${edge.toTable}.${edge.toColumn}`)}: ${sanitizeMarkdownText(edge.reason)}`,
        );
      }
    }
    lines.push('');
  }

  return lines.join('\n').trim();
}

export function renderDecisionGateMarkdown(report: AuditReport, issueKey?: string): string {
  const base = renderAuditMarkdown(report, issueKey);
  const canAutoRewrite = report.plan.applicable && !report.failClosed;

  const gate: string[] = canAutoRewrite
    ? [
        '',
        '---',
        '### Human-in-the-Loop Decision Required',
        '',
        'LockSmith paused before applying changes because this migration triggers blocking PostgreSQL locks or rolling-deploy breakage. Reply with **A**, **B**, or **C**:',
        '',
        '- **A** - Synthesize 3-phase zero-downtime Expand-Contract SQL (`01_expand.sql`, `02_backfill_batched.sql`, `03_contract.sql`) and create 3 sequenced Jira sub-tasks.',
        "- **B** - Wrap the migration with `SET lock_timeout = '2s'; SET statement_timeout = '30s';` maintenance guardrails.",
        '- **C** - Log an accountable DBA maintenance-window waiver on this ticket.',
      ]
    : [
        '',
        '---',
        '### Human-in-the-Loop Decision Required (Manual DBA Review)',
        '',
        'Automated 3-phase Expand-Contract rewriting (**Option A**) is **disabled** because this migration contains fail-closed dynamic, syntactically invalid, or non-rewritable DDL.',
        '',
        'Reply with **B** or **C**:',
        "- **B** - Wrap the migration with `SET lock_timeout = '2s'; SET statement_timeout = '30s';` maintenance guardrails (for DBA-supervised maintenance window execution).",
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
    sanitizeMarkdownText(report.plan.summary),
    '',
  ];

  if (createdSubtasks.length > 0) {
    lines.push('**Sequenced Jira Sub-Tasks Created:**');
    for (const st of createdSubtasks) {
      lines.push(`- **${sanitizeMarkdownText(st.key)}**: ${sanitizeMarkdownText(st.summary)}`);
    }
    lines.push('');
  }

  for (const phase of report.plan.phases) {
    lines.push(
      `#### ${safeInlineCode(phase.filename)} - ${sanitizeMarkdownText(phase.title)}`,
      `*Lock level:* ${safeInlineCode(phase.lockLevel)} | ${sanitizeMarkdownText(phase.deployOrderNote)}`,
      '',
      safeCodeFence(phase.sql, 'sql'),
      '',
    );
  }

  return lines.join('\n').trim();
}

export function renderOptionBMarkdown(
  report: AuditReport,
  jiraCommentRecorded = true,
): string {
  const statusLine = jiraCommentRecorded
    ? "Wrapped the migration with `SET lock_timeout = '2s'` and `SET statement_timeout = '30s'` and recorded the guardrail comment on this Jira ticket."
    : "Wrapped the migration with `SET lock_timeout = '2s'` and `SET statement_timeout = '30s'`. Warning: Jira rejected the comment write; copy the guarded SQL below manually.";

  return [
    '### Option B Complete: Maintenance Timeout Guardrails Applied',
    '',
    statusLine,
    '',
    '**Guarded SQL Wrapper (`lock_timeout = 2s`, `statement_timeout = 30s`):**',
    '',
    safeCodeFence(report.plan.guardedWrapperSql, 'sql'),
  ].join('\n');
}

export function renderOptionCMarkdown(
  report: AuditReport,
  actorLabel: string,
  jiraCommentRecorded = true,
): string {
  const statusLine = jiraCommentRecorded
    ? `Recorded by: ${safeInlineCode(actorLabel)} at ${safeInlineCode(new Date().toISOString())} (logged on Jira ticket; DBA approver must complete maintenance window and rollback fields before execution).`
    : `Requested by: ${safeInlineCode(actorLabel)} at ${safeInlineCode(new Date().toISOString())}. Warning: Jira rejected the waiver comment write; log the template below manually on the ticket before execution.`;

  return [
    '### Option C Complete: Accountable DBA Maintenance-Window Waiver',
    '',
    statusLine,
    '',
    '**Waiver Record & Risk Summary:**',
    '',
    safeCodeFence(report.plan.waiverTemplate, 'text'),
  ].join('\n');
}
