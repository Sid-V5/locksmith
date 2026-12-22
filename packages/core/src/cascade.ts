import { getTable } from './schema.js';
import {
  LOCK_RANK,
  type CascadeEdge,
  type CascadeGraph,
  type CascadeNode,
  type Finding,
  type LockLevel,
  type NodeTone,
  type SchemaCatalog,
} from './types.js';

function maxLock(a: LockLevel, b: LockLevel): LockLevel {
  return LOCK_RANK[a] >= LOCK_RANK[b] ? a : b;
}

function toneForLock(lock: LockLevel, isCascade = false): NodeTone {
  if (lock === 'ACCESS EXCLUSIVE' || lock === 'EXCLUSIVE') return 'crimson';
  if (lock === 'SHARE ROW EXCLUSIVE' || lock === 'SHARE' || isCascade) return 'amber';
  if (lock === 'SHARE UPDATE EXCLUSIVE') return 'blue';
  return 'green';
}

/** True when part of the SQL can't be read, or decides what to run while it runs. */
export function hasUnreadableSql(findings: Finding[]): boolean {
  return findings.some(
    (f) => f.tableName === null && /^PG_(DYNAMIC_DDL|UNKNOWN_DDL|SYNTAX)_/.test(f.ruleCode),
  );
}

const locksUnnamedTable = (f: Finding): boolean =>
  f.tableName === null &&
  f.ruleCode !== 'PG_MISSING_LOCK_TIMEOUT' &&
  LOCK_RANK[f.lockLevel] >= LOCK_RANK.SHARE;

/** True when a table may get locked and LockSmith can't tell which one. */
export function hidesTables(findings: Finding[]): boolean {
  return hasUnreadableSql(findings) || findings.some(locksUnnamedTable);
}

/**
 * Builds the Foreign-Key Lock Cascade Graph showing direct lock holders
 * (crimson/amber) and downstream tables whose FK key-share validation (ROW SHARE)
 * is blocked by parent EXCLUSIVE / ACCESS EXCLUSIVE locks (per PG lock conflict matrix),
 * alongside post-rewrite lock levels after Expand-Contract synthesis.
 */
export function buildCascadeGraph(
  catalog: SchemaCatalog,
  findings: Finding[],
): CascadeGraph {
  const directLocks = new Map<
    string,
    { lock: LockLevel; findingIds: string[]; rewritable: boolean }
  >();

  const recordDirect = (
    table: string,
    lock: LockLevel,
    findingId: string,
    rewritable: boolean,
  ) => {
    const existing = directLocks.get(table);
    if (!existing) {
      directLocks.set(table, { lock, findingIds: [findingId], rewritable });
    } else {
      existing.lock = maxLock(existing.lock, lock);
      if (!existing.findingIds.includes(findingId)) {
        existing.findingIds.push(findingId);
      }
      existing.rewritable = existing.rewritable && rewritable;
    }
  };

  for (const f of findings) {
    if (f.tableName) {
      recordDirect(
        f.tableName,
        f.lockLevel,
        f.id,
        f.autoRewritable && !f.requiresManualDbaReview,
      );
    }
    for (const sec of f.secondaryTables) {
      recordDirect(
        sec,
        f.lockLevel,
        f.id,
        f.autoRewritable && !f.requiresManualDbaReview,
      );
    }
  }

  const allTables = new Set<string>(Object.keys(catalog.tables));
  for (const t of directLocks.keys()) allTables.add(t);
  for (const fk of catalog.foreignKeys) {
    allTables.add(fk.fromTable);
    allTables.add(fk.toTable);
  }

  const incomingChildren = new Map<string, { child: string; fkIdx: number }[]>();
  catalog.foreignKeys.forEach((fk, fkIdx) => {
    const list = incomingChildren.get(fk.toTable) ?? [];
    list.push({ child: fk.fromTable, fkIdx });
    incomingChildren.set(fk.toTable, list);
  });

  // In PostgreSQL, child INSERT/UPDATE takes ROW SHARE (FOR KEY SHARE) on parent.
  // ROW SHARE conflicts with EXCLUSIVE and ACCESS EXCLUSIVE on parent; SHARE ROW EXCLUSIVE
  // on parent blocks concurrent parent writes and queues behind active FK transactions.
  const cascaded = new Map<
    string,
    { hop: number; reason: string; viaTable: string; lock: LockLevel }
  >();
  const queue: { table: string; hop: number; rootLock: LockLevel }[] = [];

  for (const [table, info] of directLocks.entries()) {
    if (LOCK_RANK[info.lock] >= LOCK_RANK['SHARE ROW EXCLUSIVE']) {
      queue.push({ table, hop: 0, rootLock: info.lock });
    }
  }

  const cascadedEdgeIndexes = new Set<number>();

  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = incomingChildren.get(current.table) ?? [];
    for (const { child, fkIdx } of children) {
      const fk = catalog.foreignKeys[fkIdx];
      cascadedEdgeIndexes.add(fkIdx);

      if (directLocks.has(child)) {
        continue;
      }
      const nextHop = current.hop + 1;
      const prev = cascaded.get(child);
      if (!prev || nextHop < prev.hop) {
        const directConflict = LOCK_RANK[current.rootLock] >= LOCK_RANK.EXCLUSIVE;
        const reason =
          nextHop === 1
            ? directConflict
              ? `FK ${fk.fromTable}.${fk.fromColumn} -> ${fk.toTable}.${fk.toColumn} FOR KEY SHARE (ROW SHARE) directly conflicts with ${current.rootLock} on ${current.table}.`
              : `FK ${fk.fromTable}.${fk.fromColumn} -> ${fk.toTable}.${fk.toColumn} faces lock-queue contention while ${current.table} holds ${current.rootLock}.`
            : `Transitive lock-queue contention (hop ${nextHop}) via ${current.table} (${fk.fromColumn} -> ${fk.toTable}.${fk.toColumn}).`;
        cascaded.set(child, {
          hop: nextHop,
          reason,
          viaTable: current.table,
          lock: 'SHARE ROW EXCLUSIVE',
        });
        if (nextHop < 4) {
          queue.push({ table: child, hop: nextHop, rootLock: current.rootLock });
        }
      }
    }
  }

  const edges: CascadeEdge[] = catalog.foreignKeys.map((fk, idx) => {
    const directParent = directLocks.get(fk.toTable);
    const directChild = directLocks.get(fk.fromTable);
    const cascadesLock =
      cascadedEdgeIndexes.has(idx) ||
      Boolean(
        directParent &&
          LOCK_RANK[directParent.lock] >= LOCK_RANK['SHARE ROW EXCLUSIVE'],
      ) ||
      Boolean(
        fk.source === 'migration' &&
          directChild &&
          LOCK_RANK[directChild.lock] >= LOCK_RANK['SHARE ROW EXCLUSIVE'],
      );

    let reason = `Foreign key ${fk.fromTable}.${fk.fromColumn} -> ${fk.toTable}.${fk.toColumn}`;
    if (cascadesLock && directParent) {
      reason = `${directParent.lock} on ${fk.toTable} impacts FK validation/writes on ${fk.fromTable}.${fk.fromColumn}`;
    } else if (cascadesLock && fk.source === 'migration') {
      reason = `Unvalidated ADD FOREIGN KEY locks both ${fk.fromTable} and ${fk.toTable}`;
    } else if (cascadesLock) {
      reason = `Transitive lock-queue contention from ${fk.toTable} to ${fk.fromTable}`;
    }

    return {
      id: `edge-${idx + 1}-${fk.fromTable}-${fk.toTable}`,
      fromTable: fk.fromTable,
      fromColumn: fk.fromColumn,
      toTable: fk.toTable,
      toColumn: fk.toColumn,
      constraintName: fk.constraintName,
      cascadesLock,
      reason,
    };
  });

  const hidden = hidesTables(findings);
  const hiddenAfter =
    hasUnreadableSql(findings) || findings.some((f) => locksUnnamedTable(f) && !f.autoRewritable);
  const nodes: CascadeNode[] = Array.from(allTables)
    .sort()
    .map((table) => {
      const colCount = Object.keys(getTable(catalog, table)?.columns ?? {}).length;
      const direct = directLocks.get(table);
      if (direct) {
        const afterLock: LockLevel = direct.rewritable
          ? 'SHARE UPDATE EXCLUSIVE'
          : direct.lock;
        return {
          table,
          role: 'DIRECT_LOCK',
          beforeLock: direct.lock,
          afterLock,
          beforeTone: toneForLock(direct.lock, false),
          afterTone: direct.rewritable ? 'green' : toneForLock(afterLock, false),
          hopDistance: 0,
          cascadeReason: `Directly locked by migration (${direct.lock}) via ${direct.findingIds.join(', ')}.`,
          findingIds: direct.findingIds,
          columnCount: colCount,
        };
      }
      const cascade = cascaded.get(table);
      if (cascade) {
        const parentRewritable = Array.from(directLocks.values()).every((d) => d.rewritable);
        return {
          table,
          role: 'FK_CASCADE',
          beforeLock: cascade.lock,
          afterLock: parentRewritable ? 'NONE' : cascade.lock,
          beforeTone: 'amber',
          afterTone: parentRewritable ? 'green' : 'amber',
          hopDistance: cascade.hop,
          cascadeReason: cascade.reason,
          findingIds: [],
          columnCount: colCount,
        };
      }
      if (hidden) {
        return {
          table,
          role: 'UNKNOWN',
          beforeLock: 'NONE',
          afterLock: 'NONE',
          beforeTone: 'neutral',
          afterTone: hiddenAfter ? 'neutral' : 'green',
          hopDistance: -1,
          cascadeReason: "LockSmith can't tell if this SQL locks this table. A person has to check it.",
          findingIds: [],
          columnCount: colCount,
        };
      }
      return {
        table,
        role: 'SAFE',
        beforeLock: 'NONE',
        afterLock: 'NONE',
        beforeTone: 'green',
        afterTone: 'green',
        hopDistance: -1,
        cascadeReason: 'No blocking lock or FK cascade detected.',
        findingIds: [],
        columnCount: colCount,
      };
    });

  const roleOrder = { DIRECT_LOCK: 0, FK_CASCADE: 1, SAFE: 2, UNKNOWN: 2 };
  nodes.sort((a, b) => {
    if (roleOrder[a.role] !== roleOrder[b.role]) return roleOrder[a.role] - roleOrder[b.role];
    if (a.role === 'DIRECT_LOCK' && LOCK_RANK[a.beforeLock] !== LOCK_RANK[b.beforeLock]) {
      return LOCK_RANK[b.beforeLock] - LOCK_RANK[a.beforeLock];
    }
    if (a.hopDistance !== b.hopDistance) return a.hopDistance - b.hopDistance;
    return a.table.localeCompare(b.table);
  });

  return {
    nodes,
    edges,
    directlyLockedTables: nodes.filter((n) => n.role === 'DIRECT_LOCK').map((n) => n.table),
    cascadedTables: nodes.filter((n) => n.role === 'FK_CASCADE').map((n) => n.table),
  };
}
