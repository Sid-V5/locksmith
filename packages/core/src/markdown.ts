import { hasUnreadableSql, hidesTables } from './cascade.js';
import type { AuditReport, Finding, LockLevel, NodeTone, Severity, Verdict } from './types.js';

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
  const hidden = hidesTables(report.findings);
  const unreadable = hasUnreadableSql(report.findings);
  const count = (n: number, unknown: boolean) => (unknown && n === 0 ? "can't tell" : `${n}`);
  const lock = (level: LockLevel, tone: NodeTone) =>
    safeInlineCode(tone === 'neutral' ? 'UNKNOWN' : level);

  const lines: string[] = [
    header,
    '',
    `**Verdict:** ${safeInlineCode(report.verdict)} | **Safety Score:** ${safeInlineCode(`${report.safetyScore}/100`)} | **Highest Lock:** ${safeInlineCode(report.highestLock)} | **Source:** ${safeInlineCode(report.sourceName)}`,
    '',
    `- Statements parsed: **${report.statementCount}**`,
    `- Critical / High findings: **${report.metrics.criticalCount} critical**, **${report.metrics.highCount} high**, **${report.metrics.mediumCount} medium**`,
    hidden && report.metrics.tablesDirectlyLocked === 0
      ? "- Lock blast radius: **can't tell**"
      : `- Lock blast radius: ${hidden ? 'at least ' : ''}**${report.metrics.tablesDirectlyLocked} direct table(s)**, **${report.metrics.tablesCascaded} FK-cascaded table(s)**`,
    `- Full-table rewrites: **${count(report.metrics.tableRewrites, unreadable)}** | Rolling-deploy breaks: **${count(report.metrics.rollingDeployBreaks, unreadable)}**`,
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
      `#### Foreign-Key Lock Cascade Graph (${count(report.cascadeGraph.directlyLockedTables.length, hidden)} direct, ${count(report.cascadeGraph.cascadedTables.length, hidden)} cascaded)`,
      '',
      '| Table | Role | Before Rewrite | After Expand-Contract | Cascade Detail |',
      '| --- | --- | --- | --- | --- |',
    );
    for (const node of report.cascadeGraph.nodes) {
      lines.push(
        `| ${safeInlineCode(node.table)} | ${node.role} | ${lock(node.beforeLock, node.beforeTone)} | ${lock(node.afterLock, node.afterTone)} | ${escapeTableCell(node.cascadeReason)} |`,
      );
    }
    if (report.cascadeGraph.edges.length > 0) {
      lines.push('', '**Foreign-Key Edges:**');
      for (const edge of report.cascadeGraph.edges) {
        const tag = edge.cascadesLock ? '[CASCADES LOCK]' : hidden ? '[UNKNOWN]' : '[OK]';
        lines.push(
          `- ${tag} ${safeInlineCode(`${edge.fromTable}.${edge.fromColumn}`)} -> ${safeInlineCode(`${edge.toTable}.${edge.toColumn}`)}: ${sanitizeMarkdownText(edge.reason)}`,
        );
      }
    }
    lines.push('');
  }

  return lines.join('\n').trim();
}

const VERDICT_HEADLINE: Record<Verdict, string> = {
  BLOCK: "BLOCK: don't run this yet",
  WARN: 'WARN: check this before you run it',
  SAFE: 'SAFE: no blocking locks found',
};

const SEVERITY_ORDER: Severity[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'SAFE'];
const MAX_CHAT_FINDINGS = 10;

function countLabel(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function describeImpact(f: Finding): string {
  if (f.requiresManualDbaReview) return ' Needs a person to review it.';
  if (!f.tableName || !f.blockedOperations.writes || /\bblock(s|ing)\b/i.test(f.title)) return '';
  const held = f.blockedOperations.reads ? 'reads or writes' : 'writes';
  return ` No ${held} on ${safeInlineCode(f.tableName)} while it runs.`;
}

/**
 * Short report for the chat panel, which is too narrow to show a table.
 * The LockSmith panel on the work item has the full detail for every line.
 */
export function renderChatReport(
  report: AuditReport,
  issueKey?: string,
  options: { notChecked?: string[] } = {},
): string {
  const { criticalCount, highCount, mediumCount } = report.metrics;
  const counts = [
    criticalCount > 0 ? `**${countLabel(criticalCount, 'critical problem')}**` : '',
    highCount > 0 ? `**${highCount} high**` : '',
    mediumCount > 0 ? `**${mediumCount} medium**` : '',
  ].filter(Boolean);
  const where = issueKey ? ` in **${sanitizeMarkdownText(issueKey)}**` : '';

  const lines: string[] = [
    `### ${VERDICT_HEADLINE[report.verdict]}`,
    '',
    `LockSmith checked ${countLabel(report.statementCount, 'statement')}${where} against PostgreSQL ${report.pgVersion}. Found: ${counts.length > 0 ? counts.join(', ') : 'nothing serious'}.`,
  ];

  if (report.failClosed) {
    lines.push('', "**A person needs to review this one.** LockSmith won't write a safer version for it.");
  }

  const notChecked = options.notChecked ?? [];
  if (notChecked.length > 0) {
    lines.push(
      '',
      `**Not checked:** ${notChecked.map(fileNote).join(', ')}. This report doesn't cover ${notChecked.length === 1 ? 'that file' : 'those files'}.`,
    );
  }

  if (report.findings.length > 0) {
    const shown = new Set(
      [...report.findings]
        .sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity))
        .slice(0, MAX_CHAT_FINDINGS),
    );
    lines.push('', '#### What it found', '');
    for (const f of report.findings.filter((finding) => shown.has(finding))) {
      const place = f.ruleCode === 'PG_MISSING_LOCK_TIMEOUT' ? 'Whole file' : `Line ${f.lineStart}`;
      lines.push(
        `- **${place}, ${f.severity.toLowerCase()}:** ${sanitizeMarkdownText(f.title)}.${describeImpact(f)}`,
      );
    }
    if (report.findings.length > shown.size) {
      lines.push(`- ${report.findings.length - shown.size} more in the LockSmith panel.`);
    }
  }

  const { cascadedTables, edges } = report.cascadeGraph;
  if (cascadedTables.length > 0) {
    lines.push('', `#### ${countLabel(cascadedTables.length, 'linked table')} would wait too`, '');
    for (const table of cascadedTables) {
      const edge =
        edges.find((e) => e.cascadesLock && e.fromTable === table) ??
        edges.find((e) => e.cascadesLock && e.toTable === table);
      const other = edge && (edge.fromTable === table ? edge.toTable : edge.fromTable);
      lines.push(`- ${safeInlineCode(table)}${other ? `, linked to ${safeInlineCode(other)}` : ''}`);
    }
  }

  return lines.join('\n').trim();
}

/** The choices offered at the approval gate. Option A is left out when it can't be done safely. */
export function decisionOptionLines(canAutoRewrite: boolean): string[] {
  return [
    ...(canAutoRewrite
      ? ['- **A:** Write a safer version in three phases and add it here as three sub-tasks.']
      : []),
    '- **B:** Keep this SQL and add time limits: 2 seconds to get a lock, 30 seconds to run.',
    '- **C:** Log a risk waiver on this ticket for a planned maintenance window.',
  ];
}

/** Shows "big.sql (>256KB limit)" with the name as code and the reason as text. */
function fileNote(note: string): string {
  const [, name, reason] = /^(.*?)(?: \(([^()]*)\))?$/.exec(note) ?? [];
  return `${safeInlineCode(name || note)}${reason ? ` (${sanitizeMarkdownText(reason)})` : ''}`;
}

/** Joins ticket numbers for a sentence: "**PLAT-1**, **PLAT-2** and **PLAT-3**". */
function ticketList(subtasks: { key: string }[]): string {
  const keys = subtasks.map((s) => `**${sanitizeMarkdownText(s.key)}**`);
  return keys.length < 2 ? keys.join('') : `${keys.slice(0, -1).join(', ')} and ${keys[keys.length - 1]}`;
}

function replyWith(canAutoRewrite: boolean): string[] {
  return canAutoRewrite
    ? ['Nothing has been changed. Reply with **A**, **B**, or **C**:']
    : [
        'Option A is **disabled** until a person has reviewed the SQL. Nothing has been changed.',
        '',
        'Reply with **B** or **C**:',
      ];
}

export function renderDecisionGateMarkdown(
  report: AuditReport,
  issueKey?: string,
  options: { existingSubtasks?: { key: string }[]; sqlChanged?: boolean; notChecked?: string[] } = {},
): string {
  const canAutoRewrite = report.plan.applicable && !report.failClosed;
  const existing = canAutoRewrite ? (options.existingSubtasks ?? []) : [];

  return [
    ...(options.sqlChanged
      ? ['The SQL on this ticket has changed since my last report, so please look at this one first.', '']
      : []),
    renderChatReport(report, issueKey, { notChecked: options.notChecked }),
    '',
    '---',
    '',
    '### Your call',
    '',
    ...(existing.length > 0
      ? [`The safer version is already on this ticket, in ${ticketList(existing)}. Picking A again won't add it twice.`, '']
      : []),
    ...replyWith(canAutoRewrite),
    '',
    ...decisionOptionLines(canAutoRewrite),
    '',
    'For the full detail on each line, open **LockSmith DDL Audit** from the apps icon on this ticket.',
  ].join('\n');
}

/** Sent when a reply is not a clear choice. Nothing runs until there is one. */
export function renderChoiceNeededMarkdown(report: AuditReport): string {
  const canAutoRewrite = report.plan.applicable && !report.failClosed;
  const example = report.findings.find((f) => f.ruleCode !== 'PG_MISSING_LOCK_TIMEOUT');
  return [
    '### I need a clear choice',
    '',
    ...replyWith(canAutoRewrite),
    '',
    ...decisionOptionLines(canAutoRewrite),
    '',
    ...(example
      ? [`You can also ask about a problem, for example **why is line ${example.lineStart} ${example.severity.toLowerCase()}?**`, '']
      : []),
    'If you changed the SQL on the ticket, reply **check again**.',
  ].join('\n');
}

/** Answers a question about the report with what the engine already knows. No model is involved. */
export function renderExplanationMarkdown(
  report: AuditReport,
  about: { lines: number[]; findingIds: string[] },
  options: { waiting?: boolean } = {},
): string {
  const named = about.lines.length > 0 || about.findingIds.length > 0;
  const found = report.findings.filter(
    (f) =>
      !named ||
      about.findingIds.includes(f.id) ||
      about.lines.some((line) => line >= f.lineStart && line <= Math.max(f.lineEnd, f.lineStart)),
  );
  const shown = found.slice(0, MAX_CHAT_FINDINGS);
  const place = (f: Finding) =>
    f.ruleCode === 'PG_MISSING_LOCK_TIMEOUT' ? 'Whole file' : `Line ${f.lineStart}`;

  const answer: string[] = [];
  if (shown.length === 0) {
    const withProblems = [...new Set(report.findings.map((f) => f.lineStart))].sort((x, y) => x - y);
    answer.push(
      "### I didn't find a problem there",
      '',
      withProblems.length > 0
        ? `The problems are on ${withProblems.length === 1 ? 'line' : 'lines'} ${listNumbers(withProblems)}.`
        : 'I found no problems in this SQL.',
    );
  }
  for (const f of shown) {
    answer.push(
      ...(answer.length > 0 ? [''] : []),
      `### ${place(f)}: ${sanitizeMarkdownText(f.title)}`,
      '',
      ...(named && f.sqlSnippet ? [safeCodeFence(f.sqlSnippet, 'sql'), ''] : []),
      `**Why it's ${f.severity.toLowerCase()}:** ${sanitizeMarkdownText(f.explanation)}`,
      '',
      `**The safer way:** ${sanitizeMarkdownText(f.recommendation)}`,
    );
  }
  if (found.length > shown.length) {
    answer.push('', `${found.length - shown.length} more in the LockSmith panel.`);
  }

  const canAutoRewrite = report.plan.applicable && !report.failClosed;
  answer.push(
    '',
    '---',
    '',
    options.waiting
      ? `Nothing has been changed. Reply with ${canAutoRewrite ? '**A**, **B**, or **C**' : '**B** or **C**'}, or ask about another line.`
      : 'If the SQL changes, reply **check again**.',
  );
  return answer.join('\n');
}

function listNumbers(numbers: number[]): string {
  return numbers.length < 2
    ? numbers.join('')
    : `${numbers.slice(0, -1).join(', ')} and ${numbers[numbers.length - 1]}`;
}

export function renderWhichTicketMarkdown(options: { lostEarlierSql?: boolean } = {}): string {
  return [
    '### Which ticket should I check?',
    '',
    options.lostEarlierSql
      ? "This chat isn't linked to a ticket, and I no longer have the SQL from earlier. Reply with one of these:"
      : "This chat isn't linked to a ticket, so I can't see any SQL yet. Reply with one of these:",
    '',
    '- The ticket number, for example `PLAT-123`.',
    '- Your PostgreSQL migration, pasted here.',
    '- **sample**, to see a check of the built-in example.',
  ].join('\n');
}

export function renderCannotOpenMarkdown(ticket: string): string {
  const name = ticket.includes('-') ? safeInlineCode(ticket) : 'that ticket';
  return [
    `### I can't open ${name}`,
    '',
    "Check the number, and that you're allowed to see the ticket. Then send the number again, or paste the SQL here.",
  ].join('\n');
}

export function renderCannotReadLinkMarkdown(urls: string[]): string {
  return [
    `### I couldn't read ${urls.length === 1 ? 'that file' : 'those files'}`,
    '',
    ...urls.map((url) => `- ${safeInlineCode(url)}`),
    '',
    'It has to be a `.sql` file in a public GitHub repository, up to 256 KB. Send the link again, or paste the SQL here.',
  ].join('\n');
}

export function renderNoSqlMarkdown(issueKey: string, skipped: string[] = []): string {
  return [
    `### I didn't find any SQL in ${sanitizeMarkdownText(issueKey)}`,
    '',
    'I looked at the description, the last five comments and attached `.sql` files. Reply with one of these:',
    '',
    '- **check again**, after you add the SQL to the ticket or attach a `.sql` file (up to 256 KB).',
    '- Your PostgreSQL migration, pasted here.',
    '- A public `raw.githubusercontent.com` link to a `.sql` file.',
    '- **sample**, to see a check of the built-in example.',
    ...(skipped.length > 0 ? ['', `**Not read:** ${skipped.map(fileNote).join(', ')}`] : []),
  ].join('\n');
}

/** Answers a message in a chat whose check is finished, such as "thanks". */
export function renderLastResultMarkdown(last: {
  issueKey: string;
  decision?: string;
  createdSubtasks: { key: string }[];
}): string {
  const result =
    last.decision === 'A'
      ? last.createdSubtasks.length > 0
        ? `You picked A. The safer version is in ${ticketList(last.createdSubtasks)}.`
        : 'You picked A. The three SQL files are in my message above.'
      : last.decision === 'B'
        ? 'You picked B. The SQL with time limits is in a comment on the ticket.'
        : last.decision === 'C'
          ? 'You picked C. The waiver is in a comment on the ticket.'
          : 'I found no blocking locks in its SQL.';
  return [
    last.issueKey ? `### ${sanitizeMarkdownText(last.issueKey)} is done` : '### This check is done',
    '',
    result,
    '',
    'If the SQL changes, reply **check again**. To read about each problem, open **LockSmith DDL Audit** from the apps icon on the ticket.',
  ].join('\n');
}

export function renderPhasePlanMarkdown(
  report: AuditReport,
  createdSubtasks: { key: string; summary: string }[] = [],
  options: { alreadyThere?: boolean } = {},
): string {
  // The SQL is already in the sub-tasks, so the chat only needs the order to run them in.
  if (createdSubtasks.length === report.plan.phases.length) {
    return [
      options.alreadyThere
        ? '### The three sub-tasks are already on this ticket'
        : '### Done: three sub-tasks added',
      '',
      ...createdSubtasks.map(
        (st) => `- **${sanitizeMarkdownText(st.key)}**: ${sanitizeMarkdownText(st.summary)}`,
      ),
      '',
      'The SQL is in each sub-task. Run them in this order:',
      '',
      '1. `01_expand.sql` before you deploy the new app version.',
      '2. `02_backfill_batched.sql` after that deploy, until no rows are left.',
      '3. `03_contract.sql` once no old app version is running.',
    ].join('\n');
  }

  const lines: string[] = [
    '### Option A: 3-phase Expand-Contract plan',
    '',
    sanitizeMarkdownText(report.plan.summary),
    '',
  ];

  if (createdSubtasks.length > 0) {
    lines.push('**Jira sub-tasks created:**');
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
