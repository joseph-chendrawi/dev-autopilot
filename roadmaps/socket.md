# Socket server: replace the trips cache and Redis, fix socket auth

Date: 2026-12-17

## Why
- `visible/trips` is served from an in-memory copy of ~85k trips loaded on every Cloud Run start (5–9 min with no trips for anyone), kept fresh by Redis pub/sub carrying ~18 messages a month. Redis stores nothing.
- A Redis failure leaves the cache stale until restart, and `onWriteTripTrigger` throws before writing `shareOrVisible` and sending trip-match pushes.
- One shared `X_API_KEY` (shipped in every app build) plus a client-supplied `userId` lets any key holder read any user's directory (including email, phone, telegramToken) and trips.
- `visible/users` already uses per-socket Firestore listeners; the same pattern, generalised, removes the cache, Redis and the restart blind spot.
- Robustness: a failed trips load is an unhandled rejection, `instanceMap` grows forever, secrets and full documents are logged, the Docker image is Node 18 while docs say 22.

## Context

### All repos
You work in one repo. The other is a sibling folder (`../tumla_nest` or `../tumla_flutter`) that you may read for reference and must never modify. Base branch: `dev-auto`.

- Never create or commit secrets or gitignored config, including `.claude/settings.local.json`. Each repo's list is under its heading.
- Never deploy, never run `gcloud`, `firebase deploy`, `docker push`, never touch Cloud Run config, Firebase console state, Redis Cloud, or any `tumla-prod` resource. Code and tests only. Ops is done by a human in gated steps.
- No new runtime dependencies unless the prompt names them. Dev dependencies for tests are fine; say so in the PR body.
- Logging: never log tokens, API keys, passwords, full user documents or full trip documents. Log ids and reasons.
- Every step adds or updates tests that prove its Done-when criteria. Existing tests stay green.
- Docs ship in the same change whenever behaviour, config, env vars or setup change.
- Keep today's behaviour unless the prompt says otherwise. Do not refactor beyond the step.
- The runner commits, pushes and opens the PR; you only edit files. Finish with a note for the PR body: what changed, how it was verified, anything not verified.

### nest
App code is in `functions/`. Tests are `functions/src/**/*.spec.ts`, run with `npx jest src` (`npm test` runs out of memory, never use it). Read `CLAUDE.md` and `BACKLOG.md` first. Docs to keep current: `README.md`, `BACKLOG.md`.

Gitignored, never create or commit: `functions/.env`, `functions/tumla-dev-service-account-key.json`, `functions/firebase.config.json`, `functions/web-client-oauth-credentials.json`, any `service-account.json`.

Socket server facts (`functions/src`): gateway `socket/socket.gateway.ts` handles `visible/users` and `visible/trips`, both with payload `{id, userId}` and reply event `client-<event>-<id>`; `socket/socket.service.ts` holds per-socket state in `instanceMap`; `socket/cache.service.ts` loads all trips at boot (`initializeBigCache`) and subscribes to Redis channel `event_channel`; `socket/resilient-snapshot.ts` wraps Firestore `onSnapshot` with backoff; `guards/websocket.guard.ts` checks `x-api-key` from `handshake.auth['x-api-key']`, `auth.token`, header or `apiKey` query; `triggers/trips.ts` (`onWriteTripTrigger`) publishes before/after to Redis in `emitToRedis`; Redis client is provided in `socket/socket.module.ts`. The Cloud Run entrypoint is `functions/src/main.ts`; the Cloud Functions entrypoint builds the `api` function separately.

### flutter
Run Flutter as `fvm flutter`. Read `CLAUDE.md`, `docs/BACKLOG.md` and `docs/MIGRATION_NOTES.md` first. Docs to keep current: `docs/*.md`.

Gitignored, never create or commit: `config/app_config.json`, `android/key.properties`, `*.jks`.

- Never hand-edit generated files (`*.g.dart`, `*.freezed.dart`, `*.gr.dart`, `injection.config.dart`); run `build_runner` instead.
- Check `kIsWeb` before any `Platform.isX`.

## Preflight
Run once on untouched `dev-auto` before the first step. Every line must exit 0, otherwise fix the base branch first.

**nest**
```bash
cd functions && npm ci --no-audit --no-fund >/dev/null && npx tsc --noEmit && npm run lint && npx jest src --silent
```

**flutter**
```bash
fvm flutter pub get >/dev/null && fvm flutter analyze --no-fatal-infos && fvm flutter test
```

## Steps

### 0a — Socket service robustness

```yaml
repo: nest
branch: fix/socket-service-robustness
mode: auto
depends: []
```

**Goal:** Stop the socket service from crashing, leaking or logging secrets. No behaviour change for clients.

**Prompt**
In `functions/src/socket/`:
1. `socket.service.ts`: the call to `initializeBigCache` (currently fire-and-forget, around the constructor/`onModuleInit`) must be awaited inside a try/catch that logs the error (message and stack, no document contents) and retries with exponential backoff (1 s doubling to 60 s, forever) instead of leaving an unhandled rejection. Add a guard so `Object.entries(user['userGroupsStatus'])` is skipped with a one-line log when the field is missing or not an object.
2. On socket disconnect, delete the socket's `instanceMap` entry after releasing listeners and subscriptions, instead of resetting it to empty maps. Export a `stats()` method on the service returning `{ sockets: number, listeners: number }` computed from `instanceMap`.
3. `functions/src/main.ts`: call `app.enableShutdownHooks()`. Implement `OnModuleDestroy` where the Redis client and the `user_groups` collection listener live so both are released (`quit()` / unsubscribe) on shutdown. Keep the `user_groups` listener's unsubscribe function instead of discarding it.
4. Logging: in `guards/websocket.guard.ts` never log the presented token; log `reason` (`missing-server-key`, `missing-token`, `mismatch`) and the socket id. In `cache.service.ts` log only `collectionName`, `before?.id`, `after?.id` on Redis events, not the documents. In `socket.service.ts` reduce per-emit logging to one line per emit (`event`, socket id, request id, item count). In the gateway's `afterInit`, attach an engine.io `connection_error` listener that logs `code`, `message`, request URL path and `user-agent`, never the query string.
5. Tests (`*.spec.ts` next to the files, Jest): failed `initializeBigCache` is caught and retried (use fake timers); disconnect deletes the `instanceMap` entry and `stats()` reflects it; guard mismatch log contains no token; `OnModuleDestroy` calls `quit` and the unsubscribe.
6. `BACKLOG.md`: tick the items this closes; fix the stale line references for the Redis password (`socket.module.ts` and `triggers/trips.ts`). `README.md` unchanged unless a behaviour described there changed.

**Done when**
- `grep -n "initializeBigCache" functions/src/socket/socket.service.ts` shows the call inside a try/catch or `.catch(`, and a spec asserts retry on failure.
- A spec asserts the `instanceMap` key is absent after disconnect.
- `functions/src/main.ts` contains `enableShutdownHooks()`; a spec asserts `quit` is called on module destroy.
- No `console.log` in `guards/websocket.guard.ts` or `socket/*.ts` prints a variable named `token`, `apiKey`, `before`, `after`, `user`, `doc` or `data` directly.
- `connection_error` appears in the gateway with a handler.

**Verify**
```bash
cd functions && npm ci --no-audit --no-fund >/dev/null && npx tsc --noEmit && npm run lint && npx jest src --silent
```

### 0b — Trigger Redis hardening and Node 22 image

```yaml
repo: nest
branch: fix/trigger-redis-node22
mode: auto
depends: []
```

**Goal:** `onWriteTripTrigger` never fails because of Redis, reuses one Redis connection per instance, and the Docker image matches the documented Node version.

**Prompt**
1. `functions/src/triggers/trips.ts`: replace the per-invocation `new Redis(...)` in `emitToRedis` with a module-level lazily created client that is reused across invocations and has an `error` event handler that logs `message` only. Wrap the publish in try/catch so a Redis failure is logged and the trigger continues to the `shareOrVisible` default write and the trip-match notification path. Keep the hardcoded connection values where they are for now (removal is a later step); do not print them.
2. `functions/Dockerfile`: base image `node:22-alpine` (both build and runtime stages if multi-stage). Leave `engines.node` in `functions/package.json` as the exact version `22` (Firebase rejects a range on deploy).
3. Tests: with a Redis client whose `publish` rejects, the trigger still performs the Firestore write and calls the notification function; the client is created once across two invocations.
4. `README.md`: note the Node 22 image. `BACKLOG.md`: tick "Cloud Run Node 18 → 22" and the trigger connection leak.

**Done when**
- `functions/Dockerfile` contains `node:22-alpine` and no `node:18`.
- A spec asserts the Firestore write and notification call happen when `publish` rejects.
- A spec asserts one client construction across two trigger invocations.

**Verify**
```bash
cd functions && npm ci --no-audit --no-fund >/dev/null && npx tsc --noEmit && npm run lint && npx jest src --silent
cd functions && grep -q "node:22-alpine" Dockerfile && ! grep -q "node:18" Dockerfile
```

### 0d — Trigger Redis error handler and userGroupsStatus guard

```yaml
repo: nest
branch: fix/socket-robustness-gaps
mode: auto
depends: [0a, 0b]
```

**Goal:** Close the two gaps left by the hand-made robustness PR (#17): the trips trigger's Redis client has no error listener, and the `userGroupsStatus` guard ignores non-object values and logs nothing.

**Prompt**
1. `functions/src/triggers/trips.ts`: the module-level Redis client is created without an `error` listener, so ioredis prints its own "Unhandled error event" with the full error. Attach an `error` handler when the client is created that logs `err.message` only (no stack, no connection options). Do not change the existing behaviour around it: one client per function instance, and on a failed publish the client is disconnected and dropped so the next write starts fresh.
2. `functions/src/socket/socket.service.ts`, in the `visible/users` user-doc snapshot where `userGroupsStatus` is read: when the field is missing, null or not a plain object (for example a string, a number or an array), treat it as no groups and log one line with the user id and the reason, never the document. A missing field keeps today's result (an empty list).
3. Tests: in the trips trigger spec, the client is created with an `error` listener, and emitting `error` on the fake client logs only the message and does not throw. In the socket service spec, a `userGroupsStatus` that is a string or an array yields an empty list and exactly one log line, and a missing field does the same.
4. `README.md`: add the new log lines to the runtime log table. `BACKLOG.md` unchanged unless an item covers these.

**Done when**
- The Redis client in `triggers/trips.ts` has an `error` listener that logs the message only, asserted by a spec.
- A spec asserts that a non-object `userGroupsStatus` gives an empty list and one log line.
- No other behaviour of the trigger or of `visible/users` changes (existing specs unchanged and green).

**Verify**
```bash
cd functions && npm ci --no-audit --no-fund >/dev/null && npx tsc --noEmit && npm run lint && npx jest src --silent
```

### 0c — Deploy robustness fixes to dev

```yaml
repo: nest
branch: none
mode: gated
depends: [0a, 0b, 0d]
```

**Goal:** Dev Cloud Run and dev Cloud Functions run the 0a/0b/0d code.

**Gate**
- [ ] In your working copy, check out tag `auto/socket/0d` (the head of `dev-auto` already holds later steps).
- [ ] From `functions/`, with the four gitignored files in place: `npm run deploy:run`.
- [ ] `npx firebase-tools@15 deploy --only functions:onWriteTripTrigger --project tumla2020`.

Evidence:
- Cloud Run shows a new revision serving 100%, with no error-level logs in the first 10 minutes.
- `firebase functions:list --project tumla2020` shows `onWriteTripTrigger` updated today.
- A trip created in the dev app appears in Trips on another signed-in client within a minute.

### 1a — Stress tool

```yaml
repo: nest
branch: feat/stress-tool
mode: auto
depends: [0a]
```

**Goal:** A script that opens N sockets as fixture users, measures time-to-first-emit and time-to-full for `visible/users` and `visible/trips`, and writes comparable JSON results.

**Prompt**
Create `tools/stress/` at the repo root (not under `functions/`): own `package.json` (Node 22, TypeScript via `tsx`, `socket.io-client`, `firebase-admin`), `tsconfig.json`, `.gitignore` with `service-account.json` and `results/*.local.json`. Model conventions on `../tumla_flutter/tools/qa_fixture/` (read it): `--project` required, refuse `tumla-prod` unless `--allow-prod`, `--dry-run` prints actions only, `QA_*` env for secrets.
1. `seed.ts` / `teardown.ts`: create or remove 200 users `qa-stress-001..200` (Firestore `users/{uid}` docs shaped like the app's user model, plus Firebase Auth users with password from `QA_STRESS_PASSWORD`), 4 user groups `qa-stress-group-1..4` with 50 members each, 3 trips per user; every document carries `isTestData: true` and `qaFixture: 'stress'`; a manifest at `qa_fixtures/stress` lists created ids; teardown deletes only what the manifest lists.
2. `run.ts`: flags `--url`, `--n` (10|50|200), `--hold` seconds (default 300), `--ramp` seconds (default 30), `--cold`, `--out`, `--allow-live`. Refuse any URL whose host does not start with the Cloud Run tag prefix `stress---` unless `--allow-live` is given. Do not read `functions/.env`: it does not exist in this clone. Per socket: connect websocket-only with `auth: { 'x-api-key': process.env.X_API_KEY }`, emit `visible/users` and `visible/trips` with `{ id: uuid, userId }`, record connect time, time to first `client-<event>-<id>`, time to full (payload contains all expected fixture ids for that user), emit count and bytes. During the hold, write one trip and one user doc with firebase-admin and record fan-out latency to every socket. Output JSON with p50/p95/max per metric, `n`, git SHA, URL, Cloud Run revision from the `x-cloud-run-revision` response header if present.
3. `metrics.ts`: given a result file, query Cloud Monitoring for its time window: Cloud Run `instance_count`, `cpu/utilizations`, `memory/utilizations`; Firestore `snapshot_listeners` and document reads; append under `server`. Skip with a warning if the Monitoring API is not reachable.
4. `compare.ts`: two result files → table of p50/p95 deltas.
5. Tests: a Jest config in `tools/stress`; unit tests for the result aggregation (percentiles), the expected-id computation per user, and `run.ts` against an in-process socket.io server that replays recorded payloads (no network).
6. `tools/stress/README.md`: setup, seeding, deploying a `--tag stress --no-traffic` revision (commands only, not run), running N=10/50/200 cold and warm, metrics, compare, teardown. Root `README.md`: one line pointing to it. `BACKLOG.md`: tick the stress-tool item.

**Done when**
- `tools/stress/{seed,teardown,run,metrics,compare}.ts` exist with the flags above (`--help` lists them).
- `run.ts` exits non-zero on a live URL without `--allow-live` (covered by a test).
- Unit tests pass offline (no network, no credentials).

**Verify**
```bash
cd tools/stress && npm ci --no-audit --no-fund >/dev/null && npx tsc --noEmit && npx jest --silent
cd tools/stress && npx tsx run.ts --help | grep -q -- "--allow-live"
```

### 1b — Seed fixture, deploy stress revision, record baseline

```yaml
repo: nest
branch: none
mode: gated
depends: [0c, 1a]
```

**Goal:** Baseline numbers for today's cache-based server, committed under `tools/stress/results/`.

**Gate**
- [ ] In `tools/stress`: `npm run seed -- --project tumla2020`.
- [ ] Build the server from tag `auto/socket/0d` (not the head of `dev-auto`) and deploy it as `gcloud run deploy tumlanestjs --tag stress --no-traffic ...` (commands in `tools/stress/README.md`).
- [ ] Run `run.ts` with `--n 10` and `--n 50` warm, then `--n 200 --cold` right after a fresh revision.
- [ ] Run `metrics.ts` on each result.
- [ ] Commit the three files as `results/baseline-<sha>-<n>.json` on a branch and merge to `dev-auto`.

Evidence:
- The three files exist on `dev-auto`, each with `server` metrics filled.
- `compare.ts` runs on any two of them.

### 1c — Stress tool: fix the Firestore reads metric

```yaml
repo: nest
branch: fix/stress-firestore-reads
mode: auto
depends: [1a]
```

**Goal:** `metrics.ts` records Firestore document reads. Today that one query fails with HTTP 400, so the baseline files have no read count, and reads are the main cost difference between the cache and the listeners.

**Prompt**
In `tools/stress` (`lib/monitoring.ts`): the Cloud Monitoring query for `firestore.googleapis.com/document/read_count` is answered with HTTP 400 "The supplied filter does not specify a valid combination of metric and monitored resource descriptors". The other queries in the same file work, including the Firestore snapshot-listeners one.
1. Find the monitored resource type that this metric is actually published for. You have no cloud credentials in this session, so look it up in Google Cloud's published metrics list or documentation; do not guess. Fix the filter. If the metric cannot be queried for this project type, use the closest documented Firestore read metric instead and say which one in the PR note.
2. Leave the other metrics and the output shape unchanged: the result still has `firestoreDocumentReads` with a total and its per-minute series.
3. Tests (offline, fake fetch): the document-reads request uses the corrected filter; a 400 from the API still produces a warning and a `{ error }` entry without failing the script.
4. `tools/stress/README.md`: update the metrics section if the metric or its meaning changed.

**Done when**
- The document-reads query uses a metric and resource type pair that Google documents as valid, named in the PR note with its source.
- Specs assert the corrected filter and the unchanged handling of an API error.

**Verify**
```bash
cd tools/stress && npm ci --no-audit --no-fund >/dev/null && npx tsc --noEmit && npx jest --silent
```

### 1d — Stress tool: user fan-out through an allowlisted field

```yaml
repo: nest
branch: fix/stress-user-fanout
mode: auto
depends: [1a, 2d]
```

**Goal:** The stress tool measures user fan-out again. Since 2d the server sends only the fields in `USER_PUBLIC_FIELDS`, so the tool's marker field never reaches the sockets and every run reports "fan-out user 0/N" although the server does send the update.

**Prompt**
In `tools/stress`: during the hold the tool writes a fresh `stressNonce` to `users/qa-stress-001` and each socket looks for that nonce in a `visible/users` payload. Read `functions/src/socket/specs/user-fields.ts` for the list of fields the server sends.
1. Carry the nonce in a field that is in `USER_PUBLIC_FIELDS` and harmless on a fixture user (for example a suffix on `lastName`), and detect arrival by that field's value in the payload. Keep writing `stressNonce` as well, so results from servers older than 2d stay comparable.
2. The trip fan-out is unchanged.
3. Tests (offline): against a replay server that strips every field outside the allowlist, the user fan-out is still detected on every expected socket; against one that sends the full document, it is detected as before.
4. `tools/stress/README.md`: update the description of `fanoutUserMs`.

**Done when**
- A spec asserts user fan-out is detected when the server sends only allowlisted fields.
- The seed still produces the same fixture documents (the changed field is restored or overwritten predictably by the next run; say which in the README).

**Verify**
```bash
cd tools/stress && npm ci --no-audit --no-fund >/dev/null && npx tsc --noEmit && npx jest --silent
```

### 2a — Verify Firebase ID token at socket connection

```yaml
repo: nest
branch: feat/socket-id-token
mode: auto
depends: [0a]
```

**Goal:** The socket learns who the user is from a verified Firebase ID token; services use that uid instead of the payload's `userId`. Key-only clients keep working until a flag flips.

**Prompt**
1. Connection auth: in the gateway (`handleConnection` or an adapter-level middleware), read `handshake.auth.idToken` (fallback: `Authorization: Bearer` header). If present, verify with `admin.auth().verifyIdToken(token, true)`; on success set `socket.data.uid = decoded.uid`; on failure disconnect with reason `invalid-id-token` (log reason and socket id only). If absent and env `SOCKET_REQUIRE_ID_TOKEN` is `"true"`, disconnect with reason `missing-id-token`; otherwise allow and log `key-only connection` once per socket. Keep the existing `x-api-key` guard as-is (both are required when both are configured).
2. `socket.service.ts`: for `visible/users` and `visible/trips`, if `socket.data.uid` is set, use it and ignore payload `userId`; if the payload `userId` differs, log `userId mismatch` (ids only) and still use the token uid. When no uid is set (key-only), use payload `userId` as today.
3. Read `SOCKET_REQUIRE_ID_TOKEN` through the existing env/config pattern; default false. Document it in `README.md` (env table) with the rollout: false → deploy clients → true.
4. Tests: valid token sets `socket.data.uid` and overrides payload `userId`; invalid token disconnects with `invalid-id-token`; missing token with flag true disconnects with `missing-id-token`; missing token with flag false proceeds with payload `userId`. Mock `admin.auth().verifyIdToken`.
5. `BACKLOG.md`: tick "socket auth: userId from client"; add "flip SOCKET_REQUIRE_ID_TOKEN=true after client rollout (gated)".

**Done when**
- Gateway reads `handshake.auth.idToken` and calls `verifyIdToken`.
- Services derive the uid from `socket.data.uid` when present (spec asserts the payload `userId` is ignored).
- `SOCKET_REQUIRE_ID_TOKEN` is read and documented in `README.md`.

**Verify**
```bash
cd functions && npm ci --no-audit --no-fund >/dev/null && npx tsc --noEmit && npm run lint && npx jest src --silent
cd functions && grep -q "verifyIdToken" src/socket/socket.gateway.ts && grep -q "SOCKET_REQUIRE_ID_TOKEN" ../README.md
```

### 2b — Flutter sends the ID token on the socket handshake

```yaml
repo: flutter
branch: feat/socket-id-token
mode: auto
depends: [2a]
```

**Goal:** The app sends its Firebase ID token in the socket handshake and reconnects with a fresh token when it changes or the server rejects it.

**Prompt**
In `lib/infrastructure/core/socket_io.dart` (class `FirebaseSocketIO`): before connecting, obtain `FirebaseAuth.instance.currentUser?.getIdToken()` and put it in the socket.io `auth` map as `idToken` alongside the existing `x-api-key`. Listen to `FirebaseAuth.instance.idTokenChanges()`; when the token changes while connected, update `auth` and reconnect (disconnect + connect) so live requests are replayed by the existing reconnect logic. On a server disconnect whose reason is `invalid-id-token` or `missing-id-token`, fetch a fresh token with `getIdToken(true)` and reconnect once; if it fails again, log via the dev log and stop. Signed-out: connect with no `idToken`, as today. Keep the `x-api-key`. Tests in `test/infrastructure/core/socket_io_test.dart` (extend the existing fake socket/auth seams; add seams if missing): token present in `auth` when signed in; absent when signed out; token change triggers one reconnect; `invalid-id-token` disconnect triggers one forced refresh and reconnect. `docs/MIGRATION_NOTES.md`: short "Socket ID token" section. `docs/BACKEND_SETUP.md`: note the server flag `SOCKET_REQUIRE_ID_TOKEN`.

**Done when**
- `socket_io.dart` includes `idToken` in the socket.io `auth` map from `getIdToken()`.
- Specs cover: token in auth when signed in, absent when signed out, reconnect on token change, refresh-and-reconnect on `invalid-id-token`.

**Verify**
```bash
fvm flutter pub get >/dev/null && fvm flutter analyze --no-fatal-infos && fvm flutter test test/infrastructure/core
fvm flutter test
```

### 2c — SocketSubscriptions primitive

```yaml
repo: nest
branch: feat/socket-subscriptions
mode: auto
depends: [0a]
```

**Goal:** A reusable, tested primitive that attaches a set of Firestore queries to a socket request, re-derives the query set when dependency documents change, merges results, emits, and tears down on disconnect. Not wired to any event yet.

**Prompt**
Add `functions/src/socket/subscriptions/` with:
- `stream-spec.ts`: `interface StreamSpec<P, T> { event: string; dependencies(ctx: { uid: string }, p: P): DocumentReference[]; queries(deps: DocumentSnapshot[], ctx, p): Record<string, Query>; project(docsByQuery: Record<string, DocumentData[]>): T[]; emitWhen?: 'all-ready' | 'each' }` (default `'all-ready'`).
- `socket-subscriptions.ts`: `class SocketSubscriptions { open(socket, requestId, spec, params): void; close(socket, requestId, event): void; closeAll(socket): void; stats(): { sockets: number; listeners: number } }`. `open` listens to the dependencies with `resilientSnapshot` (reuse `socket/resilient-snapshot.ts`), computes the keyed query set, and attaches a `resilientSnapshot` per key; on a dependency change it diffs keys and only attaches added / releases removed queries; on any query result it calls `project` over the latest docs of all keys and emits `client-<event>-<requestId>` on the socket (under `'all-ready'` only after every key has delivered once). A second `open` with the same `(socket, requestId, event)` replaces the first. `closeAll` releases everything and deletes the socket's entry.
- Tests: use the fake-source approach from `resilient-snapshot.spec.ts`. Cover: dependency change adds/removes only the changed keys; `'all-ready'` suppresses partial emits; `'each'` emits per result; replace on duplicate open; `closeAll` leaves `stats()` at zero; errors from `project` are logged and do not break the subscription.
No change to the gateway or services in this step. `README.md`: a short "Socket subscriptions" section describing the primitive.

**Done when**
- `functions/src/socket/subscriptions/{stream-spec,socket-subscriptions}.ts` exist with the interface above.
- Specs cover the six behaviours listed.
- No diff in `socket.gateway.ts` or `socket.service.ts`.

**Verify**
```bash
cd functions && npm ci --no-audit --no-fund >/dev/null && npx tsc --noEmit && npm run lint && npx jest src/socket/subscriptions --silent && npx jest src --silent
cd functions && git diff --quiet origin/dev-auto -- src/socket/socket.gateway.ts src/socket/socket.service.ts
```

### 2d — visible/users on the primitive, with a field allowlist

```yaml
repo: nest
branch: feat/visible-users-spec
mode: review
depends: [2a, 2c]
```

**Goal:** Directory is served by a `StreamSpec`, emits only the fields the app reads, and no longer emits an empty list on every user-doc snapshot.

**Prompt**
1. Determine the user fields the Flutter app actually reads for directory rows: read `../tumla_flutter/lib/infrastructure/user/` DTOs (`fromJson`) and any directory/contact widgets that read user maps. Write the list to `functions/src/socket/specs/user-fields.ts` as `USER_PUBLIC_FIELDS` with a comment naming the Flutter files it was derived from. It must exclude `email`, `phone`, `phoneNumber`, `telegramToken` and any token/credential field; if the app reads `email` for display, include it and say so in the PR.
2. `functions/src/socket/specs/visible-users.spec-def.ts`: a `StreamSpec` with dependency `users/{uid}`, one query per approved group (same query as today's `socket.service.ts` `visible/users` path), `project` = unique by id, each doc reduced to `USER_PUBLIC_FIELDS`, `emitWhen: 'all-ready'`.
3. Gateway: route `visible/users` to `SocketSubscriptions.open` with the uid from `socket.data.uid` or, when absent, payload `userId` (keep 2a's rule). Remove the old `visible/users` implementation from `socket.service.ts`. Disconnects are handled today by `socket.on('disconnect')` inside `socket.service.ts`, not by the gateway: call `SocketSubscriptions.closeAll(socket)` from that handler, exactly once per socket.
4. Tests: payload contains only allowlisted fields (fixture docs with `email` and `telegramToken` must not appear); no empty emit precedes the first full emit; group change adds a query without re-emitting empty; disconnect zeroes `stats()`.
5. `README.md`: document the allowlist file and the no-empty-emit change. `BACKLOG.md`: tick "visible/users emits [] on each user snapshot" and "directory payload leaks email/phone".

**Done when**
- `USER_PUBLIC_FIELDS` exists and contains none of `email|phone|phoneNumber|telegramToken` (unless the PR body justifies `email`).
- `socket.service.ts` no longer implements `visible/users`; the gateway opens a `StreamSpec`.
- Specs assert allowlist filtering and no empty first emit.

**Verify**
```bash
cd functions && npm ci --no-audit --no-fund >/dev/null && npx tsc --noEmit && npm run lint && npx jest src --silent
cd functions && ! grep -nE "telegramToken|phoneNumber" src/socket/specs/user-fields.ts
```

### 2f — Stress tool connects with an ID token

```yaml
repo: nest
branch: feat/stress-id-token
mode: auto
depends: [1a, 2a]
```

**Goal:** The stress tool can connect as each fixture user with a Firebase ID token, so it keeps working after `SOCKET_REQUIRE_ID_TOKEN=true`.

**Prompt**
In `tools/stress/`:
1. `run.ts`: add flag `--auth token|key` (default `token`). With `token`, get an ID token per fixture user before the ramp starts (token time must not count in connect time): mint a custom token with firebase-admin `createCustomToken(uid)` and exchange it at the Identity Toolkit `accounts:signInWithCustomToken` REST endpoint using the web API key from env `QA_FIREBASE_WEB_API_KEY`; send it as `auth.idToken` alongside `x-api-key`. Exit non-zero with a clear message if the env var is missing. With `key`, behave as in 1a (no `idToken`). Record the auth mode in the result JSON; `compare.ts` prints a warning when the two files differ in auth mode.
2. Put token fetching behind a small injectable function so tests run offline.
3. Tests (no network): with `--auth token` the in-process server sees `handshake.auth.idToken` on every socket; with `--auth key` it sees none; a missing `QA_FIREBASE_WEB_API_KEY` exits non-zero.
4. `tools/stress/README.md`: document `--auth` and the env var name, never its value.

**Done when**
- `run.ts --help` lists `--auth`.
- Specs assert `idToken` is present in token mode and absent in key mode.
- The result JSON carries the auth mode.

**Verify**
```bash
cd tools/stress && npm ci --no-audit --no-fund >/dev/null && npx tsc --noEmit && npx jest --silent
cd tools/stress && npx tsx run.ts --help | grep -q -- "--auth"
```

### 2g — Keep email and phone in the directory payload

```yaml
repo: nest
branch: feat/directory-contact-fields
mode: auto
depends: [2d]
```

**Goal:** The directory keeps sending `email` and `phone`, which the app shows on the yearbook section-profile tile and uses in directory search. Removing contact details from the directory is a separate product decision (see Decisions).

**Prompt**
1. `functions/src/socket/specs/user-fields.ts`: add `email` and `phone` to `USER_PUBLIC_FIELDS`. Update the file comment: both are kept on purpose because the Flutter app reads them from directory rows (the yearbook section-profile tile subtitle, and the search in the filtered-visible-users blocs). Everything else stays excluded: `phoneNumber`, `telegramToken`, FCM tokens and any other token or credential field.
2. Tests in `functions/src/socket/specs/visible-users.spec-def.spec.ts`: emitted rows carry `email` and `phone` when the user doc has them; token fields still never appear; update the assertions that compare rows with the allowlist.
3. `README.md` (the visible/users sub-section): say that the directory sends email and phone to members of the requester's approved groups, by decision. `BACKLOG.md`: reword the "directory payload leaks email/phone" entry (tokens are no longer sent; email and phone are kept by decision) and add an item "Decide whether the directory should stop sending email and phone (needs a Flutter change to the yearbook tile and the directory search)".

**Done when**
- `USER_PUBLIC_FIELDS` contains `email` and `phone`, and none of `phoneNumber`, `telegramToken` or any token field.
- A spec asserts that `email` and `phone` are present in emitted rows and that token fields are absent.
- Nothing else about `visible/users` changes.

**Verify**
```bash
cd functions && npm ci --no-audit --no-fund >/dev/null && npx tsc --noEmit && npm run lint && npx jest src --silent
cd functions && ! grep -nE "telegramToken|phoneNumber" src/socket/specs/user-fields.ts
```

### 2e — Deploy auth + Directory, verify on devices, then require tokens

```yaml
repo: nest
branch: none
mode: gated
depends: [0c, 2b, 2d, 2f, 2g]
```

**Goal:** Dev server runs 2a/2d/2g; dev web and Android builds with 2b connect with ID tokens; then `SOCKET_REQUIRE_ID_TOKEN=true`.

**Gate**
In order:
- [ ] If 2d was merged without review, read its entry in the report first.
- [ ] Check out tag `auto/socket/2g` and run `npm run deploy:run`.
- [ ] Open the dev web app and a Play internal build that include 2b. Directory loads, and the yearbook section-profile tile still shows email or phone.
- [ ] Sign out and in again. Directory reloads.
- [ ] Wait for one token refresh (≈1 h, or force it). Directory still updates.
- [ ] Run `tools/stress/run.ts --n 10 --allow-live` against the live tag. Fixture users still get payloads.
- [ ] `gcloud run services update tumlanestjs --region us-central1 --update-env-vars SOCKET_REQUIRE_ID_TOKEN=true`.
- [ ] Connect a key-only client (`run.ts --auth key`, or an older build). It is disconnected.
- [ ] Note the revision names in `BACKLOG.md` (commit on a branch, merge to `dev-auto`).

Evidence:
- Before the flag: Cloud Run logs show no `key-only connection` lines for your sessions and no `invalid-id-token`.
- After the flag: the key-only client shows `missing-id-token` in the logs.

### 2h — One socket connection per sign-in

```yaml
repo: flutter
branch: fix/socket-single-connect
mode: auto
depends: [2b]
```

**Goal:** Signing in opens one socket connection, not two. Server logs from 2026-12-18 show that on every sign-in the app connects with a valid token, drops that connection about half a second later and connects again about three seconds after that, so Directory and Trips arrive about three seconds late.

**Prompt**
In `lib/infrastructure/core/socket_io.dart` (class `FirebaseSocketIO`), step 2b made the socket reconnect when `FirebaseAuth.instance.idTokenChanges()` emits. First find why a sign-in produces connect, disconnect, connect: the likely cause is that an `idTokenChanges` emission right after sign-in is treated as a change although the open connection already carries that user's current token. Then:
1. Remember what the current connection was opened with (the uid and the token). On an `idTokenChanges` emission, reconnect only when the signed-in user changed or the token differs from the one in use. An emission carrying the token already in use does nothing.
2. Signing in from a signed-out state results in exactly one connection, and it carries the token. This must also hold when the earlier signed-out connection was refused by the server with `missing-id-token` (the dev server now requires tokens). No fixed delay before connecting.
3. A refreshed token for the same user still reconnects once, as in 2b. The `invalid-id-token` and `missing-id-token` handling from 2b is unchanged, and so is the signed-out behaviour.
4. Tests in `test/infrastructure/core/socket_io_test.dart`: sign-in from signed-out gives exactly one connect, with the token; a repeated emission of the same token gives no reconnect; a refreshed token for the same user gives exactly one reconnect; sign-in after a `missing-id-token` refusal gives exactly one connect with the token.
5. `docs/MIGRATION_NOTES.md`: one paragraph in the "Socket ID token" section.

**Done when**
- The four cases above are asserted by specs that count connect calls.
- The 2b specs still pass unchanged, apart from ones that asserted the double connect.

**Verify**
```bash
fvm flutter pub get >/dev/null && fvm flutter analyze --no-fatal-infos && fvm flutter test test/infrastructure/core
fvm flutter test
```

### 3a — visible/trips on the primitive behind TRIPS_SOURCE, with shadow mode

```yaml
repo: nest
branch: feat/trips-listeners
mode: auto
depends: [2d]
```

**Goal:** Trips can be served from per-socket Firestore listeners with today's visibility semantics; a shadow mode compares the new result with the cache result and logs differences. Default stays on the cache.

**Prompt**
1. `functions/src/socket/specs/visible-trips.spec-def.ts`: dependencies `users/{uid}` and, derived from its approved `userGroupsStatus`, each `user_groups/{gid}` doc; queries: own trips (`trips where userId == uid`) plus, for the union of member uids across approved groups, `trips where userId in <chunk>` with chunks of at most 30 (one key per chunk; de-duplicate uids across groups first). `project` = unique by trip id, same fields as the cache path emits today (no allowlist change in this step). Do not filter on `shareOrVisible` (today's semantics).
2. Env `TRIPS_SOURCE` = `cache` (default) | `shadow` | `firestore`, read through the existing config pattern; optional `TRIPS_SHADOW_UIDS` comma list to limit shadow to some uids.
   - `cache`: today's path, unchanged.
   - `firestore`: gateway opens the trips `StreamSpec`; the cache path is not used for this request.
   - `shadow`: today's path emits as usual; the `StreamSpec` also runs for the same request (if uid is in `TRIPS_SHADOW_UIDS` or the list is empty); the cache path emits twice per change (own trips first, then the full list), so compare against its latest emit: 2 s after the last emit from either side, compare id sets and per-id `updatedAt`; log one structured line `trips-shadow-diff` with `uid`, `onlyInCache: n`, `onlyInFirestore: n`, `updatedAtMismatch: n`, and up to 10 example ids; increment an in-memory counter exposed by `SocketSubscriptions.stats()`.
3. Per-request keying: on the StreamSpec side (`firestore` and `shadow`), subscriptions are keyed by `(socket, requestId)` through `SocketSubscriptions`, so a second `visible/trips` with a different id on the same socket does not stop the first. The cache path keys its cache subscriptions per socket today (a second request replaces the first); leave that as it is.
4. Tests: chunking at 30 with de-duplicated uids; own trips included; `TRIPS_SOURCE=firestore` never touches `CacheService`; `shadow` emits the cache result and logs a diff line with correct counts for a constructed mismatch; `cache` path unchanged (existing tests pass).
5. `README.md`: document `TRIPS_SOURCE`, `TRIPS_SHADOW_UIDS`, the rollout (cache → shadow → firestore) and how to read `trips-shadow-diff`. `BACKLOG.md`: note the deferred `shareOrVisible` decision.

**Done when**
- `visible-trips.spec-def.ts` exists; chunk size 30 is asserted by a spec.
- `TRIPS_SOURCE` with the three values is read; a spec asserts `firestore` mode does not call `CacheService`.
- A spec asserts the `trips-shadow-diff` line counts.
- With no env set, behaviour equals today's (existing trips tests unchanged and green).

**Verify**
```bash
cd functions && npm ci --no-audit --no-fund >/dev/null && npx tsc --noEmit && npm run lint && npx jest src --silent
cd functions && grep -q "TRIPS_SOURCE" ../README.md && grep -q "trips-shadow-diff" src/socket/specs/visible-trips.spec-def.ts
```

### 3c — Send a user's own trips first

```yaml
repo: nest
branch: feat/trips-own-first
mode: auto
depends: [3a]
```

**Goal:** On the listener path the first trips reach the client in about a second again. Measured at the cutover (2026-12-19): the listener path sends nothing until every query has answered, about 2.5 s on a warm server, where the cache path sent the user's own trips after 0.4 to 0.9 s and the full list afterwards.

**Prompt**
In `functions/src/socket/specs/visible-trips.spec-def.ts` and, if needed, the `SocketSubscriptions` primitive in `functions/src/socket/subscriptions/`:
1. For `visible/trips`, emit as soon as the own-trips query has answered, with the user's own trips only, and emit the full list once every query has answered. After that, emit on every change as today. At most one partial emit before the full one, also for users whose groups need several `in` chunks.
2. A user with no approved group gets one emit (own trips). Never emit an empty list before the own-trips query has answered.
3. `visible/users` keeps `emitWhen: 'all-ready'` and its behaviour does not change. If you extend `StreamSpec` to express "emit early when these keys are ready", keep the existing options working and document the new one.
4. Shadow mode still compares the latest view of each side; adjust it only if the extra emit changes what "latest" means.
5. Tests: own trips are emitted before the group queries answer; the full list follows when all have answered; no second partial emit with several chunks; `visible/users` specs unchanged and green.
6. `README.md`: update the visible/trips description in the socket subscriptions section.

**Done when**
- A spec asserts the order: own trips first, then the full list, with at most one partial emit.
- The `visible/users` specs are unchanged.

**Verify**
```bash
cd functions && npm ci --no-audit --no-fund >/dev/null && npx tsc --noEmit && npm run lint && npx jest src --silent
```

### 3b — Shadow run on dev

```yaml
repo: nest
branch: none
mode: gated
depends: [2e, 3a]
```

**Goal:** Evidence that the listener path returns the same trips as the cache for real dev traffic.

**Gate**
- [ ] Deploy from tag `auto/socket/3a`, then `gcloud run services update-traffic tumlanestjs --region us-central1 --to-latest` (the no-traffic stress deploy in 1b stopped new revisions from receiving traffic).
- [ ] Set `TRIPS_SOURCE=shadow` and leave `TRIPS_SHADOW_UIDS` empty, so shadow runs for every user.
- [ ] Run the stress tool against the live URL with `--allow-live`, with `--n 50` and `--n 200`, so the fixture users request trips in shadow mode.
- [ ] Use the app yourself for a day or two: open Trips, create/edit/delete a trip, join/leave a group.
- [ ] Record the query and the result in `BACKLOG.md`.

Evidence:
- Cloud Logging query `jsonPayload.event="trips-shadow-diff"` shows zero lines with non-zero counts, or
- each non-zero case is explained and fixed by a follow-up auto step (add it as 3c if needed).

### 4a — Cutover and post-change stress run

```yaml
repo: nest
branch: none
mode: gated
depends: [1b, 1c, 1d, 2f, 3b]
```

**Goal:** Trips served from Firestore listeners for everyone; measured against the baseline.

**Gate**
- [ ] Set `TRIPS_SOURCE=firestore` on the live service.
- [ ] Deploy the same image as the `stress` tag.
- [ ] Run `run.ts` with `--n 10`, `--n 50` and `--n 200 --cold`; run `metrics.ts` on each.
- [ ] Re-run `metrics.ts` on the three baseline files, so they get the Firestore reads that 1c fixed.
- [ ] Run `compare.ts` against the baseline files.
- [ ] Merge the result files `results/firestore-<sha>-<n>.json` to `dev-auto`.

Evidence:
- Time-to-first-emit for trips on the cold run with 200 users is under 5 s at p95 (baseline measured 2026-12-19: 21.9 s to the first emit and 23.8 s to the full list at p95).
- No error-level Cloud Run logs for 24 h.
- The dev app's Trips tab shows the same trips as before for your account.

Rollback until 5a merges: `TRIPS_SOURCE=cache`.

### 5a — Remove the trips cache, Redis and the trigger publish

```yaml
repo: nest
branch: chore/remove-redis
mode: review
depends: [4a, 3c]
```

**Goal:** Delete the cache path, the Redis dependency and the publish from the trigger. `TRIPS_SOURCE` is gone; trips are always served by the `StreamSpec`.

**Prompt**
1. Delete `functions/src/socket/cache.service.ts`, the `REDIS` provider in `socket/socket.module.ts`, every `ioredis` import, `emitToRedis` and its call in `functions/src/triggers/trips.ts` (keep the `shareOrVisible` default write and the trip-match notification path), the `redis` service in `functions/docker-compose.yml`, the "Install Redis" step in `functions/Server Setup.md`, and `ioredis` from `functions/package.json` (`npm uninstall ioredis`). Remove `TRIPS_SOURCE`, `TRIPS_SHADOW_UIDS` and the shadow comparison code; the gateway always opens the trips `StreamSpec`. Also delete what exists only for the cache in `socket.service.ts`: `loadBigCache`, `bigCacheRetryTimer`, the `destroyed` flag, the `BIG_CACHE_RETRY_*` exports and the cache-only parts of `onModuleDestroy`, with their specs; and the `jest.mock('ioredis')` in `triggers/trips.spec.ts`.
2. Keep the `user_groups` collection listener only if something other than the removed cache used it; otherwise remove it and its shutdown handling.
3. Tests: delete cache/shadow specs; the trips spec, trigger spec and module boot spec pass; a spec asserts `onWriteTripTrigger` performs its Firestore write and notification call with no Redis module loaded (`jest.mock('ioredis')` must not be needed anywhere).
4. `README.md`: remove Redis from setup, env and architecture sections, and the trips-cache and Redis rows from the runtime log table; `BACKLOG.md`: remove the items this makes moot (double `visible/trips` emit, ioredis retry budget), tick Redis password, cache cold start, stale cache, trigger coupling; add "Retire the Redis Cloud database (gated)".

**Done when**
- `grep -rn "ioredis\|event_channel\|TRIPS_SOURCE" functions/src functions/package.json` returns nothing.
- `functions/src/socket/cache.service.ts` does not exist.
- All specs pass without any `ioredis` mock.

**Verify**
```bash
cd functions && npm ci --no-audit --no-fund >/dev/null && npx tsc --noEmit && npm run lint && npx jest src --silent
cd functions && ! grep -rnE "ioredis|event_channel|TRIPS_SOURCE" src package.json && [ ! -f src/socket/cache.service.ts ]
```

### 5b — Deploy removal and retire Redis Cloud

```yaml
repo: nest
branch: none
mode: gated
depends: [4a, 5a]
```

**Goal:** Dev runs without Redis; the Redis Cloud database is deleted.

**Gate**
- [ ] Check out tag `auto/socket/5a` and run `npm run deploy:run`.
- [ ] `firebase deploy --only functions:onWriteTripTrigger --project tumla2020`.
- [ ] Create and edit a trip in the dev app. It appears and updates in Trips on a second client.
- [ ] Run the stress tool against the live URL with `--allow-live --n 200 --cold --ramp 60 --hold 600`, then `metrics.ts` on the result and `compare.ts` against the 4a cold result.
- [ ] Wait 24 h with no error-level logs.
- [ ] Delete the database in the Redis Cloud console.
- [ ] Tick the Redis items in `BACKLOG.md` with the date.

Evidence:
- Cloud Run env has no Redis variables.
- The Redis Cloud console shows no database.
- The 200-user cold run shows no `heap out of memory` or `signal 6` line, memory utilisation below the 0.6 measured at 4a, and trips first emit under 5 s at p95.

### 6a — Skeleton loading on the trips list

```yaml
repo: flutter
branch: feat/trips-skeleton-loading
mode: review
depends: []
```

**Goal:** While the trips (location) list is waiting for its first data it shows a skeleton placeholder, the same way the Directory list already does. Today it shows nothing, which is more noticeable now that trips take two to three seconds to arrive.

**Prompt**
1. Find how the Directory screen shows its skeleton loading state: the widget, the package if one is used, and the bloc or state that decides when it is shown. Reuse that approach and those building blocks; do not add a new package if the existing one can do it.
2. Apply it to the trips list (the screen the app calls Trips; the code may name it locations): show skeleton rows shaped like the real trip rows from the moment the screen opens until the first `visible/trips` payload has arrived. An empty result after loading shows the existing empty state, not the skeleton. A later update must not bring the skeleton back.
3. Keep it working on web and mobile; check `kIsWeb` before any `Platform.isX`.
4. Tests: a widget test for the trips list in the loading state (skeleton visible), with data (rows, no skeleton) and empty (empty state, no skeleton).
5. `docs/MIGRATION_NOTES.md` or the relevant doc: one line. In the PR note, name the Directory files the approach was copied from and say where the trips loading state is decided.

**Done when**
- The trips list has a loading state that renders a skeleton, covered by a widget test for the three states.
- No new dependency unless the PR note explains why the Directory approach could not be reused.

**Verify**
```bash
fvm flutter pub get >/dev/null && fvm flutter analyze --no-fatal-infos && fvm flutter test
```

### 6b — Trips list: skeleton until the first server answer

```yaml
repo: flutter
branch: fix/trips-skeleton-before-first-answer
mode: review
depends: [6a]
```

**Goal:** While the trips list is waiting for its first answer from the server it shows the skeleton, not "No trips found". Observed on the web build on 2026-12-19: on opening the Location tab the list shows "No trips found" for about two seconds and then fills in; when the socket cannot connect at all it never shows the skeleton. The Directory list shows its skeleton in both cases.

**Prompt**
Step 6a found that `lib/presentation/trip/trips_overview/widgets/trip_list_view.dart` renders a skeleton in `TripFilteredState.loadInProgress`, and concluded the behaviour was already correct. In the running app it is not, so the list leaves `loadInProgress` too early.
1. Find the real cause before changing anything. The likely one: `TripsWatcherBloc` reports `loadSuccess` for the cached list from `watchAllCachedFirst` even when the cache is empty (always the case on a fresh web session), and `TripFilteredBloc` (`lib/application/trip/trips_filtered/trip_filtered_bloc.dart`) then shows an empty result as "No trips found". Reproduce it in a test that uses the real blocs over a fake repository emitting an empty cached list followed by a server list. Say in the PR note why the existing page test "skeleton on a cold cache" did not catch it.
2. Fix it so that an empty cached list does not count as loaded: the list stays in the loading state (skeleton) until the first answer from the server has arrived. A non-empty cached list is still shown at once, without a skeleton. An empty answer from the server shows "No trips found". If the server never answers, the skeleton stays. Look at how the Directory list decides the same thing and follow it where it fits.
3. A later update must not bring the skeleton back, as in 6a.
4. Tests with the real blocs over a fake repository: empty cache then server list (skeleton, then rows, and "No trips found" never appears); empty cache then empty server answer (skeleton, then "No trips found"); non-empty cache (rows at once, no skeleton); no server answer (skeleton stays). Keep the 6a widget test passing.
5. `docs/MIGRATION_NOTES.md`: add a dated section that corrects the 6a note.

**Done when**
- Specs with the real blocs assert the four cases above, including that "No trips found" is not shown before the first server answer.
- The PR note names the cause and the file and line where the loading state was left too early.

**Verify**
```bash
fvm flutter pub get >/dev/null && fvm flutter analyze --no-fatal-infos && fvm flutter test
```

### 6c — Make the trips skeleton visible

```yaml
repo: flutter
branch: fix/skeleton-image-card-width
mode: auto
depends: [6b]
```

**Goal:** The grey placeholder cards on the trips list are actually drawn. Since they were added (PR #55) each one has been laid out 0 px wide and 120 px high, so nothing is painted; the tests only checked that the widgets exist.

**Prompt**
In `lib/presentation/core/skeleton.dart`: the `imageCard` preset is `SkeletonBox(height: 120, radius: 8)` with no width (around lines 220-223). `SkeletonList` puts its rows in a `Column` with the default `crossAxisAlignment` (around line 253), so each row gets a loose width, and a `DecoratedBox` without a child then sizes itself to zero width. `listTile` and `textBlock` are unaffected because their shapes get a width another way.
1. Give the `imageCard` box the full available width (`width: double.infinity`). Do not change the `Column`'s alignment, which would alter how the other presets are laid out.
2. The doc comment on `SkeletonBox` says a null width fills the available width, which is not true under loose constraints. Correct the comment, or make null behave as documented if that leaves `listTile` and `textBlock` pixel-identical.
3. Search `lib/` for other `SkeletonBox` uses with a null width that sit under loose width constraints, fix them the same way and list them in the PR note.
4. Tests that check geometry, not only presence: in `test/presentation/core/skeleton_test.dart`, for every preset laid out inside a `SingleChildScrollView` at a fixed surface width, every skeleton shape has a width and a height greater than zero, and the `imageCard` box is as wide as the available width minus the list padding. In `test/presentation/trip/trip_list_view_test.dart` and `test/presentation/trip/trips_overview_page_test.dart`, the loading-state assertions also check that the skeleton rows have a non-zero size (`tester.getSize`).
5. `docs/MIGRATION_NOTES.md`: a dated section saying the trips skeleton was never visible before this step and why.

**Done when**
- A spec fails on the old code because the `imageCard` box is 0 px wide, and passes with the fix.
- Every preset has a spec asserting non-zero size for each of its shapes.

**Verify**
```bash
fvm flutter pub get >/dev/null && fvm flutter analyze --no-fatal-infos && fvm flutter test
```

## Decisions
- 0a and 0b were done by hand in PR #17 before the run and adopted at commit `0215107`; step 0d closes the two gaps an audit found. Accepted differences from their prompts: cache-load backoff is 5 s doubling to 5 min; the guard logs a free-text reason and a short hash of a wrong key; `connection_error` logs no URL; `engines.node` stays `22`; there is no `SocketService.stats()` (2c adds `SocketSubscriptions.stats()`).
- Trips visibility semantics stay as today through this roadmap: own trips plus trips of every member of the user's approved groups, `shareOrVisible` ignored server-side, duplicates removed by id. Filtering on `shareOrVisible` server-side is a separate decision (privacy improvement that changes which rows the client receives).
- Group membership is resolved with `userId in` chunks of 30; a denormalised `ownerGroupIds` array on trips is only considered if 4a shows more than ~10 listeners per socket.
- The Redis password is not rotated by choice; exposure ends at 5b.
- Debugging another user's data is never done through the socket: use a script with the service account, or an admin HTTP endpoint added later.
- Dev only. Both Flutter flavors currently use the dev socket URL; the prod server is a separate task.
- The directory keeps sending `email` and `phone` (decided 2026-12-18, step 2g): the app shows them on the yearbook section-profile tile and searches on email, and both app flavors use this server. Removing them needs a Flutter change first and is listed under Later.
- Gate 3b was shortened (2026-12-19): the app has no active users, so the stress tool provides the shadow traffic in place of a week of waiting.
- Cutover accepted on 2026-12-19 (gate 4a) with a known trade-off. Trips fully loaded, cache against listeners: cold start with 200 users 14.7 s against 3.3 s at the median and 23.8 s against 5.2 s at p95; warm with 50 users 1.3 s against 2.5 s at the median. Trip changes reach other sockets in about 2.5 s, down from 4 to 5 s. Step 3c is there to win back the warm first emit.
- During the 4a cold run one instance ran out of memory (`JavaScript heap out of memory`, signal 6) while loading the old 85k-trip cache with listeners already attached. The cache is removed in 5a; gate 5b repeats the 200-user cold run to confirm the crash is gone.
- After 5a merges, `TRIPS_SOURCE=cache` no longer exists. Going back to the cache means reverting the 5a pull request and redeploying.
- Key-only socket connections are accepted until 2e flips `SOCKET_REQUIRE_ID_TOKEN`; after that, builds older than 2b cannot connect.

## Later
- Prod: separate Cloud Run service, prod socket URL in the Flutter prod flavor, prod `WEB_BASE_URL`, `X_API_KEY` present in the prod functions env.
- Firestore security rules (public read on `users`, `user_credentials`, `trips`, `user_groups`, `photos`) — next P0 after this roadmap.
- `shareOrVisible` server-side filtering decision.
- Stop sending `email` and `phone` in the directory: needs the yearbook tile and the directory search in the Flutter app to get them another way first.
- Cloud Run 3600 s request timeout cuts every socket hourly; evaluate once listeners are cheap to rebuild.
- `visible/users` field allowlist may need widening if a screen reads a field not in `USER_PUBLIC_FIELDS`; the PR for 2d lists the source files it was derived from.
- Memory per connected user: every socket has its own listeners and its own copy of the trips it can see (container memory went from 40% to 60% at 200 users). Measure again with the stress tool before the user count grows well beyond that, and consider sharing query results between sockets of the same group.
- Admin HTTP endpoint for support debugging (API key + admin uid claim).
- Stress fixture teardown after 5b, or keep for regression runs.
