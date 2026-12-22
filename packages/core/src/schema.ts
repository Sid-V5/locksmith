import {
  formatTokenIdent,
  normalizeIdentifier,
  readQualifiedName,
  splitTopLevelCommas,
  tokenizeStatements,
  tokensToSql,
} from './tokenizer.js';
import type { ForeignKeyDef, SchemaCatalog, TableSchema, Token } from './types.js';

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function ensureTable(
  catalog: SchemaCatalog,
  tableName: string,
  sqlName?: string,
): TableSchema {
  const key = normalizeIdentifier(tableName);
  if (!hasOwn(catalog.tables, key)) {
    catalog.tables[key] = {
      name: key,
      sqlName: sqlName || key,
      columns: Object.create(null) as Record<string, TableSchema['columns'][string]>,
      primaryKeyColumns: [],
      primaryKey: null,
      checkNotNullColumns: [],
      checkNotNullConstraints: [],
    };
  }
  return catalog.tables[key];
}

export function getTable(catalog: SchemaCatalog, tableName: string): TableSchema | undefined {
  const key = normalizeIdentifier(tableName);
  return hasOwn(catalog.tables, key) ? catalog.tables[key] : undefined;
}

export function getColumn(
  table: TableSchema | undefined,
  colName: string,
): TableSchema['columns'][string] | undefined {
  if (!table) return undefined;
  const key = normalizeIdentifier(colName);
  return hasOwn(table.columns, key) ? table.columns[key] : undefined;
}

export function addForeignKey(catalog: SchemaCatalog, fk: ForeignKeyDef): void {
  const exists = catalog.foreignKeys.some(
    (item) =>
      item.fromTable === fk.fromTable &&
      item.fromColumn === fk.fromColumn &&
      item.toTable === fk.toTable &&
      item.toColumn === fk.toColumn,
  );
  if (!exists) {
    catalog.foreignKeys.push(fk);
  }
}

const indexKey = (name: string): string => normalizeIdentifier(name).split('.').pop() ?? '';

/** Remembers which table a CREATE INDEX belongs to, so DROP INDEX can name the table it locks. */
export function recordIndex(catalog: SchemaCatalog, tokens: Token[]): void {
  const onIdx = tokens.findIndex((t) => t.upper === 'ON');
  let nameIdx = tokens[1]?.upper === 'UNIQUE' ? 3 : 2;
  if (tokens[nameIdx]?.upper === 'CONCURRENTLY') nameIdx++;
  if (tokens[nameIdx]?.upper === 'IF') nameIdx += 3;
  if (onIdx <= nameIdx) return;
  const index = readQualifiedName(tokens, nameIdx);
  const table = readQualifiedName(tokens, tokens[onIdx + 1]?.upper === 'ONLY' ? onIdx + 2 : onIdx + 1);
  if (!index || !table) return;
  const key = indexKey(index.name);
  const taken = hasOwn(catalog.indexTables, key) && catalog.indexTables[key] !== table.fullName;
  catalog.indexTables[key] = taken ? null : table.fullName;
}

export function findIndexTable(catalog: SchemaCatalog, indexName: string): string | null {
  const key = indexKey(indexName);
  return hasOwn(catalog.indexTables, key) ? catalog.indexTables[key] : null;
}

function findMatchingParen(tokens: Token[], openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    if (tokens[i].value === '(') depth++;
    else if (tokens[i].value === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

export function extractCheckNotNullColumn(checkTokens: Token[]): string | null {
  let inner = checkTokens;
  while (
    inner.length >= 2 &&
    inner[0].value === '(' &&
    findMatchingParen(inner, 0) === inner.length - 1
  ) {
    inner = inner.slice(1, -1);
  }
  if (
    inner.length === 4 &&
    (inner[0].type === 'word' || inner[0].type === 'quoted_ident') &&
    inner[1].upper === 'IS' &&
    inner[2].upper === 'NOT' &&
    inner[3].upper === 'NULL'
  ) {
    return normalizeIdentifier(inner[0].value);
  }
  return null;
}

function registerCheckNotNull(
  table: TableSchema,
  constraintName: string,
  col: string,
  validated: boolean,
): void {
  const existing = table.checkNotNullConstraints.find(
    (c) => c.constraintName === constraintName && c.columnName === col,
  );
  if (existing) {
    existing.validated = existing.validated || validated;
  } else {
    table.checkNotNullConstraints.push({
      constraintName,
      columnName: col,
      validated,
    });
  }
  if (validated && !table.checkNotNullColumns.includes(col)) {
    table.checkNotNullColumns.push(col);
  }
}

export function markCheckConstraintValidated(table: TableSchema, constraintName: string): void {
  const norm = normalizeIdentifier(constraintName);
  for (const c of table.checkNotNullConstraints) {
    if (c.constraintName === norm) {
      c.validated = true;
      if (!table.checkNotNullColumns.includes(c.columnName)) {
        table.checkNotNullColumns.push(c.columnName);
      }
    }
  }
}

export function dropCheckConstraintFromTable(table: TableSchema, constraintName: string): void {
  const norm = normalizeIdentifier(constraintName);
  table.checkNotNullConstraints = table.checkNotNullConstraints.filter(
    (c) => c.constraintName !== norm,
  );
  table.checkNotNullColumns = Array.from(
    new Set(table.checkNotNullConstraints.filter((c) => c.validated).map((c) => c.columnName)),
  );
}

function parseCreateTable(
  tokens: Token[],
  catalog: SchemaCatalog,
  source: 'schema' | 'migration',
): void {
  let idx = 2;
  if (
    tokens[1]?.upper === 'TEMP' ||
    tokens[1]?.upper === 'TEMPORARY' ||
    tokens[1]?.upper === 'UNLOGGED'
  ) {
    idx = 3;
  }
  if (
    tokens[idx]?.upper === 'IF' &&
    tokens[idx + 1]?.upper === 'NOT' &&
    tokens[idx + 2]?.upper === 'EXISTS'
  ) {
    idx += 3;
  }
  const tableRef = readQualifiedName(tokens, idx);
  if (!tableRef) return;

  const table = ensureTable(catalog, tableRef.fullName, tableRef.sqlName);
  const openIdx = tokens.findIndex((t, i) => i >= tableRef.nextIndex && t.value === '(');
  if (openIdx === -1) return;
  const closeIdx = findMatchingParen(tokens, openIdx);
  const afterBody = tokens.slice(closeIdx + 1);
  if (afterBody.some((t, i) => t.upper === 'PARTITION' && afterBody[i + 1]?.upper === 'BY')) {
    table.isPartitioned = true;
  }
  const bodyTokens = tokens.slice(openIdx + 1, closeIdx);
  const items = splitTopLevelCommas(bodyTokens);

  for (const item of items) {
    if (item.length === 0) continue;
    let cursor = 0;
    let constraintName = '';

    if (item[cursor]?.upper === 'CONSTRAINT' && item[cursor + 1]) {
      constraintName = normalizeIdentifier(item[cursor + 1].value);
      cursor += 2;
    }

    const head = item[cursor]?.upper;
    // Table-level PRIMARY KEY (col1, col2, ...)
    if (head === 'PRIMARY' && item[cursor + 1]?.upper === 'KEY') {
      const pkOpen = item.findIndex((t, i) => i > cursor && t.value === '(');
      if (pkOpen !== -1) {
        const pkClose = findMatchingParen(item, pkOpen);
        const pkCols = splitTopLevelCommas(item.slice(pkOpen + 1, pkClose))
          .map((part) => (part[0] ? normalizeIdentifier(part[0].value) : ''))
          .filter(Boolean);
        table.primaryKeyColumns = pkCols;
        table.primaryKey = pkCols.length === 1 ? pkCols[0] : null;
        for (const pkCol of pkCols) {
          const existingCol = getColumn(table, pkCol);
          if (existingCol) {
            existingCol.isPrimaryKey = true;
            existingCol.nullable = false;
          }
        }
      }
      continue;
    }

    // Table-level FOREIGN KEY (col, ...) REFERENCES target(col, ...)
    if (head === 'FOREIGN' && item[cursor + 1]?.upper === 'KEY') {
      const fkOpen = item.findIndex((t, i) => i > cursor && t.value === '(');
      const fkClose = fkOpen !== -1 ? findMatchingParen(item, fkOpen) : -1;
      const fromCol =
        fkOpen !== -1 && item[fkOpen + 1]
          ? normalizeIdentifier(item[fkOpen + 1].value)
          : '';
      const refIdx = item.findIndex((t, i) => i > fkClose && t.upper === 'REFERENCES');
      if (fromCol && refIdx !== -1) {
        const targetRef = readQualifiedName(item, refIdx + 1);
        if (targetRef) {
          ensureTable(catalog, targetRef.fullName, targetRef.sqlName);
          let toCol = 'id';
          if (item[targetRef.nextIndex]?.value === '(' && item[targetRef.nextIndex + 1]) {
            toCol = normalizeIdentifier(item[targetRef.nextIndex + 1].value);
          }
          addForeignKey(catalog, {
            constraintName:
              constraintName || `fk_${table.name}_${fromCol}_${targetRef.fullName}`,
            fromTable: table.name,
            fromColumn: fromCol,
            toTable: targetRef.fullName,
            toColumn: toCol,
            source,
          });
        }
      }
      continue;
    }

    // Table-level CHECK (...)
    if (head === 'CHECK') {
      const chkOpen = item.findIndex((t, i) => i > cursor && t.value === '(');
      if (chkOpen !== -1) {
        const chkClose = findMatchingParen(item, chkOpen);
        const notNullCol = extractCheckNotNullColumn(item.slice(chkOpen, chkClose + 1));
        const hasNotValid = item.some(
          (t, i) => t.upper === 'NOT' && item[i + 1]?.upper === 'VALID',
        );
        if (notNullCol) {
          registerCheckNotNull(
            table,
            constraintName || `chk_${table.name}_${notNullCol}_not_null`,
            notNullCol,
            !hasNotValid,
          );
        }
      }
      continue;
    }

    if (head === 'UNIQUE' || head === 'EXCLUDE' || head === 'LIKE') {
      continue;
    }

    // Column definition: col_name data_type [constraints...]
    const colName = normalizeIdentifier(item[0].value);
    const colSqlName = formatTokenIdent(item[0]);
    const constraintKeywords = new Set([
      'NOT',
      'NULL',
      'DEFAULT',
      'PRIMARY',
      'UNIQUE',
      'CHECK',
      'REFERENCES',
      'CONSTRAINT',
      'GENERATED',
      'COLLATE',
    ]);
    const typeTokens: Token[] = [];
    let i = 1;
    let depth = 0;
    while (i < item.length) {
      if (item[i].value === '(') depth++;
      else if (item[i].value === ')') depth = Math.max(0, depth - 1);
      if (depth === 0 && constraintKeywords.has(item[i].upper)) {
        break;
      }
      typeTokens.push(item[i]);
      i++;
    }

    const dataType = tokensToSql(typeTokens).toLowerCase() || 'unknown';
    const rest = item.slice(i);
    const isNotNull = rest.some(
      (t, idx2) => t.upper === 'NOT' && rest[idx2 + 1]?.upper === 'NULL',
    );
    const isPrimaryKey = rest.some(
      (t, idx2) => t.upper === 'PRIMARY' && rest[idx2 + 1]?.upper === 'KEY',
    );
    const defaultIdx = rest.findIndex((t) => t.upper === 'DEFAULT');
    const hasDefault = defaultIdx !== -1;

    let defaultSql: string | undefined;
    if (defaultIdx !== -1) {
      const exprTokens: Token[] = [];
      let d = 0;
      for (let j = defaultIdx + 1; j < rest.length; j++) {
        if (rest[j].value === '(') d++;
        else if (rest[j].value === ')') d = Math.max(0, d - 1);
        if (d === 0 && constraintKeywords.has(rest[j].upper)) break;
        exprTokens.push(rest[j]);
      }
      defaultSql = tokensToSql(exprTokens) || undefined;
    }

    if (isPrimaryKey) {
      table.primaryKeyColumns = [colName];
      table.primaryKey = colName;
    }

    table.columns[colName] = {
      name: colName,
      sqlName: colSqlName,
      dataType,
      nullable: !(isNotNull || isPrimaryKey),
      hasDefault,
      defaultSql,
      isPrimaryKey,
    };

    // Inline CHECK (...) on column
    const inlineChkIdx = rest.findIndex((t) => t.upper === 'CHECK');
    if (inlineChkIdx !== -1) {
      const chkOpen = rest.findIndex((t, idx2) => idx2 > inlineChkIdx && t.value === '(');
      if (chkOpen !== -1) {
        const chkClose = findMatchingParen(rest, chkOpen);
        const nnCol = extractCheckNotNullColumn(rest.slice(chkOpen, chkClose + 1));
        if (nnCol) {
          registerCheckNotNull(table, `chk_${table.name}_${nnCol}_inline`, nnCol, true);
        }
      }
    }

    // Inline REFERENCES target(col)
    const refIdx = rest.findIndex((t) => t.upper === 'REFERENCES');
    if (refIdx !== -1) {
      const targetRef = readQualifiedName(rest, refIdx + 1);
      if (targetRef) {
        ensureTable(catalog, targetRef.fullName, targetRef.sqlName);
        let toCol = 'id';
        if (rest[targetRef.nextIndex]?.value === '(' && rest[targetRef.nextIndex + 1]) {
          toCol = normalizeIdentifier(rest[targetRef.nextIndex + 1].value);
        }
        addForeignKey(catalog, {
          constraintName: `fk_${table.name}_${colName}_${targetRef.fullName}`,
          fromTable: table.name,
          fromColumn: colName,
          toTable: targetRef.fullName,
          toColumn: toCol,
          source,
        });
      }
    }
  }
}

function parseAlterTableSchemaHints(
  tokens: Token[],
  catalog: SchemaCatalog,
  source: 'schema' | 'migration',
): void {
  let idx = 2;
  if (tokens[idx]?.upper === 'IF' && tokens[idx + 1]?.upper === 'EXISTS') {
    idx += 2;
  }
  if (tokens[idx]?.upper === 'ONLY') {
    idx += 1;
  }
  const tableRef = readQualifiedName(tokens, idx);
  if (!tableRef) return;
  const table = ensureTable(catalog, tableRef.fullName, tableRef.sqlName);

  const actions = splitTopLevelCommas(tokens.slice(tableRef.nextIndex));
  for (const action of actions) {
    const a0 = action[0]?.upper;
    const a1 = action[1]?.upper;

    if (a0 === 'VALIDATE' && a1 === 'CONSTRAINT' && action[2]) {
      markCheckConstraintValidated(table, action[2].value);
      continue;
    }
    if (a0 === 'DROP' && a1 === 'CONSTRAINT') {
      let cIdx = 2;
      if (action[cIdx]?.upper === 'IF' && action[cIdx + 1]?.upper === 'EXISTS') cIdx += 2;
      if (action[cIdx]) dropCheckConstraintFromTable(table, action[cIdx].value);
      continue;
    }

    if (a0 !== 'ADD') continue;
    let cursor = 1;
    let constraintName = '';
    if (action[cursor]?.upper === 'CONSTRAINT' && action[cursor + 1]) {
      constraintName = normalizeIdentifier(action[cursor + 1].value);
      cursor += 2;
    }
    if (action[cursor]?.upper === 'FOREIGN' && action[cursor + 1]?.upper === 'KEY') {
      const fkOpen = action.findIndex((t, i) => i > cursor && t.value === '(');
      const fkClose = fkOpen !== -1 ? findMatchingParen(action, fkOpen) : -1;
      const fromCol =
        fkOpen !== -1 && action[fkOpen + 1]
          ? normalizeIdentifier(action[fkOpen + 1].value)
          : '';
      const refIdx = action.findIndex((t, i) => i > fkClose && t.upper === 'REFERENCES');
      if (fromCol && refIdx !== -1) {
        const targetRef = readQualifiedName(action, refIdx + 1);
        if (targetRef) {
          ensureTable(catalog, targetRef.fullName, targetRef.sqlName);
          let toCol = 'id';
          if (action[targetRef.nextIndex]?.value === '(' && action[targetRef.nextIndex + 1]) {
            toCol = normalizeIdentifier(action[targetRef.nextIndex + 1].value);
          }
          addForeignKey(catalog, {
            constraintName:
              constraintName || `fk_${table.name}_${fromCol}_${targetRef.fullName}`,
            fromTable: table.name,
            fromColumn: fromCol,
            toTable: targetRef.fullName,
            toColumn: toCol,
            source,
          });
        }
      }
    } else if (action[cursor]?.upper === 'CHECK') {
      const chkOpen = action.findIndex((t, i) => i > cursor && t.value === '(');
      if (chkOpen !== -1) {
        const chkClose = findMatchingParen(action, chkOpen);
        const col = extractCheckNotNullColumn(action.slice(chkOpen, chkClose + 1));
        const hasNotValid = action.some(
          (t, i) => t.upper === 'NOT' && action[i + 1]?.upper === 'VALID',
        );
        if (col) {
          registerCheckNotNull(
            table,
            constraintName || `chk_${table.name}_${col}_not_null`,
            col,
            !hasNotValid,
          );
        }
      }
    } else {
      const refIdx = action.findIndex((t) => t.upper === 'REFERENCES');
      if (refIdx !== -1) {
        let colIdx = 1;
        if (action[colIdx]?.upper === 'COLUMN') colIdx++;
        if (
          action[colIdx]?.upper === 'IF' &&
          action[colIdx + 1]?.upper === 'NOT' &&
          action[colIdx + 2]?.upper === 'EXISTS'
        ) {
          colIdx += 3;
        }
        const fromCol = action[colIdx] ? normalizeIdentifier(action[colIdx].value) : '';
        const targetRef = readQualifiedName(action, refIdx + 1);
        if (fromCol && targetRef) {
          ensureTable(catalog, targetRef.fullName, targetRef.sqlName);
          let toCol = 'id';
          if (action[targetRef.nextIndex]?.value === '(' && action[targetRef.nextIndex + 1]) {
            toCol = normalizeIdentifier(action[targetRef.nextIndex + 1].value);
          }
          addForeignKey(catalog, {
            constraintName: `fk_${table.name}_${fromCol}_${targetRef.fullName}`,
            fromTable: table.name,
            fromColumn: fromCol,
            toTable: targetRef.fullName,
            toColumn: toCol,
            source,
          });
        }
      }
    }
  }
}

/**
 * Builds the initial schema catalog strictly from schemaSql (or optionally
 * includes migrationSql when called directly by schema-only utilities).
 * During migration analysis, migration statements update the catalog chronologically
 * so future statements never leak backward to earlier checks.
 */
export function buildSchemaCatalog(
  schemaSql: string | undefined,
  migrationSql = '',
): SchemaCatalog {
  const catalog: SchemaCatalog = {
    tables: Object.create(null) as Record<string, TableSchema>,
    foreignKeys: [],
    indexTables: Object.create(null) as Record<string, string | null>,
  };

  const ingest = (sql: string, source: 'schema' | 'migration') => {
    const statements = tokenizeStatements(sql);
    for (const stmt of statements) {
      const t0 = stmt.tokens[0]?.upper;
      const t1 = stmt.tokens[1]?.upper;
      const t2 = stmt.tokens[2]?.upper;
      if (
        t0 === 'CREATE' &&
        (t1 === 'TABLE' ||
          ((t1 === 'TEMP' || t1 === 'TEMPORARY' || t1 === 'UNLOGGED') && t2 === 'TABLE'))
      ) {
        parseCreateTable(stmt.tokens, catalog, source);
      } else if (t0 === 'ALTER' && t1 === 'TABLE') {
        parseAlterTableSchemaHints(stmt.tokens, catalog, source);
      } else if (t0 === 'CREATE' && (t1 === 'INDEX' || (t1 === 'UNIQUE' && t2 === 'INDEX'))) {
        recordIndex(catalog, stmt.tokens);
      }
    }
  };

  if (schemaSql && schemaSql.trim().length > 0) {
    ingest(schemaSql, 'schema');
  }
  if (migrationSql && migrationSql.trim().length > 0) {
    ingest(migrationSql, 'migration');
  }

  return catalog;
}
