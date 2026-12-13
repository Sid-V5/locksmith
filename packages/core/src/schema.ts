import {
  normalizeIdentifier,
  readQualifiedName,
  splitTopLevelCommas,
  tokenizeStatements,
  tokensToSql,
} from './tokenizer.js';
import type { ForeignKeyDef, SchemaCatalog, TableSchema, Token } from './types.js';

function ensureTable(catalog: SchemaCatalog, tableName: string): TableSchema {
  const key = normalizeIdentifier(tableName);
  if (!catalog.tables[key]) {
    catalog.tables[key] = {
      name: key,
      columns: {},
      primaryKey: 'id',
      checkNotNullColumns: [],
    };
  }
  return catalog.tables[key];
}

function addForeignKey(catalog: SchemaCatalog, fk: ForeignKeyDef): void {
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

function extractCheckNotNullColumn(checkTokens: Token[]): string | null {
  // Matches patterns like: (col IS NOT NULL) or ((col IS NOT NULL))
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

function parseCreateTable(
  tokens: Token[],
  catalog: SchemaCatalog,
  source: 'schema' | 'migration',
): void {
  let idx = 2; // after CREATE [TEMP|UNLOGGED] TABLE
  if (tokens[1]?.upper === 'TEMP' || tokens[1]?.upper === 'TEMPORARY' || tokens[1]?.upper === 'UNLOGGED') {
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

  const table = ensureTable(catalog, tableRef.fullName);
  const openIdx = tokens.findIndex((t, i) => i >= tableRef.nextIndex && t.value === '(');
  if (openIdx === -1) return;
  const closeIdx = findMatchingParen(tokens, openIdx);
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
    // Table-level PRIMARY KEY (col, ...)
    if (head === 'PRIMARY' && item[cursor + 1]?.upper === 'KEY') {
      const pkOpen = item.findIndex((t, i) => i > cursor && t.value === '(');
      if (pkOpen !== -1 && item[pkOpen + 1]) {
        table.primaryKey = normalizeIdentifier(item[pkOpen + 1].value);
      }
      continue;
    }

    // Table-level FOREIGN KEY (col) REFERENCES target(col)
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
          ensureTable(catalog, targetRef.fullName);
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
        if (notNullCol && !hasNotValid && !table.checkNotNullColumns.includes(notNullCol)) {
          table.checkNotNullColumns.push(notNullCol);
        }
      }
      continue;
    }

    if (head === 'UNIQUE' || head === 'EXCLUDE' || head === 'LIKE') {
      continue;
    }

    // Column definition: col_name data_type [constraints...]
    const colName = normalizeIdentifier(item[0].value);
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
    const isNotNull = rest.some((t, idx2) => t.upper === 'NOT' && rest[idx2 + 1]?.upper === 'NULL');
    const isPrimaryKey = rest.some(
      (t, idx2) => t.upper === 'PRIMARY' && rest[idx2 + 1]?.upper === 'KEY',
    );
    const hasDefault = rest.some((t) => t.upper === 'DEFAULT');

    if (isPrimaryKey) {
      table.primaryKey = colName;
    }

    table.columns[colName] = {
      name: colName,
      dataType,
      nullable: !(isNotNull || isPrimaryKey),
      hasDefault,
      isPrimaryKey,
    };

    // Inline REFERENCES target(col)
    const refIdx = rest.findIndex((t) => t.upper === 'REFERENCES');
    if (refIdx !== -1) {
      const targetRef = readQualifiedName(rest, refIdx + 1);
      if (targetRef) {
        ensureTable(catalog, targetRef.fullName);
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
  let idx = 2; // after ALTER TABLE
  if (tokens[idx]?.upper === 'IF' && tokens[idx + 1]?.upper === 'EXISTS') {
    idx += 2;
  }
  if (tokens[idx]?.upper === 'ONLY') {
    idx += 1;
  }
  const tableRef = readQualifiedName(tokens, idx);
  if (!tableRef) return;
  const table = ensureTable(catalog, tableRef.fullName);

  const actions = splitTopLevelCommas(tokens.slice(tableRef.nextIndex));
  for (const action of actions) {
    if (action[0]?.upper !== 'ADD') continue;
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
          ensureTable(catalog, targetRef.fullName);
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
        if (col && !hasNotValid && !table.checkNotNullColumns.includes(col)) {
          table.checkNotNullColumns.push(col);
        }
      }
    } else {
      // Inline REFERENCES in ADD [COLUMN] col type REFERENCES target(col)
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
          ensureTable(catalog, targetRef.fullName);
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

export function buildSchemaCatalog(
  schemaSql: string | undefined,
  migrationSql: string,
): SchemaCatalog {
  const catalog: SchemaCatalog = {
    tables: {},
    foreignKeys: [],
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
      }
    }
  };

  if (schemaSql && schemaSql.trim().length > 0) {
    ingest(schemaSql, 'schema');
  }
  if (migrationSql.trim().length > 0) {
    ingest(migrationSql, 'migration');
  }

  return catalog;
}
