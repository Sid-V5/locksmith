# LockSmith Operator Walkthrough

This guide walks through auditing a high-risk PostgreSQL migration in Jira using both the assignable `@LockSmith` agent and the LockSmith Issue Panel.

## Workflow 1: Assign a Migration Ticket to `@LockSmith` (Rovo / Jira Assignable Agent)

1. Open any Jira work item and attach a `.sql` migration file (and optional `schema.sql`), or paste fenced ````sql` DDL in the description.
2. Assign the work item to **LockSmith** in the Jira Assignee field (or `@LockSmith` in a comment).
3. Jira dispatches an A2A 1.0 `SendStreamingMessage` (`ISSUE_ASSIGNMENT`) request with a Forge Invocation Token (FIT) to the LockSmith A2A endpoint.
4. Watch LockSmith stream collapsed `<details>` analysis progress:
   - Reads attached `.sql` files and schema definitions.
   - Computes MVCC lock modes, full-table rewrites, FK lock cascades, and N-1 rolling-deploy breaks.
   - Publishes an audit report artifact and pauses in native A2A `TASK_STATE_INPUT_REQUIRED`.
5. Reply **A**, **B**, or **C**:
   - Reply **A** to synthesize `01_expand.sql`, `02_backfill_batched.sql`, and `03_contract.sql` and automatically create 3 sequenced Jira sub-tasks under the parent ticket.
   - Reply **B** to apply `SET lock_timeout = '2s'; SET statement_timeout = '30s';` maintenance guardrails.
   - Reply **C** to record an accountable DBA maintenance-window waiver.

## Workflow 2: Interactive Issue Panel (Works on Any Jira Cloud Site)

1. Open any Jira work item and open the **LockSmith DDL Audit** panel.
2. If `@LockSmith` already audited the ticket, the panel loads the synced agent state automatically. Otherwise:
   - Click **Load Sample Production Outage Migration**, or
   - Drag and drop any `.sql` file (and optional `schema.sql`) anywhere onto the panel, or
   - Paste SQL under the **Migration & Schema SQL** tab.
3. Inspect the **Interactive ER Lock Cascade Graph**:
   - Toggle between **Original Migration** (crimson `ACCESS EXCLUSIVE` direct lock, amber FK lock-queue cascade) and **After Expand-Contract** (emerald online-safe `SHARE UPDATE EXCLUSIVE` / `NONE`).
   - Click any table node to inspect its lock mode and cascade chain.
4. Switch to **3-Phase Expand-Contract SQL** to inspect or copy `01_expand.sql`, `02_backfill_batched.sql`, and `03_contract.sql`.
5. Click **Option A: Create 3 Sequenced Sub-Tasks** to materialize the rollout plan directly in Jira.

## Workflow 3: Reusable Rovo Skill & Action (`pg-lock-audit`)

1. Open **Rovo Studio** and create or edit a custom agent.
2. Add the **pg-lock-audit** skill (or **Audit PostgreSQL migration SQL** action) from LockSmith.
3. Ask the custom agent to audit any PostgreSQL 14-17 migration script; it invokes `audit-migration-sql` (`GET`) deterministically and returns the lock verdict, cascade blast radius, and Expand-Contract phases.
