# CAMPUS — Post-QA Remediation Pass 3 Report (`REG-002`)

**Date:** 2026-12-23  
**Scope:** Eliminate the **REG-002** (`P1`) infinite refetch/loading loop in the Notification Center introduced in Pass 2, without disturbing **QA-001**, **REG-001**, **QA-002** frontend cooldown, or **QA-003** behavior.

**Production Safety Confirmation:** Zero SQL queries/migrations, zero RLS or Storage policy changes, zero bucket/Edge Function/secret/account changes, zero notification read-state mutations, and zero deployments, commits, or pushes were performed.

---

## 1. Status & Summary

- **REG-002 (`P1` infinite refetch/loading loop):** **FIXED (implementation + unit/controller regression tests verified; live Chrome UI verification BLOCKED because `chrome_devtools` MCP cannot connect to Chrome without `DevToolsActivePort`).**
- **QA-001 / REG-001 / QA-002 cooldown / QA-003:** Preserved intact in source and verified by automated unit/regression tests.

---

## 2. Proven Root Cause of REG-002

Inspection of [src/App.tsx](file:///c:/CAMPUS/src/App.tsx) and [src/components/NotificationCenter.tsx](file:///c:/CAMPUS/src/components/NotificationCenter.tsx) confirmed the exact dependency-driven cycle observed in live QA (`28 RPC + 12 HEAD` requests in 5 s):

1. In `src/App.tsx`, `flash` (`const flash = (message: string) => { ... }`) was an un-memoized function recreated on every `App` render and passed to `<NotificationCenter notify={flash} />` alongside inline `onCountsChanged={() => setBellRefetch(n => n + 1)}`.
2. In `src/components/NotificationCenter.tsx`, `fetchPage` was wrapped in `useCallback(..., [filter, configured, decorate, userId, notify])` — depending on `notify` (`flash`).
3. The loading effect `useEffect(() => { setRows([]); setEverLoaded(false); setMore(false); itemsRef.current = []; fetchPage(true, 0) }, [filter, configured, userId, fetchPage])` depended on `fetchPage`.
4. Pass 2 added `if (filter === 'all' || filter === 'unread') onCountsChangedRef.current()` inside `fetchPage` on successful replace.
5. **Loop execution:** `fetchPage` succeeded -> called `onCountsChangedRef.current()` -> `setBellRefetch(n => n + 1)` re-rendered `App` -> `App` created a new `flash` reference -> `NotificationCenter` received a new `notify` prop -> `fetchPage` changed identity -> `useEffect` reset `rows` to `[]` (`loading = true`, 6 skeleton rows) and called `fetchPage` again -> `HEAD /rest/v1/notifications` + `POST /rest/v1/rpc/list_notifications` repeated endlessly.
6. Non-`all` / non-`unread` filter tabs (`Following`, `Mentions`, `Messages`, `Communities`, `Events`) did not invoke `onCountsChangedRef`, so they settled after load, though any parent `App` re-render still risked resetting them via `notify` instability.

---

## 3. Exact Files Changed & Why

| File | Change Summary | Why |
| :--- | :--- | :--- |
| [src/App.tsx](file:///c:/CAMPUS/src/App.tsx) | Wrapped `flash` in `useCallback(..., [])` and extracted `handleNotificationCountsChanged = useCallback(() => setBellRefetch(n => n + 1), [])`, passing `onCountsChanged={handleNotificationCountsChanged}` to `<NotificationCenter />`. | Eliminates unnecessary per-render callback reference churn from parent `App` renders. |
| [src/lib/notificationHelpers.ts](file:///c:/CAMPUS/src/lib/notificationHelpers.ts) | Added `shouldSyncUnreadCountFromServer(filter, unreadInBatch, pageSize, parentUnreadCount)` and `createNotificationRequestTracker()` (`begin`, `isCurrent`, `finish`, `reset`). | Ensures parent badge re-sync runs only when a loaded batch genuinely differs from `parentUnreadCount` within one page; prevents overlapping identical non-forced fetches (`inFlightKey`); invalidates stale out-of-order tab responses (`All` ↔ `Unread`); cleanly releases locks on completion or error. |
| [src/components/NotificationCenter.tsx](file:///c:/CAMPUS/src/components/NotificationCenter.tsx) | Stored `notify`, `onCountsChanged`, and `unreadCount` in refs (`notifyRef`, `onCountsChangedRef`, `unreadCountRef`); removed `notify` and `decorate` from `fetchPage` dependencies so `fetchPage` depends **strictly** on `[filter, configured, userId]`; gated effect load strictly via `[fetchPage]` and `requestTrackerRef`; passed `{ force: true }` only on `liveTick` updates and explicit `"Try again"` error recovery. | Guarantees parent renders or badge count state updates (`bellRefetch`, `unreadCount`) **never** recreate `fetchPage`, reset `rows` back to skeletons, or restart initial fetches; prevents duplicate RPC/HEAD bursts while keeping explicit refreshes working. |
| [src/lib/postQaRemediation.test.ts](file:///c:/CAMPUS/src/lib/postQaRemediation.test.ts) | Added two REG-002 test blocks (`App.tsx` memoization & ref-isolation assertions + `createNotificationRequestTracker` / `shouldSyncUnreadCountFromServer` behavioral tests). | Verifies dependency isolation, duplicate suppression, stale response rejection, failure recovery, force refresh, and count-sync termination. |

---

## 4. Callback & Effect Dependency Stabilization Details

- **`App.tsx` -> `NotificationCenter`:** Both `flash` and `handleNotificationCountsChanged` now have stable `[]` identities across all `App` renders.
- **`NotificationCenter` fetch isolation:** `fetchPage` closes over `notifyRef`, `onCountsChangedRef`, `unreadCountRef`, and `requestTrackerRef`, calling `decorateNotificationRowList` directly without a prop-dependent closure. Its `useCallback` dependency array is strictly `[filter, configured, userId]`.
- **`useEffect` separation:**
  - Filter/account load effect runs ONLY when `fetchPage` changes (i.e., `filter`, `configured`, or `userId` changes). Parent `unreadCount` updates (`8 -> 5 -> 0`), `bellRefetch`, or parent `flash()` notifications do not re-trigger it.
  - `liveTick` effect calls `fetchPage(true, 0, { force: true })` without clearing already-loaded rows (`itemsRef.current.length > 0` suppresses skeleton flash).
  - Error `"Try again"` button calls `fetchPage(true, 0, { force: true })`.
- **HEAD / badge sync termination:** `shouldSyncUnreadCountFromServer` returns `false` whenever `parentUnreadCount` is already equal to the batch's unread count (or `undefined`, meaning initial `App` badge fetch is already running). Thus normal loads trigger **0 redundant `HEAD /rest/v1/notifications`** calls from `NotificationCenter`, and even an out-of-sync count triggers at most one re-sync without re-entering `fetchPage`.

---

## 5. Verification Results (After Final Code Edits)

### Automated Checks (All Executed & Passing)

| Check | Command | Result | Coverage / Notes |
| :--- | :--- | :--- | :--- |
| **Pass 3 Targeted Suite** | `npx tsx --test src/lib/postQaRemediation.test.ts` | **PASS (`10/10`)** | Includes 8 REG-001 / QA-001 / QA-002 / QA-003 tests + 2 new REG-002 stabilization & tracker/count-sync tests |
| **Full Unit Test Suite** | `npx tsx --test` across all `*.test.ts` under `src/` | **PASS (`272/272`, exit `0`)** | 0 failed, 0 skipped across repository tests |
| **TypeScript & Production Build** | `npx tsc -b` + `npm run build` | **PASS (exit `0`)** | 2,629 modules transformed; Vite bundle built in `22.05s` |
| **Patch Hygiene Check** | `git diff --check` | **PASS (exit `0`)** | Clean working diff |
| **Knowledge Graph Update** | `graphify update .` | **PASS (exit `0`)** | Rebuilt cleanly (`6,317` nodes, `17,459` edges) |

### Browser Verification (`http://127.0.0.1:5173/`) — **BLOCKED**

Attempted via `browser` subagent (`6fe072f9-0f35-4d01-b55a-1a4328a9b5e1`) for Desktop (`1440×900`), Mobile (`390×844`), and Tablet (`768×1024`) to observe All and Unread tabs for 10+ seconds and capture live RPC/HEAD request counts:
- **Outcome:** **BLOCKED** — `mcp_chrome_devtools_list_pages` returned:
  `Could not connect to Chrome. Check if Chrome is running and remote debugging is enabled by going to chrome://inspect/#remote-debugging. Cause: Could not find DevToolsActivePort for chrome at C:\Users\prano\AppData\Local\Google\Chrome\User Data\DevToolsActivePort (ENOENT)`.
- **Request-count & viewport evidence:** No live browser telemetry or screenshots could be captured in this pass. Live request-count confirmation (`1` All RPC batch, `1` Unread RPC batch, `0` HEAD loop over 10s, no skeleton flicker) awaits OpenCode's independent retest or an enabled Chrome debugging session.

---

## 6. Preservation Check (`QA-001`, `REG-001`, `QA-002`, `QA-003`)

- **QA-001:** Unauthenticated `!userId` guard, durable `clientCache` exclusion, malformed-row defensive normalization, `all` + `unread` companion fetch/merge, video-thumb filtering, and `subscribeNotifications` `'subscribed'` guard remain untouched and covered in `postQaRemediation.test.ts`.
- **REG-001:** Grouped row structure (`unreadCount` per display row) and `computeNotificationUnreadChipCount` reconciliation (`8 new` across both All and Unread tabs matching sidebar/bell badge `8`, 6 grouped Unread rows) remain untouched and tested.
- **QA-002:** Frontend 60s negative-cache cooldown in `src/lib/signedMedia.ts` untouched (unit tests pass); backend `42P17` / Storage `503` remains unmodified per Pass 3 boundaries.
- **QA-003:** `Clubs` nav consolidation into `Communities` in `DesktopChrome.tsx` and `App.tsx` untouched (unit test passes).

---

## 7. What Unit Tests Cannot Prove (Remaining Limitations)

1. **Full React mount / StrictMode runtime stability in live Chrome:** Pure Node `tsx --test` tests cannot mount the full `App` + `NotificationCenter` React component tree against real Supabase auth/realtime timers in a live browser DOM to measure wall-clock 10-second idle request counts across Desktop (`1440×900`), Mobile (`390×844`), and Tablet (`768×1024`).
2. **Backend signing (`QA-002`) & test-data cleanup (`QA-004`):** Intentionally untouched in Pass 3.

---

## 8. Confirmation & Next Step for Independent QA (OpenCode)

- Confirmed: **zero production database, SQL, RLS, Storage, Edge Function, account, notification read-state, or data mutations, and zero deployments/commits/pushes** were made.
- **OpenCode retest checklist:**
  1. Reload `http://127.0.0.1:5173/` fresh under `@student_b_test` on Desktop (`1440×900`), Mobile (`390×844`), and Tablet (`768×1024`).
  2. Open Notifications **All**, wait >= 10 seconds, and verify rows settle cleanly once (26 rows / 6 unread display rows / chip `8 new` / badge `8`) with zero skeleton flicker and zero repeating `list_notifications` or `HEAD /notifications` requests.
  3. Switch to **Unread**, wait >= 10 seconds, and verify 6 grouped rows + chip `8 new` + badge `8` stay completely stable without accumulating pending requests.
  4. Switch rapidly `All` -> `Unread` -> `Messages` -> `Unread` and trigger a normal refresh to verify stale responses are ignored cleanly and no console errors occur.
