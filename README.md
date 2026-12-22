# LockSmith

**PostgreSQL 14-17 migration lock-cascade auditor and zero-downtime Expand-Contract rewriter for Jira Cloud.**

LockSmith prevents PostgreSQL migration outages before deployment by analyzing DDL migrations directly inside Jira work items. Assign a Jira work item to **@LockSmith** (or `@mention` it in comments) with a `.sql` migration attached or pasted, and LockSmith streams a deterministic MVCC lock audit, maps the Foreign-Key Lock Cascade Graph across dependent tables, pauses for human approval via native A2A 1.0 `input-required`, and synthesizes a 3-phase Expand-Contract plan with sequenced Jira sub-tasks.

## Capabilities

1. **Assignable Jira Teammate (`rovo:agentConnector`, A2A 1.0 JSON-RPC 2.0 + SSE)**
   - Triggered from Jira's **Agents** picker (leave search blank and scroll to **LockSmith**), unified Assignee, `@mention` in comments, or Rovo Chat.
   - Authenticates every request using RS256 Forge Invocation Token (FIT) verification against the Atlassian Forge JWKS endpoint and enforces strict per-tenant isolation by `installationId`.
   - Reads Jira issue context, comments, `.sql` attachments (including optional `schema.sql`), and public `raw.githubusercontent.com` `.sql` URLs via `x-forge-oauth-user`.
   - Streams pure CommonMark Markdown progress, structured tables, and fenced SQL blocks that render cleanly across Jira Agent Sessions and Rovo Chat with zero raw HTML tags.
   - Persists durable task state (`GetTask`, `CancelTask`, and `input-required` resumption) in Jira Issue Properties (`locksmith-a2a-state`, indexed via `jira:entityProperty`).
   - Keeps a chat linked to its ticket. Jira sends only the text of a follow-up message, so the ticket's numeric ID is part of the A2A `contextId`. Replies such as `check again` still work after the task is finished and after the server restarts, and sub-tasks are never created twice for the same SQL.

2. **Deterministic PostgreSQL 14-17 DDL Lock & Rewrite Engine (`packages/core`)**
   - Pure TypeScript PostgreSQL DDL lexer, schema catalog extractor, and recursive-descent clause analyzer with zero external runtime dependencies.
   - Detects exact MVCC lock levels (`ACCESS EXCLUSIVE`, `SHARE ROW EXCLUSIVE`, `SHARE`, `SHARE UPDATE EXCLUSIVE`), full-table rewrites (`ALTER COLUMN TYPE` non-widening, `ADD COLUMN ... DEFAULT` volatile functions, `GENERATED ALWAYS AS ... STORED`), full-table scans (`SET NOT NULL` without validated `CHECK`, `ADD CONSTRAINT` without `NOT VALID`), non-concurrent `CREATE/DROP INDEX`, `CONCURRENTLY` inside transaction blocks, missing `SET lock_timeout` guardrails, and rolling-deploy N-1 application breakages (`DROP COLUMN`, `RENAME COLUMN`, `DROP DEFAULT` on `NOT NULL`).
   - **Fail-closed safety:** Anonymous `DO $$ ... $$` blocks, dynamic `EXECUTE`, stored routines containing DDL, `CALL`, functions that aren't defined in the file, psql includes (`\i`, `\gexec`), and any statement LockSmith doesn't recognize go to a person for review. The lock map shows the tables as **Can't tell** instead of safe.
   - **Foreign-Key Lock Cascade Graph:** Traverses foreign-key topology across `schema.sql` and migration statements to highlight direct lock holders and multi-hop downstream tables stalled by FK lock queues, comparing before vs. after Expand-Contract rewrite.

3. **Human-in-the-Loop Remediation Gate (A2A `input-required`)**
   - On blocking locks or rolling-deploy breaks, `@LockSmith` pauses natively in `TASK_STATE_INPUT_REQUIRED` and offers three explicit choices:
     - **Option A:** Synthesize `01_expand.sql`, `02_backfill_batched.sql` (5,000-row keyset batches using the table's real primary key and `FOR UPDATE SKIP LOCKED`), and `03_contract.sql` (`VALIDATE CONSTRAINT` under `SHARE UPDATE EXCLUSIVE`), and create 3 sequenced Jira sub-tasks.
     - **Option B:** Wrap the migration with `SET lock_timeout = '2s'; SET statement_timeout = '30s';` maintenance guardrails and post a summary comment.
     - **Option C:** Record an accountable DBA maintenance-window waiver tied to the approving engineer's Atlassian account ID and timestamp.
   - Only a clear choice counts. A question such as "What is option B?" or a reply such as "Don't create the sub-tasks yet" changes nothing on the ticket.
   - Questions about the report, such as "Why is line 3 critical?", are answered from the engine's own findings: the SQL on that line, the reason, and the safer way. No model is involved.

4. **Reusable Rovo Skill & Action (`rovo:skill` + `action` + `app.rovo`)**
   - Exposes `skills/pg-lock-audit/SKILL.md` (`name: pg-lock-audit`, zero executable scripts) paired with read-only `GET` action `audit-migration-sql` so any Rovo Studio custom agent can run deterministic PostgreSQL lock audits.

5. **Jira Issue Panel (`jira:issuePanel` Custom UI)**
   - Compact Atlassian-styled panel (with automatic Jira Light and Dark Mode theming) on every Jira work item featuring the Interactive ER Lock Cascade Graph (Before vs. After Expand-Contract toggle), 1-click built-in sample outage migrations, drag-and-drop `.sql` upload, PostgreSQL 14-17 target selector, and full Option A / B / C execution. Shows the latest `@LockSmith` result automatically. Checks run by hand in the panel are stored separately (`locksmith-panel-state`), so trying a sample never replaces the agent's result.

## Repository Layout

```text
packages/core/         Deterministic PostgreSQL 14-17 DDL parser, lock engine, FK cascade graph, and SQL rewriter
apps/remote/           A2A 1.0 JSON-RPC 2.0 + SSE remote agent backend (Express + @a2a-js/sdk + jose FIT auth)
src/                   Forge runtime functions (Rovo action handler + Issue Panel resolver)
skills/pg-lock-audit/  Reusable Rovo skill definition (SKILL.md)
static/panel/          React + Vite Jira Issue Panel (Light & Dark Mode) with Interactive ER Lock Cascade Graph
resources/icons/       LockSmith SVG avatar
test/                  Forge handler and manifest compliance tests
```

## Quick Start

```bash
npm install
npm run build
npm test
npm run typecheck
```

### Deploy the Remote A2A Backend

1. Build the self-contained remote bundle: `npm run build:remote`.
2. Deploy `apps/remote/vercel-dist` to your HTTPS Node.js host with `FORGE_APP_ARI=ari:cloud:ecosystem::app/<your-app-id>`.
3. Verify `GET /healthz` returns `{"status":"ok","configuredAudiences":1}` and `POST /a2a/json-rpc` without a Bearer token returns HTTP `401`.

### Deploy & Install the Forge App

```bash
forge lint
forge deploy -e production --approve SYSTEM_USER_CHANGE_RULE
forge install -e production --site <your-site>.atlassian.net --product jira
```

See [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md) for a complete operator walkthrough.
