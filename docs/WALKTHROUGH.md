# LockSmith Operator Walkthrough

This guide walks through auditing a high-risk PostgreSQL migration in Jira using the assignable `@LockSmith` agent, the interactive LockSmith Issue Panel, and the reusable Rovo Studio skill.

## Workflow 1: Run `@LockSmith` on a Migration Ticket (Rovo / Jira Assignable Agent)

1. Open any Jira work item and attach a `.sql` migration file (and optional `schema.sql`), paste fenced ````sql` DDL in the description, or link a public `raw.githubusercontent.com` `.sql` URL.
2. Start **LockSmith** on the work item:
   - Click the **Agents** button (top-right next to the status dropdown) or **Agent sessions -> +**, **leave the search box blank**, and scroll down to select **LockSmith** (on current Jira Cloud builds, typing a Forge `rovo:agentConnector` name into the "Search agents" filter can return "No matching agent found" even when **LockSmith** is present in the unfiltered list; on sites with unified Assignee, you can also assign **LockSmith** in the Assignee field or `@LockSmith` in a comment).
3. Jira dispatches an A2A 1.0 `SendStreamingMessage` request authenticated with an RS256 Forge Invocation Token (FIT) to the LockSmith A2A endpoint.
4. Watch LockSmith stream pure CommonMark analysis output (zero raw HTML across both Jira Agent Sessions and Rovo Chat):
   - Reads attached `.sql` files, description SQL, and schema definitions under the caller's own Jira permissions.
   - Computes MVCC lock modes, full-table rewrites, FK lock cascades, and N-1 rolling-deploy breaks deterministically for PostgreSQL 14-17.
   - Pauses natively in A2A `TASK_STATE_INPUT_REQUIRED` awaiting an explicit remediation choice.
5. Reply **A**, **B**, or **C** in LockSmith's inline reply box (or via **Refine in Chat**):
   - Reply **A** to synthesize `01_expand.sql`, `02_backfill_batched.sql`, and `03_contract.sql` and automatically create 3 sequenced Jira child sub-tasks under the parent ticket. (For fail-closed dynamic `DO $$` or `EXECUTE` migrations, Option A is intentionally blocked server-side and in the UI until a DBA reviews.)
   - Reply **B** to apply `SET lock_timeout = '2s'; SET statement_timeout = '30s';` maintenance guardrails and log the comment on the ticket.
   - Reply **C** to record an accountable DBA maintenance-window waiver tied to the approving Atlassian account ID and timestamp.
6. Keep using the same chat:
   - Ask about a line, for example **Why is line 3 critical?**, to see its SQL, the reason, and the safer way.
   - Change the SQL on the ticket and reply **check again** to get a new report. If the SQL has changed since the last report, LockSmith shows the new one before it accepts a choice.
   - Paste other SQL, or send a link to a `.sql` file in a public GitHub repository, to check that instead.
   - Files that LockSmith couldn't read are listed in the report as **Not checked**.

## Workflow 2: Interactive Issue Panel (Works on Any Jira Cloud Site, Including Free Non-Rovo)

1. Open any Jira work item and select **Apps -> LockSmith DDL Audit**. The panel syncs automatically with Jira Light and Dark Mode via `@forge/bridge`.
2. If `@LockSmith` already audited the ticket, the panel shows that result (`SYNCED WITH @LOCKSMITH`). To run your own check:
   - Click **Load Sample Outage**, or
   - Choose **Procedural DO Block (Fail-Closed)** in the Preset dropdown to verify the fail-closed safety gate (every table shows **Can't tell**, the Phase 1 SQL is withheld, and the button reads **Option A Disabled (Manual Review)**), or
   - Drag and drop any `.sql` file (and optional `schema.sql`, up to 256 KB) onto the panel, or paste SQL under **Migration & Schema SQL**.
   - Choose **Ticket SQL** in the same dropdown to go back to the SQL on the ticket.
3. Inspect the **Interactive ER Lock Cascade Graph**:
   - Toggle between **Original Migration** (crimson `ACCESS EXCLUSIVE` direct lock, amber FK lock-queue cascade) and **After Expand-Contract (Phase 1)** (emerald online-safe `SHARE UPDATE EXCLUSIVE` / `NONE`).
   - Click any table node to inspect its lock mode and cascade chain.
4. Switch to **3-Phase Expand-Contract SQL** to inspect, **Copy**, or **Download** `01_expand.sql`, `02_backfill_batched.sql`, and `03_contract.sql`.
5. Click **Option A: Create 3 Sequenced Sub-Tasks** to materialize the rollout plan directly in Jira (works on both Company-managed and Team-managed projects).

## Workflow 3: Reusable Rovo Skill & Action (`pg-lock-audit`)

1. Open **Rovo Studio** (`studio.atlassian.com`) and create or edit a custom agent.
2. Under **Skills -> Connected apps -> locksmith**, add `/locksmth-pg-lock-audit` (or under **Tools -> locksmith**, add **Audit PostgreSQL migration SQL**).
3. Ask the custom agent to audit any PostgreSQL 14-17 migration script; it invokes `audit-migration-sql` (`GET`) deterministically and returns the lock verdict, cascade blast radius, and Expand-Contract phases.
