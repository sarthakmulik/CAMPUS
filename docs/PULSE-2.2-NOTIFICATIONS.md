# Campus Pulse 2.2 — notification system

Design rules, data flow, caps and the operational checklist for the autonomous
Pulse engine. Everything here is additive: the 2.0/2.1 notification plumbing is
unchanged, and every Pulse type reuses the existing `pulse` preference category.

---

## 1. What the member can receive

| Type | Copy (push) | Sent when | Audience | Destination |
|---|---|---|---|---|
| `pulse_quiz` | “New quiz on CAMPUS Pulse” + the quiz title | A quiz becomes `approved` (auto-publish or manual) | Interest cohort, then campus-wide fallback while the cohort is small | `#pulse` |
| `pulse_trending` | “Trending on campus: <topic>” | A topic crosses `pulse.trending.minSignals` in the window | Members who have not visited recently (lapsed **and** never-opened) | `#pulse` |
| `pulse_trending_post` | “Hot on campus right now” | A **public** post crosses `pulse.trending.postMinEngagement` | Same idle audience; one per member per 3 days (shared with topic) | `#p/<post>` |
| `pulse_recap` | “Your week on Pulse” | Weekly, only for members with real participation that week | Active participants | `#pulse` |
| `pulse_nudge` | “Campus Pulse” + a quiz title | Member has no Pulse activity for `pulse.nudge.idleDays` | Reachable, genuinely idle members | `#pulse` |

All five map to the single `pulse` category in `notification_category()`, so the
existing “Campus Pulse quizzes & highlights” switch (in-app + push) and quiet
hours apply. There are no new preference columns.

### Honesty rules

- No streaks, no loss aversion, no fake urgency. Copy says what happened.
- “Trending” is only sent when the signal threshold is actually met; otherwise
  the job returns `no-trend` and does nothing.
- Recaps are personal counts, never invented comparisons.

---

## 2. Presence: the “hasn’t visited” signal

- `profiles.last_seen_at` is written by `pulse_touch_presence()`.
- The client calls it on boot and when the tab/app becomes visible, throttled to
  one write per 5 minutes (server-side guard, so a rogue client cannot hammer it).
- A one-time backfill sets `last_seen_at` from existing Pulse activity so members
  who used the app before this build are treated correctly.
- `NULL` means “never seen”. Trending includes those members once their account
  is more than a day old; the nudge includes them immediately (they are the
  clearest “never visited” case).

---

## 3. Targeting and cohort logic

### New quiz

1. Resolve the quiz category to a topic (`pulse_topic_resolve`).
2. Select members whose learned interest in that topic is ≥
   `pulse.notify.cohortMinScore`, respecting `pulse_user_prefs.personalization`.
3. If fewer than `pulse.notify.minCohort` members were reached and
   `pulse.notify.broadcastWhenSmall = 1`, broadcast to every active member with a
   registered device/browser, still respecting preferences, the daily cap and
   per-item dedupe. This is what makes a young campus work.
4. Per-item dedupe: the same quiz can never notify twice within 3 days.
5. Per-member daily cap: `pulse.notify.quizDailyCap` (default **2**) quiz pushes
   per 24 h, so a burst of generations cannot spam a device.

### Trending topic / conversation

- Signals: `pulse_topic_feedback` + `pulse_responses` in
  `pulse.trending.windowHours` (default 24 h).
- Only members with `last_seen_at` older than `pulse.trending.idleHours` (or
  never seen and registered > 1 day) and a reachable device/browser.
- The hot conversation is restricted to `audience = 'public' AND is_published`
  so the recipient is always allowed to open the destination.
- Both trending jobs share one **3-day** per-member cooldown, and both respect
  the weekly Pulse cap.

### Weekly recap

- Only members with activity in the last 7 days (attempts, responses, reactions).
- At most one recap per member per **6 days**, plus the weekly Pulse cap.

### Comeback nudge

- Idle = no `pulse_events`, `pulse_responses`, `pulse_reactions` or
  `pulse_attempts` for `pulse.nudge.idleDays` (default 7).
- Reachable = browser subscription **or** Android/iOS device token (2.1 only
  counted browsers, which is why Android-only members never got nudges).
- At most one nudge per member per **7 days**, and never within 2 days of a quiz
  ping.

---

## 4. Frequency caps

| Cap | Key | Default |
|---|---|---|
| Quiz pushes per member per day | `pulse.notify.quizDailyCap` | 2 |
| All Pulse pushes per member per week | `pulse.notify.pulseWeeklyCap` | 4 |
| Trending (topic or post) per member | 3 days | — |
| Recap per member | 6 days | — |
| Nudge per member | 7 days | — |
| Per quiz, campus-wide | 3 days | — |

Caps are derived from the `notifications` table itself, so they are correct even
after a cron retry, a redeploy or a manual test send.

---

## 5. Delivery path

```
create_notification()            (definer, prefs-aware, inapp_visible)
   └─ notifications row
        ├─ in-app bell  ← list_notifications() (recipient-scoped, filters inapp_visible)
        └─ enqueue trigger → push_queue
                              └─ push-deliver (edge, every minute)
                                   ├─ FCM  → Android (data-only, CampusMessagingService)
                                   ├─ APNs → iOS
                                   └─ Web Push → public/sw.js
```

- `notification_push_payload()` reads the generic
  `metadata.push_title / push_body / push_url / push_tag` branch first, so Pulse
  copy is explicit; every pre-existing type keeps its 0073b branch unchanged.
- `push-deliver` maps `#pulse` to `campus://pulse`; the client maps that back to
  the Pulse tab. `#p/<id>` opens the post.
- Android suppresses notification rendering while the app is foregrounded
  (`appVisible`); delivery still happens.

---

## 6. Scheduling and idempotency

The existing `pulse-quiz-cron` (every 6 h) drives everything:

1. `pulse-generate` decides whether a quiz is due (demand gating, budget).
2. Generated quizzes are inserted as `approved` when `pulse.ai.autoPublish = 1`;
   the `pulse_quiz_approved` trigger notifies the cohort automatically.
3. In cron mode the handler returns immediately and continues via
   `EdgeRuntime.waitUntil`, then runs the housekeeping jobs:
   `pulse_notify_trending_posts` → `pulse_notify_trending` →
   `pulse_notify_recap` → `pulse_nudge_idle` (nudge at most once per day).
4. Every job writes `pulse_job_runs` with an idempotency key, so retries are safe.

---

## 7. Admin controls (Staff Console → Pulse)

- **Autonomy:** `pulse.ai.autoPublish` (1 = auto-approve validated quizzes).
- **Delivery card (“Notification delivery · 2.2”):** 7-day and today counts by
  type, push queue states, device/browser reach, and one-tap test sends for
  quiz / trending / recap / nudge.
- **Config keys:** min cohort, broadcast fallback, weekly cap, daily quiz cap,
  trending window/idle/min signals/post engagement/cap, re-engage idle days/cap,
  recap on/off/cap.
- **Manual push:** `pulse_admin_push_quiz(item, 'cohort' | 'all')` keeps the 2.1
  behaviour (admin-only, 3-day per-item cooldown) and now carries the new push
  copy and `#pulse` deep link.

---

## 8. Security

- All targeting is server-side; a client cannot choose recipients.
- `pulse_notify_*` and `pulse_nudge_idle` are executable by `service_role` only
  (or a verified `pulse.admin` when called interactively).
- `create_notification` is definer-only: no client can forge a notification.
- Quiz scoring stays server-side; the OpenRouter key never reaches the client.
- Trending conversations are public-only, so a push can never point at content
  the recipient is not allowed to see.

---

## 9. Rollout checklist

1. Re-run `supabase/migrations/0074_pulse_notifications.sql` in the SQL editor.
   It is idempotent (all `if not exists`, `create or replace`, `on conflict do
   nothing`), and this run also repairs the bell visibility drift.
2. Deploy the edge functions if they changed:
   `supabase functions deploy pulse-generate` and `push-deliver`.
3. Build the Android app (`npm run build && npx cap sync android`, then Gradle)
   so presence heartbeat, deep-link routing and the new bell rendering ship.
4. Verify:
   - Generate a quiz (admin) → it lands `approved` → a `pulse_quiz` row exists
     with `inapp_visible = true` → the bell shows it → tap opens Pulse.
   - Staff Console test sends for trending / recap / nudge.
   - `pulse_admin_notify_stats()` shows `delivered` growing and `failed = 0`.

---

## 10. Troubleshooting

| Symptom | Check |
|---|---|
| Bell empty but push arrives | `notifications.inapp_visible` and the member’s `pulse_inapp` preference; re-run 0074 |
| Notifications fail for some members | every profile must have a `notification_prefs` row; `notif_prefs_of()` must match the table’s column count (0074 fixes both) |
| Quiz stays `draft` | `pulse.ai.autoPublish` must be `1`; check `pulse_job_runs` for `ai.generate` |
| No trending ping | thresholds (`minSignals`, `postMinEngagement`), presence (`last_seen_at`), 3-day cooldown, weekly cap |
| No Android push | device token present, `push_queue.status`, FCM credentials, app not foregrounded |
| Manual push says `recently-notified` | per-quiz 3-day cooldown (by design) |
