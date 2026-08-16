# Plane Integration PRD

> **Status:** Draft  
> **Date:** 2026-07-28  
> **Author:** Superset Team  

---

## Context

Superset currently integrates with Linear as its sole ticketing provider via a mature bidirectional sync system (OAuth 2.0 → `@linear/sdk` → QStash async jobs → webhooks → tRPC). Users who prefer or require an open-source, self-hostable ticketing platform have no option. Plane (plane.so / makeplane/plane) is the leading open-source alternative — 55K+ GitHub stars, REST API, official TypeScript SDK, mature webhooks, and a native Linear importer. Adding Plane as a second ticketing provider follows the exact same architecture as Linear: it slots into the existing `integration_provider` enum, `integration_connections` table, and QStash job pipeline with no structural changes to the data model.

---

## Goals

1. **Bidirectional sync** — Plane work items ↔ Superset tasks, with real-time webhook updates and initial bulk import.
2. **Settings UI** — Connect/disconnect Plane, select default project, configure webhook URL.
3. **Desktop UX parity** — Plane work items appear in task chips, command palette search, and sidebar hover cards alongside Linear items.
4. **Self-hosted support** — The integration works against current Plane Cloud and publicly reachable HTTPS self-hosted instances using the supported `/work-items/` API. Private-network, plaintext HTTP, and legacy `/issues/`-only instances are intentionally rejected to prevent PAT forwarding and SSRF.

## Non-Goals

- Migrating existing Linear data to Plane (Plane has its own importer for this).
- Syncing Plane Pages, Intake, Stickies, or custom properties (future scope).
- Plane-to-Linear cross-provider sync (tasks exist in one provider at a time).
- Plane Community Edition webhooks (requires Commercial Edition or Cloud for webhook delivery).

---

## Architecture

The integration follows the established Linear pattern with provider-specific adapters:

```
┌──────────────────────────────────────────────────────────────────┐
│                        SUPerset MONOREPO                         │
├──────────────────────────────────────────────────────────────────┤
│                                                                  │
│  ┌──────────────┐    ┌───────────────────────────────────────┐   │
│  │  apps/web    │    │            apps/api (Next.js)          │   │
│  │              │    │                                       │   │
│  │ /integrations/    │  /api/integrations/plane/              │   │
│  │   plane/ ────────►│    connect    (PAT setup)             │   │
│  │   [settings]      │    webhook   (real-time sync)         │   │
│  │                   │    jobs/                               │   │
│  └──────┬───────┘   │      initial-sync (bulk import)        │   │
│         │ tRPC       │      sync-task  (task→Plane push)     │   │
│         ▼            └───────────────┬───────────────────────┘   │
│  ┌──────────────┐                   │                           │
│  │ packages/    │                   │ @makeplane/plane-node-sdk │
│  │   trpc       │                   ▼                           │
│  │              │         ┌──────────────────────┐              │
│  │ lib/         │         │   PLANE REST API      │              │
│  │  integrations/   ◄─────│   (PAT or OAuth)      │              │
│  │    plane/             └──────────┬───────────┘              │
│  │    sync/                         │                           │
│  │  router/                         │ webhooks (v2)             │
│  │    integration/plane/            │                           │
│  │    task/ (fires syncTask)        ▼                           │
│  └──────┬───────┐                                             │
│         │       │                                             │
│  ┌──────┴────┐  │  ┌───────────────┐    ┌──────────────────┐  │
│  │ packages/ │  │  │  QStash       │    │  apps/desktop    │  │
│  │ db        │  │  │  (Upstash)    │    │                  │  │
│  │           │  │  │               │    │  PlaneIcon       │  │
│  │ schema:   │  │  └───────────────┘    │  LinkedTaskChip  │  │
│  │  same     │  │                       │  LinkTaskFrame   │  │
│  │  tables   │  │                       │  LinkedTaskSection│  │
│  │  +plane   │  │                       └──────────────────┘  │
│  └───────────┘  │                                              │
└──────────────────────────────────────────────────────────────────┘
```

---

## Authentication: PAT (Phase 1) → OAuth (Phase 2)

### Phase 1 — Personal Access Tokens

Plane supports PATs via `X-API-Key` header. This is the simplest starting point:

- User generates a PAT in Plane > Profile Settings > Personal Access Tokens
- User enters PAT + instance URL in Superset settings
- Superset validates the token by calling `GET /api/v1/workspaces/{slug}/` and stores it in `integration_connections.access_token`
- No OAuth app registration needed in Plane

**Why PAT first:** OAuth requires creating an OAuth app in Plane's admin settings (or requesting one on cloud), which adds friction for self-hosted users. PATs work everywhere immediately.

### Phase 2 — OAuth 2.0 (follow-up)

For a polished SaaS experience, add full OAuth:
- Register a Plane OAuth app (or support user-provided client credentials)
- Full authorization code flow → token exchange → refresh token storage
- Auto-refresh via cron job (same pattern as Linear)

---

## Data Model Changes

### Enum update

```typescript
// packages/db/src/schema/enums.ts
export const integrationProviderValues = ["linear", "github", "slack", "plane"] as const;
```

### Config type

```typescript
// packages/db/src/schema/types.ts
export type PlaneConfig = {
  provider: "plane";
  instanceUrl?: string;       // Custom instance URL (defaults to https://api.plane.so)
  newTasksProjectId?: string;  // Default Plane project for new tasks
};

export type IntegrationConfig = LinearConfig | SlackConfig | PlaneConfig;
```

### Entity Mapping

| Plane Entity | Superset Entity | Table | Key Fields |
|---|---|---|---|
| **Work Items** | Tasks | `tasks` | externalProvider='plane', externalId (work item ID), externalKey (e.g., PROJ-42), externalUrl |
| **States** | Task Statuses | `task_statuses` | externalProvider='plane', externalId (state ID), type, progressPercent |
| **Projects** | Config | `integration_connections.config` | newTasksProjectId |
| **Modules** | Snapshot on task | `tasks.external_project_id/name` | Module → external_project |
| **Cycles** | Snapshot on task | `tasks.external_cycle_id/name` | Cycle → external_cycle |
| **Users** | Snapshot on task | `tasks.assignee_external_id/name/avatar` | For unmatched Plane users |
| **Labels** | Snapshot on task | `tasks.labels` (jsonb) | Array of label names |
| **Priority** | Tasks | `tasks.priority` | Maps: urgent=1, high=2, medium=3, low=4, none=0 |

### Priority Mapping

| Plane | Superset | Linear Equivalent |
|---|---|---|
| `urgent` | 1 (urgent) | `urgent` |
| `high` | 2 (high) | `high` |
| `medium` | 3 (medium) | `medium` |
| `low` | 4 (low) | `low` |
| `none` | 0 (none) | `no priority` |

### State Group Mapping

Plane states have 5 groups → Superset task status type:

| Plane State Group | Superset Status Type |
|---|---|
| `backlog` | `backlog` |
| `unstarted` | `unstarted` |
| `started` | `started` |
| `completed` | `completed` |
| `cancelled` | `cancelled` |

### Terminology

Plane calls them "work items"; the API endpoint is `/work-items/`. In the integration code, we map to the existing `tasks` table which already represents unified issues across providers. The external key format is `{project_identifier}-{number}` (e.g., `SUP-172`).

---

## API Routes

### `apps/api/src/app/api/integrations/plane/`

```
plane/
├── connect/
│   └── route.ts            # POST — Validate PAT, fetch workspace info, store connection
├── webhook/
│   └── route.ts            # POST — Receive Plane webhook events, verify HMAC-SHA256
├── jobs/
│   ├── initial-sync/
│   │   ├── route.ts        # POST — Bulk import work items, states, labels
│   │   ├── syncStates.ts   # Sync Plane states → task_statuses
│   │   └── utils.ts        # fetchAllWorkItems (cursor pagination), mapWorkItemToTask
│   ├── sync-task/
│   │   └── route.ts        # POST — Push Superset task changes → create/update/delete Plane work items
│   └── refresh-tokens/     # (Phase 2 only) Token refresh cron
```

### Connect Flow

1. User submits PAT + optional instance URL via settings UI
2. `POST /api/integrations/plane/connect`:
   - Validates PAT by calling `GET /api/v1/workspaces/{slug}/me/` (or equivalent)
   - Fetches workspace list and project list
   - Stores in `integration_connections`: `access_token` (PAT), `config.instanceUrl`, `external_org_id` (workspace slug), `external_org_name` (workspace name)
   - Queues `initial-sync` QStash job
3. Returns connection status to UI

### Webhook Receiver

- Plane webhooks v2 deliver events to a registered URL
- Signature verification: HMAC-SHA256 with `X-Plane-Signature` header
- Events stored in `webhook_events` for idempotency
- Supported events:
  - `workitem.created` → create task
  - `workitem.updated` → upsert task
  - `workitem.archived` → soft-delete task
  - `workitem.deleted` → hard-delete task
  - `state.created/updated` → upsert task status
- **Note:** Webhook registration is manual (Plane settings) or API-driven (Phase 2 can auto-register via `POST /api/v1/workspaces/{slug}/webhooks/`)

### Initial Sync Job

- Paginated fetch of all work items via `@makeplane/plane-node-sdk` (cursor-based, max 100/page)
- Filter: last 3 months (matching Linear pattern) — Plane supports `created_at__gt` filter
- Batch insert into `tasks` (100/batch)
- State sync: fetch all project states → insert into `task_statuses`
- Label sync: fetch all project labels → snapshot in task `labels` jsonb

### Sync Task Job

- Receives `{ taskId }` from QStash
- Looks up task + Plane connection
- Maps task fields → Plane work item fields
- Creates or updates via SDK
- On error: writes `sync_error` to task row

---

## tRPC Router

### `packages/trpc/src/router/integration/plane/`

```
plane/
├── plane.ts       # getConnection, disconnect, getProjects, updateConfig
├── refresh.ts     # callPlane (PAT-aware wrapper), planeTokenResponseSchema
├── utils.ts       # getPlaneClient, mapPriorityToPlane, mapPriorityFromPlane
├── constants.ts   # RATE_LIMIT_MS (1000ms between requests for 60/min limit)
└── index.ts       # Exports planeRouter
```

### Procedures

```typescript
planeRouter = {
  getConnection,    // Query: returns connection status + config
  disconnect,       // Mutation: marks connection as disconnected
  getProjects,      // Query: lists Plane projects for the connected workspace
  getStates,        // Query: lists states for a given project
  updateConfig,     // Mutation: updates default project, instance URL
};
```

### Sync Trigger

```typescript
// packages/trpc/src/lib/integrations/sync/tasks.ts
const PROVIDER_ENDPOINTS: Record<string, string> = {
  linear: "/api/integrations/linear/jobs/sync-task",
  plane:  "/api/integrations/plane/jobs/sync-task",   // ADD
};
```

No changes needed to `syncTask()` itself — it already iterates all connections for the org and dispatches to the provider's endpoint.

---

## UI Changes

### Web App (apps/web)

```
integrations/
├── page.tsx                    # ADD Plane card (logo, accent color, connect button)
└── plane/
    ├── page.tsx                # Plane settings page
    └── components/
        ├── ConnectionControls/ # Connect/Disconnect/Reconnect
        ├── ProjectSelector/    # Dropdown to select default Plane project
        ├── InstanceUrlInput/   # Optional custom instance URL field
        └── ErrorHandler/       # OAuth/PAT error display
```

Plane brand color: `#FF5733` (or Plane's actual accent). Icon: Plane logo SVG.

### Desktop App (apps/desktop)

- **`PlaneIcon`** — renders Plane logo SVG (parallel to `LinearIcon`)
- **`LinkedTaskChip`** — already provider-agnostic; shows PlaneIcon when `externalProvider === 'plane'`
- **`LinkedIssuePill`** — same, shows Plane icon for Plane-linked tasks
- **`LinkTaskFrame`** — command palette search adds `'plane'` keyword; fetches Plane work items alongside Linear issues
- **`LinkedTaskSection`** — sidebar hover card shows Plane icon for Plane-linked tasks

**Key insight:** Most desktop components already check `externalProvider` to render the right icon. Adding Plane means adding the icon asset and mapping the provider value — no structural UI changes.

---

## Environment Variables

```bash
# apps/api/src/env.ts — ADD:
PLANE_API_BASE_URL=https://api.plane.so  # Override for self-hosted instances
PLANE_WEBHOOK_SECRET=                     # HMAC-SHA256 secret for webhook verification
```

No `PLANE_CLIENT_ID` / `PLANE_CLIENT_SECRET` in Phase 1 (PAT-based). OAuth vars added in Phase 2.

---

## Database Migrations

One migration is needed to add `'plane'` to the `integration_provider` enum:

```sql
-- packages/db/drizzle/XXXX_add_plane_integration.sql
ALTER TYPE integration_provider ADD VALUE IF NOT EXISTS 'plane';
```

No new tables — the existing `integration_connections`, `tasks`, `task_statuses`, and `webhook_events` tables are provider-agnostic and already support this.

---

## SDK Choice: `@makeplane/plane-node-sdk`

- Official TypeScript SDK, MIT licensed
- Supports PAT auth via API key
- Custom base URL for self-hosted
- Covers: Projects, WorkItems, Labels, States, Users, Modules, Cycles
- v0.2.x — early but functional
- **Alternative:** Raw REST calls with `fetch()` (simpler, no dep, more control). Can start with raw `fetch` and adopt the SDK later if the API surface grows.

**Recommendation:** Start with raw `fetch` calls to avoid coupling to a v0.2 SDK with potential breaking changes. The Plane REST API is well-documented and stable. Adopt the SDK later if abstraction value increases.

---

## Rate Limiting

Plane: 60 requests/minute per API key.  
Strategy:
- Throttle outgoing API calls with a simple令牌 bucket (1 req/sec)
- Cache workspace/project/state metadata locally (revalidate every 15 min)
- Batch work item syncs efficiently (cursor pagination, field selection via `?fields=` param)

---

## Implementation Phases

### Phase 1 — MVP (PAT-based, read + webhook)

| Task | Effort | Dependencies |
|---|---|---|
| Add `'plane'` to `integrationProviderEnum` | XS | None |
| Add `PlaneConfig` type | XS | None |
| DB migration for enum | S | Enum update |
| `POST /api/integrations/plane/connect` (PAT validation) | M | DB schema |
| `POST /api/integrations/plane/webhook` (event receiver) | M | DB schema |
| `POST /api/integrations/plane/jobs/initial-sync` (bulk import) | L | Connect route |
| `POST /api/integrations/plane/jobs/sync-task` (Superset→Plane) | M | Connect route |
| tRPC `planeRouter` (getConnection, disconnect, getProjects, updateConfig) | M | Connect route |
| Wire `planeRouter` into `integrationRouter` | XS | planeRouter |
| Add `plane` to `PROVIDER_ENDPOINTS` in sync/tasks.ts | XS | Sync job route |
| Web settings page (`/integrations/plane`) | M | tRPC router |
| Add Plane card to integrations hub | S | Settings page |
| Desktop: `PlaneIcon` asset + component | S | None |
| Desktop: Verify LinkedTaskChip/LinkedIssuePill/LinkTaskFrame work with plane provider | S | None |
| Environment variables + .env setup | XS | None |
| Ticket format skill update | XS | None |

### Phase 2 — OAuth + Polish (follow-up PR)

- Full OAuth 2.0 flow (connect/route → callback/route)
- Auto-refresh token cron job
- Auto-register webhook via Plane API on connect
- Disconnect: revoke webhook + remove connection
- Disconnected state handling (reconnect prompt)

### Phase 3 — Extended Sync (future)

- Modules → external_project mapping
- Cycles → external_cycle mapping
- Pages read-only view in Superset (if valuable)
- Intake/triage integration (create Plane work items from feedback)

---

## Open Questions

1. **Webhook registration:** Should Superset auto-register the webhook URL on connect (requires Plane API write access), or leave it to the user to configure manually in Plane settings?
2. **Self-hosted instance URL:** How prominent should this be in the UI? Most users will be on plane.so cloud. Self-hosted users need it but it's an edge case.
3. **Work item description sync:** Plane uses rich text (Tiptap). Superset tasks have markdown descriptions. Bidirectional rich text conversion is non-trivial — defer to Phase 2?
4. **Custom fields:** Plane supports custom properties (Pro+). Not in scope for MVP but worth noting as a future data model extension.
5. **Plane Commercial Edition requirement:** Webhooks and importers require Plane Cloud or Commercial Edition. Community Edition users would need the PAT-based polling approach only. Should we document this limitation prominently?

---

## Success Criteria

- [ ] User can connect a Plane instance (cloud or self-hosted) via PAT
- [ ] Existing Plane work items sync into Superset tasks on connect
- [ ] New/updated Plane work items appear in Superset in near-real-time via webhooks
- [ ] Tasks created/updated in Superset push changes back to Plane
- [ ] Plane tasks appear in desktop task chips, command palette, and sidebar
- [ ] No regressions to existing Linear/GitHub/Slack integrations
- [ ] Works against both `api.plane.so` and public HTTPS self-hosted URLs running a current Plane release
