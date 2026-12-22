import type { Token } from './types.js';

export interface RawStatementSpan {
  index: number;
  rawSql: string;
  lineStart: number;
  lineEnd: number;
  tokens: Token[];
}

export interface LexicalIssue {
  kind: 'unterminated_block_comment' | 'unterminated_string' | 'unterminated_dollar_quote' | 'unterminated_identifier';
  line: number;
  message: string;
}

export interface TokenizeResult {
  statements: RawStatementSpan[];
  lexicalIssues: LexicalIssue[];
}

const IDENT_START = /[A-Za-z_]/;
const IDENT_CONT = /[A-Za-z0-9_$]/;
const DIGIT = /[0-9]/;
const SIMPLE_IDENT = /^[a-z_][a-z0-9_$]*$/;

function matchDollarTag(sql: string, pos: number): string | null {
  if (sql[pos] !== '$') return null;
  let end = pos + 1;
  if (sql[end] === '$') {
    return '$$';
  }
  if (end < sql.length && IDENT_START.test(sql[end])) {
    end++;
    while (end < sql.length && /[A-Za-z0-9_]/.test(sql[end])) {
      end++;
    }
    if (sql[end] === '$') {
      return sql.slice(pos, end + 1);
    }
  }
  return null;
}

/**
 * Formats an identifier safely for PostgreSQL SQL emission: preserves quoting
 * whenever an identifier was quoted with mixed case, spaces, or special chars.
 */
export function formatTokenIdent(tok: Token): string {
  if (tok.type === 'quoted_ident') {
    return `"${tok.value.replace(/"/g, '""')}"`;
  }
  return tok.value;
}

export function quoteSqlIdent(name: string): string {
  if (SIMPLE_IDENT.test(name)) return name;
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * Sanitizes a generated local constraint/index/sequence name (no dots, bounded <= 63 bytes).
 */
export function sanitizeLocalIdent(raw: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  const base = cleaned || 'obj';
  const prefixed = /^[0-9]/.test(base) ? `ls_${base}` : base;
  return prefixed.slice(0, 63);
}

/** The rows that follow COPY ... FROM stdin are data, not SQL. They end at a line with \. */
function endOfCopyRows(sql: string, tokens: Token[], pos: number): number {
  const readsStdin =
    tokens[0]?.upper === 'COPY' &&
    tokens.some((t, i) => t.upper === 'FROM' && tokens[i + 1]?.upper === 'STDIN');
  const end = readsStdin ? sql.indexOf('\n\\.', pos) : -1;
  return end === -1 ? -1 : end + 3;
}

/**
 * Tokenizes PostgreSQL SQL into top-level semicolon-delimited statements while
 * detecting unterminated block comments, strings, dollar quotes, and identifiers.
 */
export function tokenizeSqlWithDiagnostics(sql: string): TokenizeResult {
  const statements: RawStatementSpan[] = [];
  const lexicalIssues: LexicalIssue[] = [];
  const len = sql.length;

  let pos = 0;
  let line = 1;
  let col = 1;

  let stmtStartOffset = 0;
  let stmtTokens: Token[] = [];
  let stmtLineStart = 1;
  let stmtIndex = 0;

  const advance = (count = 1): void => {
    for (let i = 0; i < count && pos < len; i++) {
      if (sql[pos] === '\n') {
        line++;
        col = 1;
      } else {
        col++;
      }
      pos++;
    }
  };

  const flushStatement = (endOffset: number, endLine: number): void => {
    const rawSql = sql.slice(stmtStartOffset, endOffset).trim();
    if (stmtTokens.length > 0 && rawSql.length > 0) {
      statements.push({
        index: stmtIndex++,
        rawSql,
        lineStart: stmtLineStart,
        lineEnd: endLine,
        tokens: stmtTokens,
      });
    }
    stmtTokens = [];
    stmtStartOffset = endOffset + 1;
  };

  while (pos < len) {
    const ch = sql[pos];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      advance();
      continue;
    }

    // Line comment --
    if (ch === '-' && sql[pos + 1] === '-') {
      advance(2);
      while (pos < len && sql[pos] !== '\n') {
        advance();
      }
      continue;
    }

    // Nested block comment /* ... */
    if (ch === '/' && sql[pos + 1] === '*') {
      const startLine = line;
      let depth = 1;
      advance(2);
      while (pos < len && depth > 0) {
        if (sql[pos] === '/' && sql[pos + 1] === '*') {
          depth++;
          advance(2);
        } else if (sql[pos] === '*' && sql[pos + 1] === '/') {
          depth--;
          advance(2);
        } else {
          advance();
        }
      }
      if (depth > 0) {
        lexicalIssues.push({
          kind: 'unterminated_block_comment',
          line: startLine,
          message: `Unterminated /* block comment starting at line ${startLine}.`,
        });
      }
      continue;
    }

    // psql commands such as \set or \i end at the line break, not at a semicolon
    if (ch === '\\') {
      flushStatement(pos, line);
      const start = pos;
      const token = { type: 'symbol' as const, line, column: col };
      while (pos < len && sql[pos] !== '\n') {
        advance();
      }
      const rawSql = sql.slice(start, pos).trim();
      const value = rawSql.split(/\s/)[0];
      statements.push({
        index: stmtIndex++,
        rawSql,
        lineStart: token.line,
        lineEnd: token.line,
        tokens: [{ ...token, value, upper: value.toUpperCase() }],
      });
      continue;
    }

    if (stmtTokens.length === 0) {
      stmtLineStart = line;
      stmtStartOffset = pos;
    }

    const tokenLine = line;
    const tokenCol = col;

    // Statement terminator
    if (ch === ';') {
      const endOffset = pos;
      const endLine = line;
      const rowsEnd = endOfCopyRows(sql, stmtTokens, pos);
      if (rowsEnd !== -1) {
        advance(rowsEnd - pos);
        flushStatement(pos, line);
        continue;
      }
      advance();
      flushStatement(endOffset, endLine);
      continue;
    }

    // Dollar-quoted string ($tag$...$tag$ or $$...$$)
    if (ch === '$') {
      const tag = matchDollarTag(sql, pos);
      if (tag) {
        const start = pos;
        advance(tag.length);
        const closeIdx = sql.indexOf(tag, pos);
        if (closeIdx === -1) {
          lexicalIssues.push({
            kind: 'unterminated_dollar_quote',
            line: tokenLine,
            message: `Unterminated dollar-quoted string ${tag} starting at line ${tokenLine}.`,
          });
          advance(len - pos);
        } else {
          advance(closeIdx - pos + tag.length);
        }
        const value = sql.slice(start, pos);
        stmtTokens.push({
          type: 'dollar_string',
          value,
          upper: value.toUpperCase(),
          line: tokenLine,
          column: tokenCol,
        });
        continue;
      }
    }

    // Escape string E'...' or standard single-quoted string '...'
    if (ch === "'" || ((ch === 'E' || ch === 'e') && sql[pos + 1] === "'")) {
      const isEscape = ch === 'E' || ch === 'e';
      const start = pos;
      let closed = false;
      if (isEscape) advance();
      advance(); // opening quote
      while (pos < len) {
        if (isEscape && sql[pos] === '\\' && pos + 1 < len) {
          advance(2);
          continue;
        }
        if (sql[pos] === "'") {
          if (sql[pos + 1] === "'") {
            advance(2);
            continue;
          }
          advance();
          closed = true;
          break;
        }
        advance();
      }
      if (!closed) {
        lexicalIssues.push({
          kind: 'unterminated_string',
          line: tokenLine,
          message: `Unterminated string literal starting at line ${tokenLine}.`,
        });
      }
      const value = sql.slice(start, pos);
      stmtTokens.push({
        type: 'string',
        value,
        upper: value.toUpperCase(),
        line: tokenLine,
        column: tokenCol,
      });
      continue;
    }

    // Double-quoted identifier "..."
    if (ch === '"') {
      const start = pos;
      let closed = false;
      advance();
      let unquoted = '';
      while (pos < len) {
        if (sql[pos] === '"') {
          if (sql[pos + 1] === '"') {
            unquoted += '"';
            advance(2);
            continue;
          }
          advance();
          closed = true;
          break;
        }
        unquoted += sql[pos];
        advance();
      }
      if (!closed) {
        lexicalIssues.push({
          kind: 'unterminated_identifier',
          line: tokenLine,
          message: `Unterminated quoted identifier starting at line ${tokenLine}.`,
        });
      }
      stmtTokens.push({
        type: 'quoted_ident',
        value: unquoted || sql.slice(start, pos),
        upper: (unquoted || sql.slice(start, pos)).toUpperCase(),
        line: tokenLine,
        column: tokenCol,
      });
      continue;
    }

    // Number literal
    if (DIGIT.test(ch)) {
      const start = pos;
      while (pos < len && (DIGIT.test(sql[pos]) || sql[pos] === '.')) {
        advance();
      }
      const value = sql.slice(start, pos);
      stmtTokens.push({
        type: 'number',
        value,
        upper: value,
        line: tokenLine,
        column: tokenCol,
      });
      continue;
    }

    // Identifier or keyword
    if (IDENT_START.test(ch)) {
      const start = pos;
      while (pos < len && IDENT_CONT.test(sql[pos])) {
        advance();
      }
      const value = sql.slice(start, pos);
      stmtTokens.push({
        type: 'word',
        value,
        upper: value.toUpperCase(),
        line: tokenLine,
        column: tokenCol,
      });
      continue;
    }

    // Two-character operators
    const two = sql.slice(pos, pos + 2);
    if (
      two === '::' ||
      two === '||' ||
      two === '!=' ||
      two === '<>' ||
      two === '<=' ||
      two === '>=' ||
      two === ':=' ||
      two === '=>'
    ) {
      advance(2);
      stmtTokens.push({
        type: 'symbol',
        value: two,
        upper: two,
        line: tokenLine,
        column: tokenCol,
      });
      continue;
    }

    // Single-character symbol
    advance();
    stmtTokens.push({
      type: 'symbol',
      value: ch,
      upper: ch,
      line: tokenLine,
      column: tokenCol,
    });
  }

  if (stmtTokens.length > 0) {
    flushStatement(len, line);
  }

  return { statements, lexicalIssues };
}

export function tokenizeStatements(sql: string): RawStatementSpan[] {
  return tokenizeSqlWithDiagnostics(sql).statements;
}

export function normalizeIdentifier(name: string): string {
  return name.replace(/^"+|"+$/g, '').trim().toLowerCase();
}

export function readQualifiedName(
  tokens: Token[],
  startIndex: number,
): {
  name: string;
  schema?: string;
  fullName: string;
  sqlName: string;
  nextIndex: number;
} | null {
  if (startIndex >= tokens.length) return null;
  const first = tokens[startIndex];
  if (first.type !== 'word' && first.type !== 'quoted_ident') return null;

  if (
    startIndex + 2 < tokens.length &&
    tokens[startIndex + 1].value === '.' &&
    (tokens[startIndex + 2].type === 'word' ||
      tokens[startIndex + 2].type === 'quoted_ident')
  ) {
    const second = tokens[startIndex + 2];
    const schema = normalizeIdentifier(first.value);
    const name = normalizeIdentifier(second.value);
    const firstSql = formatTokenIdent(first);
    const secondSql = formatTokenIdent(second);
    return {
      schema,
      name,
      fullName: schema === 'public' ? name : `${schema}.${name}`,
      sqlName: schema === 'public' && first.type !== 'quoted_ident'
        ? secondSql
        : `${firstSql}.${secondSql}`,
      nextIndex: startIndex + 3,
    };
  }

  const name = normalizeIdentifier(first.value);
  return {
    name,
    fullName: name,
    sqlName: formatTokenIdent(first),
    nextIndex: startIndex + 1,
  };
}

/**
 * Splits a token slice on top-level commas (outside nested parentheses).
 */
export function splitTopLevelCommas(tokens: Token[]): Token[][] {
  const parts: Token[][] = [];
  let current: Token[] = [];
  let depth = 0;

  for (const tok of tokens) {
    if (tok.value === '(') {
      depth++;
      current.push(tok);
    } else if (tok.value === ')') {
      depth = Math.max(0, depth - 1);
      current.push(tok);
    } else if (tok.value === ',' && depth === 0) {
      if (current.length > 0) parts.push(current);
      current = [];
    } else {
      current.push(tok);
    }
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

/**
 * Reconstructs readable SQL text from a slice of tokens, preserving quoted identifiers.
 */
export function tokensToSql(tokens: Token[]): string {
  let out = '';
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    const val = formatTokenIdent(tok);

    const noSpaceBefore =
      tok.value === ',' ||
      tok.value === ')' ||
      tok.value === '.' ||
      tok.value === '::' ||
      tok.value === ';' ||
      (tok.value === '(' &&
        prev !== null &&
        (prev.type === 'word' || prev.type === 'quoted_ident') &&
        ![
          'IN',
          'USING',
          'CHECK',
          'VALUES',
          'REFERENCES',
          'ON',
          'KEY',
          'UNIQUE',
          'AS',
          'INCLUDE',
          'FROM',
          'TO',
        ].includes(prev.upper));
    const noSpaceAfterPrev =
      prev === null ||
      prev.value === '(' ||
      prev.value === '.' ||
      prev.value === '::';

    if (prev && !noSpaceBefore && !noSpaceAfterPrev) {
      out += ' ';
    }
    out += val;
  }
  return out.trim();
}
