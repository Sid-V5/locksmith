import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SAMPLE_DYNAMIC_DDL, SAMPLE_PRODUCTION_OUTAGE, SAMPLE_SAFE_MIGRATION } from '@locksmith/core';

vi.mock('@forge/api', () => ({
  default: {
    asUser: () => ({
      requestJira: vi.fn(),
    }),
  },
  route: (strings: TemplateStringsArray, ...values: unknown[]) =>
    strings.reduce((acc, str, idx) => acc + str + (values[idx] ?? ''), ''),
}));

vi.mock('@forge/resolver', () => {
  return {
    default: class MockResolver {
      private defs: Record<string, unknown> = {};
      define(key: string, fn: unknown) {
        this.defs[key] = fn;
      }
      getDefinitions() {
        return this.defs;
      }
    },
  };
});

import { auditMigrationAction } from '../src/index.js';

describe('Forge Rovo Action (audit-migration-sql) & Manifest Compliance', () => {
  it('audits production outage SQL deterministically via auditMigrationAction', async () => {
    const res = await auditMigrationAction({
      migrationSql: SAMPLE_PRODUCTION_OUTAGE.migrationSql,
      schemaSql: SAMPLE_PRODUCTION_OUTAGE.schemaSql,
      pgVersion: 16,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.verdict).toBe('BLOCK');
    expect(res.highestLock).toBe('ACCESS EXCLUSIVE');
    expect(res.directlyLockedTables).toEqual(expect.arrayContaining(['orders', 'invoices']));
    expect(res.cascadedTables).toEqual(expect.arrayContaining(['payments', 'shipments']));
    expect(res.expandContractPhases).toHaveLength(3);
    expect(res.markdownSummary).not.toMatch(/<details\s+open/i);
  });

  it('returns SAFE 100/100 via auditMigrationAction on safe Expand-Contract SQL', async () => {
    const res = await auditMigrationAction({
      migrationSql: SAMPLE_SAFE_MIGRATION.migrationSql,
      schemaSql: SAMPLE_SAFE_MIGRATION.schemaSql,
      pgVersion: 17,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.verdict).toBe('SAFE');
    expect(res.safetyScore).toBe(100);
    expect(res.pgVersion).toBe(17);
  });

  it('fails closed on procedural DO $$ block via auditMigrationAction', async () => {
    const res = await auditMigrationAction({
      migrationSql: SAMPLE_DYNAMIC_DDL.migrationSql,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.verdict).toBe('BLOCK');
    expect(res.failClosed).toBe(true);
  });

  it('rejects empty migrationSql cleanly', async () => {
    const res = await auditMigrationAction({ migrationSql: '   ' });
    expect(res.ok).toBe(false);
  });

  it('enforces Jan 5 2027 app.rovo and rovo:skill compliance in manifest.yml and SKILL.md', () => {
    const root = resolve(process.cwd());
    const manifest = readFileSync(resolve(root, 'manifest.yml'), 'utf8');
    const skillDir = resolve(root, 'skills/pg-lock-audit');
    const skillFiles = readdirSync(skillDir);

    // Zero executable scripts in rovo:skill directory
    expect(skillFiles).toEqual(['SKILL.md']);

    const skillMd = readFileSync(resolve(skillDir, 'SKILL.md'), 'utf8');
    const nameMatch = /^name:\s*(.+)$/m.exec(skillMd);
    expect(nameMatch?.[1]?.trim()).toBe('pg-lock-audit');
    expect((nameMatch?.[1]?.trim().length ?? 99)).toBeLessThanOrEqual(55);
    expect(skillMd).toContain('allowed-tools: audit-migration-sql');

    // app.rovo metadata constraints (tag <= 8, description <= 100, keywords combined <= 50)
    const tagMatch = /^\s+tag:\s*(.+)$/m.exec(manifest);
    const descMatch = /^\s+rovo:\r?\n\s+tag:.*\r?\n\s+description:\s*([\s\S]*?)\r?\n\s+keywords:/m.exec(manifest);
    const normalizedDesc = (descMatch?.[1] ?? '').replace(/\r?\n\s+/g, ' ').trim();
    expect((tagMatch?.[1]?.trim().length ?? 99)).toBeLessThanOrEqual(8);
    expect(normalizedDesc.length).toBeGreaterThan(10);
    expect(normalizedDesc.length).toBeLessThanOrEqual(100);

    const keywordsBlock = /keywords:\r?\n((?:\s+-\s+.+\r?\n?)+)/m.exec(manifest)?.[1] ?? '';
    const keywords = keywordsBlock
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*-\s*/, '').trim())
      .filter(Boolean);
    expect(keywords.length).toBeGreaterThan(0);
    expect(keywords.join('').length).toBeLessThanOrEqual(50);
  });
});
