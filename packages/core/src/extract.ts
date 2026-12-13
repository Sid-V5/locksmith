export interface ExtractedSqlInput {
  migrationSql: string;
  schemaSql?: string;
  githubRawUrls: string[];
  sourceHint: 'fenced_sql' | 'inline_ddl' | 'github_url' | 'none';
}

export type HumanDecision = 'A' | 'B' | 'C' | 'UNKNOWN';

const DDL_START_REGEX =
  /\b(ALTER\s+TABLE|CREATE\s+(?:UNIQUE\s+)?INDEX|DROP\s+(?:TABLE|INDEX)|TRUNCATE|VACUUM\s+FULL|CLUSTER|REINDEX|LOCK\s+TABLE|ALTER\s+TYPE|DO\s+\$)/i;

/**
 * Normalizes public GitHub SQL links (including github.com/.../blob/... -> raw.githubusercontent.com)
 * while strictly restricting hosts to public GitHub raw endpoints to prevent SSRF.
 */
export function extractSafeGithubRawSqlUrls(text: string): string[] {
  const urls = new Set<string>();
  const urlMatches = text.match(/https:\/\/[^\s<>")'\]]+\.sql(?:\?[^\s<>")'\]]*)?/gi) ?? [];

  for (const rawMatch of urlMatches) {
    try {
      const parsed = new URL(rawMatch);
      if (parsed.protocol !== 'https:') continue;

      if (
        parsed.hostname === 'raw.githubusercontent.com' ||
        parsed.hostname === 'gist.githubusercontent.com'
      ) {
        urls.add(parsed.toString());
        continue;
      }

      if (parsed.hostname === 'github.com') {
        // Convert https://github.com/{owner}/{repo}/blob/{ref}/{path}.sql
        const blobMatch = /^\/([^/]+)\/([^/]+)\/blob\/(.+\.sql)$/i.exec(parsed.pathname);
        if (blobMatch) {
          urls.add(
            `https://raw.githubusercontent.com/${blobMatch[1]}/${blobMatch[2]}/${blobMatch[3]}`,
          );
        }
      }
    } catch {
      // Ignore malformed URLs
    }
  }
  return Array.from(urls);
}

/**
 * Extracts SQL statements from Jira issue descriptions, comments, or ADF plain text.
 * Supports fenced ```sql blocks, generic fenced code blocks containing DDL,
 * raw inline DDL text, and public GitHub raw .sql URLs.
 */
export function extractSqlFromText(text: string): ExtractedSqlInput {
  const githubRawUrls = extractSafeGithubRawSqlUrls(text);

  // 1. Look for fenced code blocks
  const blockRegex = /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g;
  const sqlBlocks: { lang: string; content: string }[] = [];
  let match: RegExpExecArray | null;
  while ((match = blockRegex.exec(text)) !== null) {
    const lang = (match[1] ?? '').toLowerCase();
    const content = (match[2] ?? '').trim();
    if (!content) continue;
    if (
      lang === 'sql' ||
      lang === 'postgres' ||
      lang === 'postgresql' ||
      lang === 'pgsql' ||
      DDL_START_REGEX.test(content) ||
      /\bCREATE\s+TABLE\b/i.test(content)
    ) {
      sqlBlocks.push({ lang, content });
    }
  }

  if (sqlBlocks.length > 0) {
    const schemaParts: string[] = [];
    const migrationParts: string[] = [];

    for (const block of sqlBlocks) {
      const hasAlterOrMigration = DDL_START_REGEX.test(block.content);
      const hasCreateTable = /\bCREATE\s+(?:TEMP(?:ORARY)?\s+|UNLOGGED\s+)?TABLE\b/i.test(
        block.content,
      );
      if (hasCreateTable && !hasAlterOrMigration) {
        schemaParts.push(block.content);
      } else {
        migrationParts.push(block.content);
      }
    }

    if (migrationParts.length > 0) {
      return {
        migrationSql: migrationParts.join('\n\n'),
        schemaSql: schemaParts.length > 0 ? schemaParts.join('\n\n') : undefined,
        githubRawUrls,
        sourceHint: 'fenced_sql',
      };
    }

    // Only CREATE TABLE blocks found
    return {
      migrationSql: schemaParts.join('\n\n'),
      githubRawUrls,
      sourceHint: 'fenced_sql',
    };
  }

  // 2. Look for raw inline SQL lines starting with SQL DDL keywords
  if (DDL_START_REGEX.test(text)) {
    const lines = text.split(/\r?\n/);
    const sqlLines: string[] = [];
    let capturing = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!capturing) {
        if (
          DDL_START_REGEX.test(trimmed) ||
          /^(SET\s+(?:LOCAL\s+)?(?:lock_timeout|statement_timeout)|BEGIN\b|CREATE\s+TABLE\b|--)/i.test(
            trimmed,
          )
        ) {
          capturing = true;
          sqlLines.push(line);
        }
      } else {
        if (trimmed === '' && sqlLines.length > 0) {
          sqlLines.push(line);
          continue;
        }
        if (
          /^(ALTER|CREATE|DROP|TRUNCATE|VACUUM|CLUSTER|REINDEX|LOCK|SET|BEGIN|COMMIT|ROLLBACK|DO|END|EXECUTE|RESET|SELECT|UPDATE|INSERT|DELETE|WITH|FOR|WHERE|FROM|AND|OR|\$|--|\/\*|\s+[A-Za-z_"])/i.test(
            trimmed,
          ) ||
          trimmed.endsWith(';') ||
          trimmed.endsWith(',')
        ) {
          sqlLines.push(line);
        } else {
          capturing = false;
        }
      }
    }
    const candidate = sqlLines.join('\n').trim();
    if (candidate.length > 0) {
      return {
        migrationSql: candidate,
        githubRawUrls,
        sourceHint: 'inline_ddl',
      };
    }
  }

  return {
    migrationSql: '',
    githubRawUrls,
    sourceHint: githubRawUrls.length > 0 ? 'github_url' : 'none',
  };
}

/**
 * Extracts plain text (including fenced code blocks) from Jira Atlassian Document Format (ADF) JSON.
 */
export function extractTextFromAdf(node: unknown): string {
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) {
    return node.map(extractTextFromAdf).filter(Boolean).join('\n');
  }
  const obj = node as Record<string, unknown>;
  const type = typeof obj.type === 'string' ? obj.type : '';
  if (type === 'text' && typeof obj.text === 'string') {
    return obj.text;
  }
  if (type === 'codeBlock') {
    const attrs = (obj.attrs ?? {}) as Record<string, unknown>;
    const lang = typeof attrs.language === 'string' ? attrs.language : 'sql';
    const body = extractTextFromAdf(obj.content);
    return `\`\`\`${lang}\n${body}\n\`\`\``;
  }
  if (type === 'inlineCard' || type === 'blockCard') {
    const attrs = (obj.attrs ?? {}) as Record<string, unknown>;
    return typeof attrs.url === 'string' ? attrs.url : '';
  }
  if (type === 'hardBreak') return '\n';

  const content = Array.isArray(obj.content) ? obj.content : [];
  const joined = content
    .map(extractTextFromAdf)
    .join(type === 'paragraph' || type === 'heading' ? '' : '\n');
  return joined;
}

/**
 * Deterministically interprets a human reply to the A2A input-required gate.
 */
export function parseHumanDecision(input: string): HumanDecision {
  const clean = input.trim();
  if (!clean) return 'UNKNOWN';
  const normalized = clean.toLowerCase();

  // Direct letter or "Option A" / "(A)" / "choose A"
  if (/^(?:option\s+)?\(?a\)?[\s.:!-]*$/i.test(clean)) return 'A';
  if (/^(?:option\s+)?\(?b\)?[\s.:!-]*$/i.test(clean)) return 'B';
  if (/^(?:option\s+)?\(?c\)?[\s.:!-]*$/i.test(clean)) return 'C';

  const optionMatch = /\boption\s*\(?([abc])\)?\b/i.exec(clean);
  if (optionMatch) return optionMatch[1].toUpperCase() as HumanDecision;

  if (/\b(expand[- ]?contract|3[- ]?phase|three[- ]?phase|sub-?tasks?|rewrite|synthesize)\b/.test(normalized)) {
    return 'A';
  }
  if (/\b(lock_timeout|statement_timeout|guardrail|wrapper|wrap)\b/.test(normalized)) {
    return 'B';
  }
  if (/\b(waiver|maintenance[- ]?window|dba\s+override|approve\s+downtime|proceed\s+as[- ]?is)\b/.test(normalized)) {
    return 'C';
  }

  // Fallback: leading letter followed by space or punctuation e.g. "A - go ahead"
  const leading = /^\(?([abc])\)?(?:[\s,.:;-]|$)/i.exec(clean);
  if (leading) return leading[1].toUpperCase() as HumanDecision;

  return 'UNKNOWN';
}
