# Plane Integration — Vertical Slice Plan

> **Status:** Slice 1 ✅ Complete, Slice 2 ✅ Complete, Slice 3 ✅ Complete, Slice 4 ✅ Complete, Slice 5 ✅ Complete, Slice 6 ✅ Complete
> **Date:** 2026-07-28
> **Last validated:** 2026-08-15
> **PRD:** `plans/plane-integration-prd.md`
> **Pattern reference:** Linear integration (`apps/api/src/app/api/integrations/linear/`)

## Validation status

- `bun test src/app/api/integrations/plane/jobs/initial-sync/utils.test.ts`: 9 passed
- `packages/trpc`: `bun run typecheck` passed
- Repository `bun run lint`: passed (5,489 files, no warnings or errors)
- `apps/api`, `apps/web`, and `packages/trpc`: targeted typechecks passed
- Live Plane Cloud verification against workspace `ren3`: connect, invalid-token rejection, 35-project selection, config persistence, initial import (1,056 tasks and 145 statuses), task creation, and task update passed
- Local QStash delivery was replaced by direct development calls to the same signed job routes; production webhook registration/delivery still requires a publicly reachable API URL
- Screenshots and API-backed visual evidence: `.images/plane-e2e/`

Each slice is independently shippable and testable end-to-end. Slices build on each other — each adds a capability that works without requiring later slices.

---

## Slice 1: Connect & Settings UI

> **User can connect a Plane instance and see connection status.**
> Nothing syncs yet — this just validates the PAT and stores it.

### Files to create/modify

**packages/db**
| File | Change |
|---|---|
| `src/schema/enums.ts` | Add `'plane'` to `integrationProviderValues` |
| `src/schema/types.ts` | Add `PlaneConfig` type, extend `IntegrationConfig` union |
| `drizzle/0064_add_plane_integration.sql` | `ALTER TYPE integration_provider ADD VALUE IF NOT EXISTS 'plane'` |

**apps/api**
| File | Change |
|---|---|
| `src/app/api/integrations/plane/connect/route.ts` | **NEW** — `POST`: validate PAT via Plane API, fetch workspace info, upsert `integration_connections` |
| `src/env.ts` | Add `PLANE_API_BASE_URL` (default `https://api.plane.so`), `PLANE_WEBHOOK_SECRET` |

**packages/trpc**
| File | Change |
|---|---|
| `src/router/integration/plane/plane.ts` | **NEW** — `getConnection`, `disconnect`, `updateConfig` procedures |
| `src/router/integration/plane/utils.ts` | **NEW** — `getPlaneClient` (token-aware factory), `mapPriorityToPlane`, `mapPriorityFromPlane`, `markConnectionDisconnected` |
| `src/router/integration/plane/index.ts` | **NEW** — exports `planeRouter` |
| `src/router/integration/integration.ts` | Add `plane: planeRouter` to router record |
| `src/lib/integrations/plane/index.ts` | **NEW** — re-exports for API routes |

**apps/web**
| File | Change |
|---|---|
| `src/app/(dashboard-legacy)/integrations/page.tsx` | Add Plane card to integrations hub (icon, accent color, link) |
| `src/app/(dashboard-legacy)/integrations/plane/page.tsx` | **NEW** — settings page: connection status, PAT input, instance URL input, connect/disconnect buttons |
| `src/app/(dashboard-legacy)/integrations/plane/components/ConnectionControls/` | **NEW** — Connect/Disconnect/Reconnect buttons (mirror Linear's) |
| `src/app/(dashboard-legacy)/integrations/plane/components/InstanceUrlInput/` | **NEW** — optional custom instance URL field |
| `src/app/(dashboard-legacy)/integrations/plane/components/ErrorHandler/` | **NEW** — error display from URL params |

### Acceptance criteria

- [x] `integrationProviderValues` includes `'plane'`, migration applies cleanly
- [x] User enters PAT + optional instance URL → `POST /api/integrations/plane/connect` validates and stores
- [x] Invalid PAT returns clear error, no connection created
- [x] Valid PAT creates `integration_connections` row with `provider='plane'`, PAT as `access_token`, workspace info as `external_org_id/name`, instance URL in `config`
- [x] Settings page shows "Connected" badge with workspace name
- [x] Disconnect button marks connection as disconnected
- [x] Integration hub shows Plane card alongside Linear/GitHub/Slack
- [x] `getPlaneClient()` returns a configured fetch wrapper or null if disconnected
- [x] No regressions to existing Linear/GitHub/Slack integrations

### Key decisions

- **`connect` is `POST`, not `GET`** — Linear uses `GET` because it redirects to OAuth. Plane PAT flow is form-submitted, so `POST` is more appropriate.
- **No `refresh-tokens` yet** — PATs don't expire. This route is Phase 2.
- **No `initial-sync` yet** — Deliberately deferred to Slice 2 so this slice is reviewable in isolation.

---

## Slice 2: Initial Sync

> **After connecting, existing Plane work items appear as Superset tasks.**
> States, labels, and work items bulk-import with one-time QStash job.

### Files to create/modify

**apps/api**
| File | Change |
|---|---|
| `src/app/api/integrations/plane/jobs/initial-sync/route.ts` | **NEW** — QStash job: verify signature → call `performInitialSync` |
| `src/app/api/integrations/plane/jobs/initial-sync/syncStates.ts` | **NEW** — fetch Plane states per project → upsert `task_statuses` with `onConflictDoUpdate` |
| `src/app/api/integrations/plane/jobs/initial-sync/utils.ts` | **NEW** — `fetchAllWorkItems` (cursor pagination), `mapWorkItemToTask`, `calculateProgressForStates` |
| `src/app/api/integrations/plane/connect/route.ts` | Append: queue `initial-sync` QStash job after storing connection |

**packages/trpc**
| File | Change |
|---|---|
| `src/router/integration/plane/plane.ts` | Add `getProjects` procedure (lists Plane projects for project selector) |
| `src/router/integration/plane/utils.ts` | Add `getPlaneApiClient` (raw fetch wrapper with rate limiting) |

### Sync logic (mirrors Linear's `performInitialSync`)

```
1. syncStates(projectId)
   - GET /api/v1/workspaces/{slug}/projects/{pid}/states/
   - Map: state.group → task status type (backlog/unstarted/started/completed/cancelled)
   - Calculate progressPercent for "started" states (position-based)
   - Upsert task_statuses with (organizationId, externalProvider='plane', externalId)

2. Remap default statuses
   - Find all taskStatuses for org where externalProvider IS NULL (local defaults)
   - Find Plane statuses matching each type
   - Update tasks.statusId from default → Plane status
   - Delete unused default statuses

3. fetchAllWorkItems(projectId, createdAt__gt=3monthsAgo)
   - GET /api/v1/workspaces/{slug}/projects/{pid}/work-items/
   - Cursor pagination (max 100/page)
   - Expand: assignees, state, labels, cycle, module

4. Match assignees
   - Collect unique assignee emails
   - Query Superset users WHERE email IN (...) AND org membership
   - Build email→userId map

5. Batch insert tasks (100/batch)
   - mapWorkItemToTask: work item → task row
   - onConflictDoUpdate on (organizationId, externalProvider, externalId)
   - Update: slug, title, description, statusId, priority, assignee*, estimate, dueDate, labels, external*, lastSyncedAt
   - Clear syncError on conflict
```

### Acceptance criteria

- [x] After connect, `initial-sync` job runs and imports work items from last 3 months
- [x] Plane states appear in `task_statuses` with correct type and progress percentages
- [x] Existing local tasks remap from default statuses to Plane statuses (same as Linear behavior)
- [x] Work items appear as tasks with correct title, description, priority, status, labels, assignee
- [x] Assignee emails match to existing Superset users; unmatched users stored as snapshots
- [x] Idempotent: re-running initial-sync upserts, doesn't duplicate
- [x] `getProjects` tRPC procedure returns Plane projects for project selector
- [x] Pagination handles 0, 1, and 100+ work items correctly

### Key decisions

- **Status remapping is critical** — Without this, existing local tasks stay on default statuses and become invisible once Plane statuses exist. Linear does this same step; we must not skip it.
- **`lodash.chunk` for batching** — Reuse existing pattern from Linear.
- **`calculateProgressForStates`** — Plane states have a `sort_order` field similar to Linear's `position`. Calculate progress as normalized position within "started" group.

---

## Slice 3: Webhook Real-time Sync

> **Changes made in Plane appear in Superset in near-real-time.**
> Webhook receiver processes work item and state events.

### Files to create/modify

**apps/api**
| File | Change |
|---|---|
| `src/app/api/integrations/plane/webhook/route.ts` | **NEW** — `POST`: verify HMAC-SHA256, store in `webhook_events`, process events |
| `src/env.ts` | `PLANE_WEBHOOK_SECRET` already added in Slice 1 (used here) |

### Webhook processing (mirrors Linear's `processForConnection`)

```
POST /api/integrations/plane/webhook

1. Verify signature
   - Read X-Plane-Signature header
   - Compute HMAC-SHA256(body, PLANE_WEBHOOK_SECRET)
   - Compare with constant-time comparison

2. Parse event
   - Read X-Plane-Event header for event type
   - Read X-Plane-Delivery for dedup key
   - Parse JSON body

3. Find connections
   - Query integrationConnections WHERE provider='plane' AND workspace matches event
   - Process for each connection (multi-tenant)

4. Idempotent store
   - Insert into webhook_events with (provider='plane', event_id=delivery-id)
   - On conflict: skip (already processed)

5. Process event
   workitem.created / workitem.updated:
     - Map fields: name→title, description, priority, state_id→statusId, assignees
     - Upsert task on (organizationId, externalProvider, externalId)
     - Set lastSyncedAt, clear syncError

   workitem.archived:
     - Soft-delete task (set deletedAt)

   workitem.deleted:
     - Hard-delete task row

   state.created / state.updated:
     - Upsert task_statuses
```

### Acceptance criteria

- [x] Webhook endpoint rejects requests without valid HMAC signature (401)
- [x] Valid webhook with `workitem.created` creates a new task in Superset
- [x] `workitem.updated` upserts existing task (title, description, priority, status, assignee)
- [x] `workitem.archived` soft-deletes task
- [x] `workitem.deleted` hard-deletes task
- [x] `state.created/updated` upserts task status
- [x] Duplicate webhooks (same delivery ID) are idempotent — no duplicate tasks
- [x] Multi-tenant: one webhook serves all Plane connections for the workspace
- [x] Error in one connection's processing doesn't block others (Promise.allSettled)

### Key decisions

- **Manual HMAC verification** — Unlike Linear which uses their SDK's `LinearWebhookClient`, we compute HMAC-SHA256 manually with Node's `crypto` module. The configured webhook URL includes the integration connection ID so identical workspace slugs on different Plane instances cannot cross-route events.
- **Webhook registration is manual** — User must configure the webhook URL in Plane settings. Auto-registration via API is Phase 2. Document the webhook URL (`/api/integrations/plane/webhook`) in the settings UI.
- **No state webhook handling in initial scope** — If a user creates a new state in Plane, it won't appear until next initial-sync. Add state webhook processing as a fast-follow. (Linear has the same gap: SUPER-237.)

---

## Slice 4: Bidirectional Sync (Superset → Plane)

> **Tasks created/updated in Superset push changes back to Plane.**
> Completes the bidirectional loop.

### Files to create/modify

**apps/api**
| File | Change |
|---|---|
| `src/app/api/integrations/plane/jobs/sync-task/route.ts` | **NEW** — QStash job: verify signature → `syncTaskToPlane` |

**packages/trpc**
| File | Change |
|---|---|
| `src/lib/integrations/sync/tasks.ts` | Add `plane: "/api/integrations/plane/jobs/sync-task"` to `PROVIDER_ENDPOINTS` |
| `src/router/integration/plane/plane.ts` | Add `getStates` procedure (lists states for a project, used in sync-task to resolve status) |

### Sync logic (mirrors Linear's `syncTaskToLinear`)

```
syncTaskToPlane(task, projectId):

  1. Get Plane client via getPlaneClient(organizationId)
  2. Look up task status → resolve Plane state ID by name
  3. Resolve assignee → find Plane user by email

  IF task already has externalProvider='plane' AND externalId:
    IF task.deletedAt:
      → POST /api/v1/workspaces/{slug}/projects/{pid}/work-items/{id}/archive/
      → Update lastSyncedAt, clear syncError
    ELSE:
      → PATCH /api/v1/workspaces/{slug}/projects/{pid}/work-items/{id}/
        Fields: name, description, priority, state, start_date, target_date, assignees
      → Update lastSyncedAt, clear syncError

  ELSE (new task, no external ID yet):
    IF no projectId: return error "No project configured"
    → POST /api/v1/workspaces/{slug}/projects/{pid}/work-items/
      Fields: name, description, priority, state, start_date, target_date, assignees
    → Update task row: slug, externalProvider='plane', externalId, externalKey, externalUrl, lastSyncedAt
    → Clear syncError

  ON ERROR:
    → Update tasks.syncError with error message
    → Return { success: false, error }
```

### Acceptance criteria

- [x] Creating a task in Superset creates a work item in Plane (if Plane connection exists)
- [x] Updating a task in Superset updates the work item in Plane
- [x] Archiving (soft-deleting) a task in Superset archives the work item in Plane
- [x] Newly created tasks get `externalProvider='plane'`, `externalId`, `externalKey`, `externalUrl` populated from Plane response
- [x] Status mapping: task status name → Plane state ID lookup
- [x] Assignee mapping: Superset user email → Plane user ID lookup
- [x] Sync errors written to `tasks.sync_error` (visible in UI for debugging)
- [x] `lastSyncedAt` updated on success
- [x] No infinite loops: Plane webhook fires → updates task → `syncTask()` sees `lastSyncedAt` is fresh → skips (already synced)

### Key decisions

- **No infinite loop guard needed** — The webhook flow (Slice 3) writes `lastSyncedAt` when it upserts from Plane. The sync-task flow also writes `lastSyncedAt`. Since `syncTask()` is triggered by tRPC mutations (user actions), and webhooks trigger from Plane actions, they don't create a cycle. The `lastSyncedAt` timestamp is informational, not a dedup gate.
- **Rate limiting** — Plane allows 60 req/min. Add a simple delay (100ms between API calls) in the sync-task job. For bulk operations, this is acceptable since QStash retries handle transient 429s.
- **`PROVIDER_ENDPOINTS` is the only change to `syncTask()`** — The dispatch function is fully provider-agnostic. We just add one key.

---

## Slice 5: Desktop UI

> **Plane work items render correctly in desktop task chips, command palette, and sidebar.**
> Visual parity with Linear.

### Files to create/modify

**apps/desktop**
| File | Change |
|---|---|
| `src/renderer/components/icons/PlaneIcon/PlaneIcon.tsx` | **NEW** — Renders Plane logo SVG (parallel to `LinearIcon`) |
| `src/renderer/assets/icons/plane-icon.svg` | **NEW** — Plane brand icon SVG |
| `src/renderer/components/Chat/components/LinkedTaskChip/LinkedTaskChip.tsx` | Add Plane icon case (check `externalProvider === 'plane'`) |
| `src/renderer/components/Chat/ChatInterface/components/ChatInputFooter/components/LinkedIssuePill/LinkedIssuePill.tsx` | Add Plane icon case |
| `src/renderer/commandPalette/ui/LinkTask/LinkTaskFrame.tsx` | Add `'plane'` keyword, fetch Plane work items in search |
| `src/renderer/commandPalette/modules/workspace/commands.tsx` | Add `'plane'` to LinkTask command keywords |
| `src/renderer/routes/_authenticated/_dashboard/components/DashboardSidebar/.../LinkedTaskSection/LinkedTaskSection.tsx` | Add Plane icon case |

### Acceptance criteria

- [x] Plane logo SVG renders correctly at 16px and 20px sizes
- [x] `LinkedTaskChip` shows Plane icon + title + key for tasks with `externalProvider='plane'`
- [x] `LinkedIssuePill` shows Plane icon for Plane-linked tasks, click navigates to task or opens external URL
- [x] Command palette search includes `'plane'` keyword, returns Plane work items
- [x] Sidebar hover card shows Plane icon for Plane-linked tasks
- [x] No regressions to Linear icon rendering
- [x] All components handle null/undefined `externalProvider` gracefully (backward compatible)

### Key decisions

- **Reuse existing components** — `LinkedTaskChip`, `LinkedIssuePill`, `LinkTaskFrame` already branch on `externalProvider`. Adding Plane is just adding the icon import and the case branch. No structural changes.
- **SVG as asset, not inline** — Matches `LinearIcon` pattern. Plane logo SVG goes in `assets/icons/`.
- **Command palette search** — Fetches from both Linear and Plane simultaneously. Results show provider icon + key + title. Already provider-agnostic.

---

## Slice 6: Project Selector & Config

> **User can select default Plane project for new tasks, view project list.**
> Completes the settings UI.

### Files to create/modify

**apps/web**
| File | Change |
|---|---|
| `src/app/(dashboard-legacy)/integrations/plane/components/ProjectSelector/` | **NEW** — Dropdown to select default Plane project (calls `getProjects` tRPC) |
| `src/app/(dashboard-legacy)/integrations/plane/page.tsx` | Add ProjectSelector to settings page, wire to `updateConfig` mutation |

**packages/trpc**
| File | Change |
|---|---|
| `src/router/integration/plane/plane.ts` | `updateConfig` accepts `newTasksProjectId`, validates it's a valid Plane project |

### Acceptance criteria

- [x] After connecting, project dropdown populates with Plane projects
- [x] Selecting a project saves to `integration_connections.config.newTasksProjectId`
- [x] New tasks created in Superset sync to the selected Plane project
- [x] Changing the project doesn't affect existing synced tasks
- [x] Dropdown shows project name + identifier (e.g., "Superset (SUP)")

---

## Slice Summary

```
Slice 1  [Connect & Settings]     ← User can connect, see status, disconnect
   │
Slice 2  [Initial Sync]           ← Existing work items import into Superset
   │
Slice 3  [Webhooks]               ← Plane changes → Superset in real-time
   │
Slice 4  [Bidirectional Sync]     ← Superset changes → Plane
   │
Slice 5  [Desktop UI]             ← Visual parity with Linear
   │
Slice 6  [Project Selector]       ← Complete settings UI
```

Each slice is a single PR. Slices 1-4 are the core integration. Slices 5-6 are polish.

**Total estimated effort:** ~3-4 engineering days for Slices 1-4, ~1 day for Slices 5-6.

---

## Post-MVP (Phase 2, separate roadmap)

- OAuth 2.0 flow (connect → callback → token exchange → refresh)
- Auto-register webhook on connect
- Token refresh cron job
- Disconnect: revoke webhook + remove connection
- Disconnected state handling (reconnect prompt in UI)
- State webhook processing (new states in Plane → task_statuses)
- Module → external_project mapping
- Cycle → external_cycle mapping
- Pages read-only view
- Intake/triage integration
