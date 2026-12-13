import type {
  CascadeEdge,
  CascadeGraph,
  CascadeNode,
  Finding,
  LockLevel,
  NodeTone,
  SchemaCatalog,
} from './types.js';

const LOCK_ORDER: Record<LockLevel, number> = {
  NONE: 0,
  'ACCESS SHARE': 1,
  'ROW SHARE': 2,
  'ROW EXCLUSIVE': 3,
  'SHARE UPDATE EXCLUSIVE': 4,
  SHARE: 5,
  'SHARE ROW EXCLUSIVE': 6,
  EXCLUSIVE: 7,
  'ACCESS EXCLUSIVE': 8,
};

function maxLock(a: LockLevel, b: LockLevel): LockLevel {
  return LOCK_ORDER[a] >= LOCK_ORDER[b] ? a : b;
}

function toneForLock(lock: LockLevel, isCascade = false): NodeTone {
  if (lock === 'ACCESS EXCLUSIVE' || lock === 'EXCLUSIVE') return 'crimson';
  if (lock === 'SHARE ROW EXCLUSIVE' || lock === 'SHARE' || isCascade) return 'amber';
  if (lock === 'SHARE UPDATE EXCLUSIVE') return 'blue';
  return 'green';
}

/**
 * Builds the Foreign-Key Lock Cascade Graph showing direct lock holders
 * (crimson/amber) and downstream/upstream tables stalled by FK lock queues
 * (amber), alongside the post-rewrite lock levels (green/blue) after
 * Expand-Contract synthesis.
 */
export function buildCascadeGraph(
  catalog: SchemaCatalog,
  findings: Finding[],
): CascadeGraph {
  const directLocks = new Map<string, { lock: LockLevel; findingIds: string[]; rewritable: boolean }>();

  const recordDirect = (table: string, lock: LockLevel, findingId: string, rewritable: boolean) => {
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

  // Collect all known tables from catalog + findings
  const allTables = new Set<string>(Object.keys(catalog.tables));
  for (const t of directLocks.keys()) allTables.add(t);
  for (const fk of catalog.foreignKeys) {
    allTables.add(fk.fromTable);
    allTables.add(fk.toTable);
  }

  // Build adjacency: locking parent blocks child FK checks/writes (parent -> child)
  // AND locking child with SHARE ROW EXCLUSIVE / ACCESS EXCLUSIVE impacts parent on FK creation.
  const incomingChildren = new Map<string, { child: string; fkIdx: number }[]>();
  catalog.foreignKeys.forEach((fk, fkIdx) => {
    const list = incomingChildren.get(fk.toTable) ?? [];
    list.push({ child: fk.fromTable, fkIdx });
    incomingChildren.set(fk.toTable, list);
  });

  // BFS from directly locked tables (lock >= SHARE) across incoming FK children
  const cascaded = new Map<
    string,
    { hop: number; reason: string; viaTable: string; lock: LockLevel }
  >();
  const queue: { table: string; hop: number; rootLock: LockLevel }[] = [];

  for (const [table, info] of directLocks.entries()) {
    if (LOCK_ORDER[info.lock] >= LOCK_ORDER.SHARE) {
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
        const reason =
          nextHop === 1
            ? `FK ${fk.fromTable}.${fk.fromColumn} -> ${fk.toTable}.${fk.toColumn} queues writes and key-share checks while ${current.table} holds ${current.rootLock}.`
            : `Transitive lock queue (hop ${nextHop}) via ${current.table} from ${fk.fromColumn} -> ${fk.toTable}.${fk.toColumn}.`;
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
          LOCK_ORDER[directParent.lock] >= LOCK_ORDER.SHARE,
      ) ||
      Boolean(
        fk.source === 'migration' &&
          directChild &&
          LOCK_ORDER[directChild.lock] >= LOCK_ORDER['SHARE ROW EXCLUSIVE'],
      );

    let reason = `Foreign key ${fk.fromTable}.${fk.fromColumn} -> ${fk.toTable}.${fk.toColumn}`;
    if (cascadesLock && directParent) {
      reason = `${directParent.lock} on ${fk.toTable} blocks FK key-share validation on ${fk.fromTable}.${fk.fromColumn}`;
    } else if (cascadesLock && fk.source === 'migration') {
      reason = `Unvalidated ADD FOREIGN KEY locks both ${fk.fromTable} and ${fk.toTable}`;
    } else if (cascadesLock) {
      reason = `Transitive lock-queue amplification from ${fk.toTable} to ${fk.fromTable}`;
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

  const nodes: CascadeNode[] = Array.from(allTables)
    .sort()
    .map((table) => {
      const colCount = Object.keys(catalog.tables[table]?.columns ?? {}).length;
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

  // Sort nodes for deterministic display: DIRECT_LOCK (highest lock first), then FK_CASCADE by hop, then SAFE
  const roleOrder = { DIRECT_LOCK: 0, FK_CASCADE: 1, SAFE: 2 };
  nodes.sort((a, b) => {
    if (roleOrder[a.role] !== roleOrder[b.role]) return roleOrder[a.role] - roleOrder[b.role];
    if (a.role === 'DIRECT_LOCK' && LOCK_ORDER[a.beforeLock] !== LOCK_ORDER[b.beforeLock]) {
      return LOCK_ORDER[b.beforeLock] - LOCK_ORDER[a.beforeLock];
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
