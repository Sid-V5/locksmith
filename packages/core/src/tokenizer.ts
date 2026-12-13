import type { Token } from './types.js';

export interface RawStatementSpan {
  index: number;
  rawSql: string;
  lineStart: number;
  lineEnd: number;
  tokens: Token[];
}

const IDENT_START = /[A-Za-z_]/;
const IDENT_CONT = /[A-Za-z0-9_$]/;
const DIGIT = /[0-9]/;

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
 * Tokenizes PostgreSQL SQL into top-level semicolon-delimited statements while
 * accurately handling nested block comments, line comments, single-quoted
 * strings, escape strings, double-quoted identifiers, and dollar-quoted blocks.
 */
export function tokenizeStatements(sql: string): RawStatementSpan[] {
  const statements: RawStatementSpan[] = [];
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
    if (
      ch === "'" ||
      ((ch === 'E' || ch === 'e') && sql[pos + 1] === "'")
    ) {
      const isEscape = ch === 'E' || ch === 'e';
      const start = pos;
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
          break;
        }
        advance();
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
          break;
        }
        unquoted += sql[pos];
        advance();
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

    // Two-character operators (::, ||, !=, <>, <=, >=, :=, =>)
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

  return statements;
}

export function normalizeIdentifier(name: string): string {
  return name.replace(/^"+|"+$/g, '').trim().toLowerCase();
}

export function readQualifiedName(
  tokens: Token[],
  startIndex: number,
): { name: string; schema?: string; fullName: string; nextIndex: number } | null {
  if (startIndex >= tokens.length) return null;
  const first = tokens[startIndex];
  if (first.type !== 'word' && first.type !== 'quoted_ident') return null;

  if (
    startIndex + 2 < tokens.length &&
    tokens[startIndex + 1].value === '.' &&
    (tokens[startIndex + 2].type === 'word' ||
      tokens[startIndex + 2].type === 'quoted_ident')
  ) {
    const schema = normalizeIdentifier(first.value);
    const name = normalizeIdentifier(tokens[startIndex + 2].value);
    return {
      schema,
      name,
      fullName: schema === 'public' ? name : `${schema}.${name}`,
      nextIndex: startIndex + 3,
    };
  }

  const name = normalizeIdentifier(first.value);
  return { name, fullName: name, nextIndex: startIndex + 1 };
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
 * Reconstructs readable SQL text from a slice of tokens.
 */
export function tokensToSql(tokens: Token[]): string {
  let out = '';
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    const val =
      tok.type === 'quoted_ident' ? `"${tok.value.replace(/"/g, '""')}"` : tok.value;

    const noSpaceBefore =
      tok.value === ',' ||
      tok.value === ')' ||
      tok.value === '.' ||
      tok.value === '::' ||
      tok.value === ';' ||
      (tok.value === '(' &&
        prev !== null &&
        (prev.type === 'word' || prev.type === 'quoted_ident') &&
        !['IN', 'USING', 'CHECK', 'VALUES', 'REFERENCES', 'ON', 'KEY', 'UNIQUE', 'AS'].includes(
          prev.upper,
        ));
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
