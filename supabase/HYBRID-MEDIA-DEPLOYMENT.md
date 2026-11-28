# CAMPUS — Hybrid Media Storage Deployment & Credential Guide

This guide covers configuring, verifying, and enabling CAMPUS's hybrid media architecture using your **existing Supabase project**, **ImageKit** (images/avatars/thumbnails), and a **single private Backblaze B2 bucket** (`campus-reels-private`) for all videos/Reels.

> **Security Rule:** Never place `IMAGEKIT_PRIVATE_KEY`, `B2_KEY_ID`, `B2_APPLICATION_KEY`, or `SUPABASE_SERVICE_ROLE_KEY` in `.env`, `VITE_*` variables, React/Capacitor bundles, chat prompts, or git-tracked files.

---

## 1. Current Rollout Status & Integration Boundary

- **Frontend upload gate (`VITE_HYBRID_MEDIA_ENABLED`)**:
  - Defaults to `false` (unset). While `false`, new uploads stay on existing Supabase Storage buckets (`media` / `avatars`) with zero change to production write traffic.
  - Presentation & playback (`signedMedia.ts`, `db.ts`, `PostCard.tsx`, `ReelPlayer.tsx`, `ReelsFeed.tsx`, `Profile.tsx`, `DiscoveryPost.tsx`) already support mixed playback across `supabase`, `imagekit`, and the single private `b2` bucket.
- **SQL migrations staged (apply only when ready — NEVER auto-applied)**:
  1. `supabase/migrations/0080_hybrid_media_storage_prep.sql`
  2. `supabase/migrations/0081_hybrid_media_rpcs_and_guards.sql` (includes `authorize_media_access()` RPC, feed RPC updates, `post_media_gate_sync()`, and `posts_college_media_guard`)

---

## 2. ImageKit Dashboard Checklist

- [ ] Copy from **ImageKit Dashboard**:
  - `URL Endpoint` (`https://ik.imagekit.io/<your_id>`)
  - `Public Key` (`public_...`)
  - `Private Key` (`private_...` — **Supabase Edge Function secret ONLY**)
- [ ] In **ImageKit Dashboard -> Settings -> Images / Security**:
  - Enable private file delivery signing using your `Private Key` (`ik-t` + `ik-s` HMAC-SHA1 query signing).
  - Allow Upload API v2 (`/api/v2/files/upload`) with `isPrivateFile=true` for `/campus/restricted/*` and `isPrivateFile=false` for `/campus/public/*`.
  - Allow CORS direct uploads from your production web origin, `https://localhost`, `capacitor://localhost`, and `http://localhost:5173`.

---

## 3. Single Private Backblaze B2 Bucket Checklist

No public B2 bucket or CDN configuration is required.

- [ ] Existing private bucket verified:
  - Bucket Name: `campus-reels-private`
  - Bucket Type: **Private** (`Files in Bucket are: Private`)
  - Default Encryption: Enabled; Object Lock: Disabled
  - Application Key (`campus-media-server`): restricted to `campus-reels-private`, `Read and Write` access, `Allow List All Bucket Names`: Disabled, File name prefix: empty
- [ ] Locate your exact `B2_ENDPOINT` & `B2_REGION` from the Backblaze B2 **Buckets -> `campus-reels-private` -> Endpoint** field (e.g. `s3.us-west-004.backblazeb2.com` -> region `us-west-004`, or `s3.eu-central-003.backblazeb2.com` -> region `eu-central-003`):
  - The region is the middle DNS label of your S3 endpoint (`s3.<region>.backblazeb2.com`). Do not guess — copy directly from your Backblaze B2 bucket details page.
- [ ] Configure S3-compatible **CORS rules** on `campus-reels-private` (via Backblaze UI or `b2` CLI) so direct browser / Capacitor PUT uploads & video playback succeed:
  - Allowed origins: your production web origin, `https://localhost`, `capacitor://localhost`, `http://localhost:5173`
  - Allowed operations: `s3_put`, `s3_get`, `s3_head`
  - Allowed headers: `content-type`, `authorization`, `x-amz-*`, `range`
  - Expose headers: `ETag`, `Accept-Ranges`, `Content-Range`, `Content-Length`

### How Single-Bucket Security Works
- Every video uploads via `get-b2-upload-url` into `campus-reels-private` under organizational prefixes:
  - Public posts: `posts/public/<userId>/<uuid>.<ext>`
  - College-only posts: `posts/college/<userId>/<uuid>.<ext>`
- Prefixes are **organizational only** — they are NEVER trusted for authorization.
- Raw bucket URLs cannot be fetched directly because `campus-reels-private` stays Private.
- Both authenticated members and unauthenticated public viewers resolve playback URLs via `get-media-url`, which calls PostgreSQL `authorize_media_access(canonicalUrl, postId)` (enforcing `is_published = true`, `post_visible_to`, `author_hidden`, community privacy, `user_blocks`, and `user_mutes`) before minting a short-lived (`900s` default) S3 SigV4 `GET` URL.

---

## 4. Existing Supabase Project Secrets & Edge Functions

Uses your **existing CAMPUS Supabase project** — no new Supabase project is needed.

### Required Edge Function Secrets
| Secret | Required | Value / Notes |
|---|---|---|
| `IMAGEKIT_PRIVATE_KEY` | Yes | ImageKit Private API Key (never exposed to client). |
| `IMAGEKIT_PUBLIC_KEY` | Yes | ImageKit Public API Key. |
| `IMAGEKIT_URL_ENDPOINT` | Yes | `https://ik.imagekit.io/<your_id>`. |
| `B2_ENDPOINT` | Yes | Copy exact S3 endpoint from Backblaze `campus-reels-private` bucket details (e.g. `https://s3.<region>.backblazeb2.com` or `s3.<region>.backblazeb2.com`). |
| `B2_REGION` | Yes | Middle segment matching `B2_ENDPOINT` (e.g. `us-west-004`). |
| `B2_KEY_ID` | Yes | Application Key ID for `campus-media-server`. |
| `B2_APPLICATION_KEY` | Yes | Application Key secret for `campus-media-server` (enter locally in terminal or Dashboard only). |
| `B2_PRIVATE_BUCKET_NAME` | Yes | `campus-reels-private` |
| `B2_MAX_UPLOAD_BYTES` | Optional | Default `52428800` (50 MB). |
| `B2_UPLOAD_TTL_S` | Optional | Presigned PUT TTL in seconds (default `300`). |
| `MEDIA_SIGNED_URL_TTL_S` | Optional | Signed delivery GET TTL in seconds (default `900` = 15 min). |
| `ALLOWED_ORIGINS` | Recommended | Comma-separated allowed origins (leave unset during initial staging if needed). |

*(No `B2_PUBLIC_BUCKET_NAME` or `B2_PUBLIC_CDN_URL` secret is needed or used.)*

### Set Secrets Command (Run Locally When Approved — Enter Credentials Directly)
```powershell
# PowerShell: clear any stale SUPABASE_ACCESS_TOKEN first if logged in via CLI
Remove-Item Env:SUPABASE_ACCESS_TOKEN -ErrorAction SilentlyContinue

npx supabase secrets set `
  IMAGEKIT_PRIVATE_KEY="<your_imagekit_private_key>" `
  IMAGEKIT_PUBLIC_KEY="<your_imagekit_public_key>" `
  IMAGEKIT_URL_ENDPOINT="https://ik.imagekit.io/<your_id>" `
  B2_ENDPOINT="https://s3.<your_b2_region>.backblazeb2.com" `
  B2_REGION="<your_b2_region>" `
  B2_KEY_ID="<your_b2_key_id>" `
  B2_APPLICATION_KEY="<your_b2_application_key>" `
  B2_PRIVATE_BUCKET_NAME="campus-reels-private" `
  B2_MAX_UPLOAD_BYTES="52428800" `
  MEDIA_SIGNED_URL_TTL_S="900"
```

### Deploy Edge Functions (When Approved)
```powershell
# Upload functions enforce Supabase gateway verify_jwt = true
npx supabase functions deploy get-imagekit-auth
npx supabase functions deploy get-b2-upload-url

# Media delivery enforces auth/anon verification + Postgres authorize_media_access
# inside handler; config.toml sets verify_jwt = false so anon public viewers work too
npx supabase functions deploy get-media-url
```

### Apply Staged SQL Migrations (When Approved, In Order)
```powershell
Remove-Item Env:SUPABASE_ACCESS_TOKEN -ErrorAction SilentlyContinue
npx supabase db push
```
Order:
1. `supabase/migrations/0080_hybrid_media_storage_prep.sql`
2. `supabase/migrations/0081_hybrid_media_rpcs_and_guards.sql`

---

## 5. Rollout Cutover Verification Checklist

Only set `VITE_HYBRID_MEDIA_ENABLED=true` after live checks pass:
1. Public reel upload lands in `campus-reels-private/posts/public/<userId>/...`; raw unsigned bucket URL returns 403/401, while signed-out visitors AND signed-in members play smoothly via `get-media-url`.
2. College-only reel upload lands in `campus-reels-private/posts/college/<userId>/...`; signed-out visitors, cross-college members, and blocked users receive `404 not_available`, while same-college members play smoothly.
3. Deleting/unpublishing a post immediately prevents `get-media-url` from issuing new signed URLs (including for the author).
4. Public & college ImageKit image posts/avatars and legacy Supabase media continue working cleanly.
5. Set `VITE_HYBRID_MEDIA_ENABLED=true` and run `npm run build && npx cap sync android`.
