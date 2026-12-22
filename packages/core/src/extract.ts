export interface ExtractedSqlInput {
  migrationSql: string;
  schemaSql?: string;
  githubRawUrls: string[];
  sourceHint: 'fenced_sql' | 'inline_ddl' | 'github_url' | 'none';
}

export type HumanDecision = 'A' | 'B' | 'C' | 'UNKNOWN';

const DDL_START_REGEX =
  /\b(ALTER\s+TABLE|CREATE\s+(?:UNIQUE\s+)?INDEX|DROP\s+(?:TABLE|INDEX)|TRUNCATE|VACUUM\s+FULL|VACUUM\s*\([^)]*\bFULL\b|CLUSTER|REINDEX|LOCK\s+TABLE|ALTER\s+TYPE|DO\s+\$)/i;

const CREATE_TABLE_REGEX = /\bCREATE\s+(?:TEMP(?:ORARY)?\s+|UNLOGGED\s+)?TABLE\b/i;

const IDENT = String.raw`(?:"[^"]+"|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][\w$]*))?`;
const IDENT_LIST = String.raw`${IDENT}(?:\s*,\s*${IDENT})*`;

/** How a schema change really begins. Tells `CREATE INDEX i ON t (c)` from "the CREATE INDEX is slow". */
const DDL_SHAPE = new RegExp(
  [
    String.raw`^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${IDENT}\s*\*?\s*(?:$|(?:ADD|DROP|ALTER|RENAME|SET|RESET|ENABLE|DISABLE|VALIDATE|OWNER|ATTACH|DETACH|INHERIT|NO|CLUSTER|REPLICA|FORCE|OF|NOT)\b)`,
    String.raw`^ALTER\s+TYPE\s+${IDENT}\s*(?:$|(?:ADD|RENAME|OWNER|SET|DROP|ALTER)\b)`,
    String.raw`^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:${IDENT}\s*$|(?:${IDENT}\s+)?ON\s+(?:ONLY\s+)?${IDENT}\s*(?:$|\(|USING\b))`,
    String.raw`^CREATE\s+(?:TEMP(?:ORARY)?\s+|UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${IDENT}\s*(?:$|\(|AS\b|PARTITION\b)`,
    String.raw`^DROP\s+(?:TABLE|INDEX)\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?${IDENT_LIST}\s*(?:$|;|,|(?:CASCADE|RESTRICT)\b)`,
    String.raw`^TRUNCATE\s+TABLE\s+(?:ONLY\s+)?${IDENT_LIST}\s*(?:$|;|,|\*|(?:RESTART|CONTINUE|CASCADE|RESTRICT)\b)`,
    String.raw`^LOCK\s+TABLE\s+(?:ONLY\s+)?${IDENT_LIST}\s*(?:$|;|,|IN\b|NOWAIT\b)`,
    String.raw`^LOCK\s+(?:ONLY\s+)?${IDENT_LIST}\s+IN\s+[A-Z ]+\bMODE\b`,
    String.raw`^VACUUM\s*(?:FULL\b|\([^)]*\bFULL\b[^)]*\))[^.?!]*(?:;|$)`,
    String.raw`^REINDEX\s+(?:\([^)]*\)\s*)?(?:TABLE|INDEX|SCHEMA|DATABASE|SYSTEM)\b[^.?!]*(?:;|$)`,
    String.raw`^(?:TRUNCATE|CLUSTER)\s+(?:ONLY\s+|VERBOSE\s+)?${IDENT_LIST}(?:\s+(?:USING\s+${IDENT}|RESTART\s+IDENTITY|CONTINUE\s+IDENTITY|CASCADE|RESTRICT))*\s*;`,
    String.raw`^DO\s+(?:LANGUAGE\s+\w+\s+)?\$\w*\$\s*(?:$|DECLARE\b|BEGIN\b|<<)`,
  ].join('|'),
  'i',
);

/** Other statements a migration can hold. LockSmith needs to see them too, so none is left out quietly. */
const OTHER_SHAPE = new RegExp(
  [
    String.raw`^SET\s+(?:LOCAL\s+|SESSION\s+)?[\w.]+\s*(?:=|TO\b)`,
    String.raw`^UPDATE\s+(?:ONLY\s+)?${IDENT}\s+(?:(?:AS\s+)?\w+\s+)?SET\b`,
    String.raw`^(?:INSERT\s+INTO|DELETE\s+FROM|MERGE\s+INTO|COMMENT\s+ON|START\s+TRANSACTION|REFRESH\s+MATERIALIZED)\b`,
    String.raw`^(?:BEGIN|COMMIT|ROLLBACK)(?:\s+(?:WORK|TRANSACTION))?\s*(?:;|$)`,
    String.raw`^SELECT\b.*(?:\bFROM\b|\()`,
    String.raw`^WITH\s+(?:RECURSIVE\s+)?${IDENT}\s*(?:\([^)]*\)\s*)?AS\b`,
    String.raw`^(?:CREATE\s+(?:OR\s+REPLACE\s+)?|ALTER\s+|DROP\s+)(?:AGGREGATE|COLLATION|CONSTRAINT|DATABASE|DEFAULT|DOMAIN|EVENT|EXTENSION|FOREIGN|FUNCTION|INDEX|MATERIALIZED|OWNED|POLICY|PROCEDURE|PUBLICATION|ROLE|RULE|SCHEMA|SEQUENCE|SERVER|STATISTICS|SUBSCRIPTION|SYSTEM|TRIGGER|TYPE|USER|VIEW)\s+\S+`,
  ].join('|'),
  'i',
);

const COMMAND =
  /^(?:ALTER|CREATE|DROP|TRUNCATE|VACUUM|CLUSTER|REINDEX|LOCK|REFRESH|COMMENT\s+ON|GRANT|REVOKE|SET|RESET|BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|DO|CALL|EXECUTE|PREPARE|SELECT|INSERT|UPDATE|DELETE|MERGE|WITH|COPY|ANALYZE)\b/i;

/** The same words in capitals, unless the next word shows it is ordinary writing ("DO NOT run this"). */
const COMMAND_IN_CAPITALS =
  /^(?:ALTER|CREATE|DROP|TRUNCATE|VACUUM|CLUSTER|REINDEX|LOCK|REFRESH|COMMENT|GRANT|REVOKE|SET|RESET|BEGIN|START|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|DO|CALL|EXECUTE|PREPARE|SELECT|INSERT|UPDATE|DELETE|MERGE|WITH|COPY|ANALYZE)\b(?!\s+(?:the|a|an|this|that|these|those|it|our|your|all|any|not|NOT|to|for|and|or|in|on|by|is|was|with)\s)/;

const CONTINUES_STATEMENT =
  /^(?:(?:ADD|ALTER|DROP|RENAME|SET|RESET|TYPE|USING|ON|ONLY|CASCADE|RESTRICT|REFERENCES|CONSTRAINT|PRIMARY|FOREIGN|UNIQUE|CHECK|EXCLUDE|NOT|NULL|DEFAULT|GENERATED|COLLATE|INCLUDE|WHERE|WITH|TABLESPACE|PARTITION|VALIDATE|OWNER|ENABLE|DISABLE|ATTACH|DETACH|CONCURRENTLY|IF|TO|AS|IS|IN|FROM|AND|OR|SELECT|VALUES|INTO|JOIN|GROUP|ORDER|LIMIT|RETURNING|FOR|LANGUAGE|NOWAIT|RESTART|CONTINUE|DEFERRABLE|INITIALLY)\b|[()"$]|--|\/\*)/i;

const LIST_MARK = /^\s*(?:(?:[-*\u2022>]|\d+[.)])\s+)+/;

/** Follows quotes, comments and brackets, so a statement written over several lines stays whole. */
class SqlScanner {
  private closing = '';
  private depth = 0;
  private last = ';';
  /** Where the last finished statement ends in the text given to `feed`, or -1. */
  lastEnd = -1;

  feed(text: string): this {
    this.lastEnd = -1;
    let i = 0;
    while (i < text.length) {
      if (this.closing) {
        const end = text.indexOf(this.closing, i);
        if (end < 0) return this;
        i = end + this.closing.length;
        if (this.closing !== '*/' && this.closing !== '\n') this.last = 'x';
        this.closing = '';
        continue;
      }
      const c = text[i];
      if (c === '-' && text[i + 1] === '-') {
        const end = text.indexOf('\n', i);
        if (end < 0) return this;
        i = end + 1;
        continue;
      }
      if (c === '/' && text[i + 1] === '*') {
        this.closing = '*/';
        i += 2;
        continue;
      }
      if (c === "'" || c === '"') {
        this.closing = c;
        i += 1;
        continue;
      }
      const dollar = c === '$' ? /^\$(?:[A-Za-z_]\w*)?\$/.exec(text.slice(i, i + 70)) : null;
      if (dollar) {
        this.closing = dollar[0];
        i += dollar[0].length;
        continue;
      }
      if (c === '(') this.depth += 1;
      else if (c === ')') this.depth = Math.max(0, this.depth - 1);
      else if (c === ';' && this.depth === 0) this.lastEnd = i;
      if (!/\s/.test(c)) this.last = c;
      i += 1;
    }
    return this;
  }

  /** Inside a bracket, a quoted text or a code body. */
  get inside(): boolean {
    return this.closing !== '' || this.depth > 0;
  }

  get ended(): boolean {
    return !this.inside && this.last === ';';
  }
}

/** Leaves out the words after the last statement on a line: "ALTER TABLE ...; thanks!" */
function withoutTail(sql: string): string {
  const scan = new SqlScanner().feed(sql);
  if (scan.inside || scan.lastEnd < 0) return sql;
  const tail = sql.slice(scan.lastEnd + 1).trim();
  const isSql = tail === '' || /^(?:--|\/\*)/.test(tail) || COMMAND.test(tail) || DDL_START_REGEX.test(tail);
  return isSql ? sql : sql.slice(0, scan.lastEnd + 1);
}

/**
 * The SQL that starts on this line, or null when the line is ordinary writing.
 * A chat message needs clearer SQL than a ticket, because people also ask about SQL there.
 */
function statementStart(line: string, following: string, chat: boolean): string | null {
  const text = line.replace(LIST_MARK, '').trim();
  // Comments, and psql commands such as \i file.sql
  if (/^(?:--|\/\*|\\[a-z!])/i.test(text)) return text;
  const finished = new SqlScanner().feed(text).lastEnd >= 0;
  if (!finished && /\?$/.test(text)) return null;

  if (COMMAND.test(text)) {
    const looksLikeSql = DDL_SHAPE.test(text) || OTHER_SHAPE.test(text) || COMMAND_IN_CAPITALS.test(text);
    const prose = !finished && /[.!:]$/.test(text);
    if (/;$/.test(text) || (looksLikeSql && !prose)) return withoutTail(text);
  }

  const found: string[] = [];
  const mentions = new RegExp(DDL_START_REGEX.source, 'gi');
  for (let m = mentions.exec(text); m; m = mentions.exec(text)) {
    const before = text.slice(0, m.index).trimEnd();
    if (before.endsWith('`')) {
      const sql = text.slice(m.index).split('`')[0].trim();
      if (DDL_SHAPE.test(sql)) found.push(/;$/.test(sql) ? sql : `${sql};`);
      mentions.lastIndex = Math.max(mentions.lastIndex, m.index + sql.length);
      continue;
    }
    const sql = text.slice(m.index);
    if (!DDL_SHAPE.test(sql)) continue;
    const clear = /[:>\-\u2013\u2014]$/.test(before) || sql.includes(';') || following.includes(';');
    if (chat && !clear) continue;
    found.push(withoutTail(sql));
    break;
  }
  return found.length > 0 ? found.join('\n') : null;
}

/** Finds SQL that was written straight into the text, without a code block. */
function inlineSql(text: string, chat: boolean): string {
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let scan: SqlScanner | null = null;
  let unfinished = false;

  const keep = (sql: string, scanner: SqlScanner) => {
    kept.push(sql);
    scan = scanner.feed(`${sql}\n`);
    unfinished = !scan.ended;
  };

  lines.forEach((line, i) => {
    const bare = line.replace(LIST_MARK, '').trim();
    if (scan) {
      const goesOn =
        scan.inside ||
        (!scan.ended &&
          !DDL_SHAPE.test(bare) &&
          (CONTINUES_STATEMENT.test(bare) || /[;,]$/.test(bare)));
      if (bare === '' || goesOn) {
        keep(line, scan);
        return;
      }
    }
    const start = bare === '' ? null : statementStart(line, lines.slice(i + 1).join('\n'), chat);
    if (start === null) {
      scan = null;
      return;
    }
    // The statement above has no semicolon. Close it, so both are checked.
    if (unfinished) kept.push(';');
    keep(start, new SqlScanner());
  });

  const sql = kept.join('\n').trim();
  return DDL_START_REGEX.test(sql) || CREATE_TABLE_REGEX.test(sql) ? sql : '';
}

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
 * Pass `chat: true` for a chat message, where "is the CREATE INDEX safe?" is a question and not SQL.
 */
export function extractSqlFromText(text: string, options: { chat?: boolean } = {}): ExtractedSqlInput {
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

  // 2. Look for SQL written straight into the text
  const inline = inlineSql(text, options.chat ?? false);
  if (inline) {
    return {
      migrationSql: inline,
      githubRawUrls,
      sourceHint: 'inline_ddl',
    };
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

const FILLER =
  /^(?:(?:@\S+|ok(?:ay)?|yes|yep|yeah|sure|please|pls|hi|hello|hey|right|great|good|thanks|thank you|so|then|now|well|alright)[\s,.!:]+)+/i;

const PICK =
  /^(?:i(?:'ll|'d| will| would)?(?: like| want)?(?: to)?(?: go with| go for| go| choose| pick| select| take| use| say)?|let'?s(?: go with| go for| do| use| take| try)|go (?:with|for|ahead with)|choose|pick|select|use|do|take|apply|approved?|confirm(?:ed)?|run|try|with|reply|(?:my |the )?(?:choice|answer)(?: is)?|it'?s)\s*:?\s+/i;

/** What may follow a bare letter: nothing, punctuation, or a few polite words. "a quick question" may not. */
const AFTER_LETTER =
  /^(?:[^\p{L}\p{N}]*$|\s*[.,:;!)\-\u2013\u2014](?=\s)|\s+(?:please|pls|thanks|thank you|thx|now|then|instead|because|since|for|it is|is fine|is good|works|sounds good|looks good|go ahead)\b)/iu;

const QUESTION_START =
  /^(?:what|why|how|when|where|who|whose|which|is|are|am|was|were|does|did|can|could|should|would|will|shall|may|might|explain|tell|describe|show|help|compare|do\s+(?:i|we|you|they|it|the|these|those|this))\b/i;

const REFUSAL =
  /\b(?:not|never|no|nope|don'?t|doesn'?t|won'?t|can'?t|cannot|without|cancel|stop|wait|hold|skip|undo|except|myself|ourselves|later)\b/i;

const UNSURE =
  /\b(?:what|why|how|whether|explain|difference|unsure|confus\w*|mean(?:s|ing)?|maybe|perhaps|probably|might|wonder\w*|versus|vs)\b/i;

const MAX_CHOICE_WORDS = 15;

const ORDER = String.raw`^(?:go ahead and |let'?s |i(?:'d| would)? (?:want|like) (?:you )?to )?`;
const ORDER_A = new RegExp(
  String.raw`${ORDER}(?:generate|create|write|add|make|build|synthesi[sz]e|produce|split|run|use|do)\b.*(?:\bexpand[- ]?(?:and[- ])?contract\b|(?:3|three)[- ]?phases?\b|\bsub-?tasks\b|\bsafer version\b|\brewrite\b)|${ORDER}rewrite\b`,
  'i',
);
const ORDER_B = new RegExp(
  String.raw`${ORDER}(?:wrap|add|use|set|apply)\b.*(?:lock_timeout|statement_timeout|\btime[- ]?(?:out|limit)s?\b|\bguard ?rails?\b|\bwrapper\b)`,
  'i',
);
const ORDER_C = new RegExp(
  String.raw`${ORDER}(?:log|record|file|write|create|add|request|raise|sign|approve|proceed)\b.*(?:\bwaiver\b|\bmaintenance[- ]?window\b|\bdba override\b|\bdowntime\b|\bas[- ]is\b)`,
  'i',
);

/**
 * Reads a reply to "A, B, or C". Only a short, clear choice counts. A question, a "don't", or two
 * letters at once is UNKNOWN, so LockSmith asks again instead of acting on a guess.
 */
export function parseHumanDecision(input: string): HumanDecision {
  const clean = input
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[*_`"\u201c\u201d]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const text = clean.replace(FILLER, '');
  if (
    !text ||
    clean.includes('?') ||
    clean.split(' ').length > MAX_CHOICE_WORDS ||
    QUESTION_START.test(text) ||
    REFUSAL.test(clean) ||
    UNSURE.test(clean)
  ) {
    return 'UNKNOWN';
  }

  const named = new Set(
    Array.from(clean.matchAll(/\boption\s*\(?([abc])\)?(?![\w-])/gi), (m) => m[1].toUpperCase()),
  );
  if (named.size > 1) return 'UNKNOWN';

  const picked = text.replace(PICK, '');
  const choice = /^(?:option\s*)?\(?([abc])\)?(?=$|[^\p{L}\p{N}_'])/iu.exec(picked);
  if (choice) {
    const rest = picked.slice(choice[0].length);
    const letter = choice[1].toUpperCase() as 'A' | 'B' | 'C';
    const another =
      Array.from(named).some((n) => n !== letter) ||
      /(?:\bor\b|\band\b|[/&,+])\s*(?:option\s*)?\(?[abc]\)?(?=$|[^\p{L}\p{N}_'])/iu.test(rest);
    if (another) return 'UNKNOWN';
    if (AFTER_LETTER.test(rest)) return letter;
  }
  if (/\bonly\b/i.test(text)) return 'UNKNOWN';

  const orders = [
    ORDER_A.test(text) ? 'A' : null,
    ORDER_B.test(text) && !/\d/.test(text) ? 'B' : null,
    ORDER_C.test(text) ? 'C' : null,
  ].filter((o): o is 'A' | 'B' | 'C' => o !== null);
  return orders.length === 1 && [...named].every((n) => n === orders[0]) ? orders[0] : 'UNKNOWN';
}

/** Code, an escaped character, or the two spaces that Markdown needs in front of a line break. */
const MARKDOWN = /(```[\s\S]*?(?:```|$)|`[^`\n]+`)|\\([!-/:-@[-`{-~])|(?: {2,}|\\)(?=\r?\n)/g;

/**
 * Rovo Chat sends what people type as Markdown, so `order_items` arrives as `order\_items`. Gives back
 * the text they typed. Code blocks and `code` are sent as they are, and stay that way.
 */
export function plainTextFromMarkdown(markdown: string): string {
  return markdown.replace(MARKDOWN, (_all, code?: string, escaped?: string) => code ?? escaped ?? '');
}

/**
 * Recognizes a question about the report, such as "why is line 3 critical?" or "explain F-002". Returns the
 * lines and findings it names, or empty lists when it asks about all of them.
 */
export function asksAboutReport(text: string): { lines: number[]; findingIds: string[] } | null {
  const t = text.toLowerCase().replace(/[`*"\u201c\u201d]/g, '').replace(/\u2019/g, "'");
  if (/\boption\s*[abc]\b/.test(t) || t.split(/\s+/).length > 40) return null;

  const lines = [...t.matchAll(/\blines?\s*#?\s*(\d{1,5})(?:\s*(?:,|&|and|or)\s*(?:line\s*)?(\d{1,5}))*/g)].flatMap(
    (match) => (match[0].match(/\d+/g) ?? []).map(Number),
  );
  const findingIds = (t.match(/\bf-\d{1,4}\b/g) ?? []).map((id) => id.toUpperCase());
  if (lines.length > 0 || findingIds.length > 0) return { lines, findingIds };

  return /\b(?:why|explain|details?|tell me more|what's wrong|what is wrong|what happens|how bad|what does (?:this|that|it) mean)\b/.test(t)
    ? { lines, findingIds }
    : null;
}

/** LockSmith's own notes on a ticket repeat the SQL. Reading them back would check everything twice. */
export function isLockSmithComment(text: string): boolean {
  return /^\s*LockSmith Option [A-C]:/.test(text);
}

/** True when a reply asks LockSmith to read the ticket again: "check again", "I changed the SQL", "is it safe now?" */
export function asksForAnotherCheck(input: string): boolean {
  const text = input.toLowerCase().replace(/[\u2018\u2019]/g, "'");
  return (
    /^\W*(?:again|retry|refresh|audit|check)\b/.test(text) ||
    /\bre-?(?:check|audit|run|scan|read|test|analy[sz]e|review|try)\b/.test(text) ||
    /\b(?:check|audit|scan|read|review|verify|analy[sz]e|run|look|test|try)\b.*\b(?:again|once more)\b/.test(text) ||
    /\b(?:check|audit|scan|review|verify|analy[sz]e)\b.*\b(?:ticket|work item|issue|migration|sql|script|schema|blast radius|it|this|now)\b/.test(text) ||
    /\b(?:updated|changed|edited|fixed|replaced|corrected)\b.*\b(?:sql|ticket|migration|script|description|attachment|file|it|this)\b/.test(text) ||
    /\b(?:safe|ok|okay|better|good|fixed)\s+now\b/.test(text)
  );
}
