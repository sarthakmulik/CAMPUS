# CAMPUS — PASS 5: Advanced Recruitment, ATS & Placement Management

## Architecture Overview

Pass 5 upgrades CAMPUS Careers (`0120_campus_careers_system.sql`) into a multi-stage recruitment, interview, assessment, candidate career profile, analytics, and college placement coordination system inside `supabase/migrations/0121_advanced_recruitment_ats.sql` and Org Studio / Student Careers UI without creating parallel or duplicate application tables.

---

## 1. Configurable Pipeline Stages & Legal Transitions

`public.opportunities` gains `pipeline_stages text[]` with the default ordered workflow:
`applied`, `screening`, `assessment`, `shortlisted`, `interview`, `final_interview`, `selected`, `offer_extended`, `offer_accepted`, `rejected`, `withdrawn`.
Legacy Pass 4 aliases (`submitted`, `under_review`) remain supported.

- **`configure_opportunity_pipeline(p_opportunity_id, p_pipeline_stages)`**: Available only to `owner | admin | recruiter` via `can_manage_org_careers()`. Always preserves `applied`, `rejected`, and `withdrawn`.
- **`update_application_status()` + client guard `isLegalStageTransition()`**:
  - Validates caller authority via `can_access_application()`.
  - Prevents moving applications out of `'withdrawn'`.
  - Prevents `reviewer` from finalizing `'selected'`, `'offer_extended'`, or `'offer_accepted'`.
  - Requires `owner | admin` to modify an already `'offer_accepted'` state.
  - Requires `owner | admin | recruiter` plus an explicit reason to reopen a `'rejected'` application.
  - Records every transition immutably into `opportunity_application_history` (`actor_id`, `previous_status`, `new_status`, timestamp, details).
- **`respond_to_job_offer(p_application_id, p_accept, p_note)`**: Allows the student applicant to accept or decline `'offer_extended'` / `'selected'` offers directly.

---

## 2. Granular Collaboration & Role Permissions

`organization_members.role` and `organization_invitations.role` are widened cleanly to include `'interviewer'`:

| Role | Create/Edit Jobs & Stages | View Full Org Pipeline | Assign Team | Assigned Candidate Review | Interviews & Private Feedback | Candidate Notes | Analytics | Placement Workspace |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `owner` / `admin` / `recruiter` | Yes | Yes | Yes | Yes | Yes | Yes | Yes | If verified `placement_cell` |
| `reviewer` | No | Assigned only | No | Yes (no offers) | Assigned | Assigned apps only | No | If verified `placement_cell` |
| `interviewer` | No | No | No | No | Assigned non-cancelled interviews + own feedback only | No | No | No |
| `event_manager` / `editor` / `viewer` | No | No | No | No | No | No | No | No |

All checks enforce `m.status = 'active'`, active non-suspended workspace (`o.status = 'active' AND o.verification_status <> 'suspended'`), and non-suspended user accounts (`account_status <> 'suspended'`). Membership revocation removes access immediately on next RPC or RLS check.

---

## 3. Interview Management

Tables added in `0121`:
- `public.opportunity_interviews`: Round number, round name, scheduled timestamp, duration, timezone, mode (`online | in_person`), validated `http(s)://` meeting URL or venue, candidate instructions, status (`scheduled | rescheduled | completed | cancelled`), outcome (`pending | pass | hold | fail`).
- `public.opportunity_interview_panelists`: Active organization team members assigned to each round.
- `public.opportunity_interview_feedback`: Strictly private per `(interview_id, author_id)` rubric feedback (`strong_yes | yes | mixed | no | strong_no`, strengths, concerns, summary). Students can never `SELECT` this table; peer interviewers see only their own submitted feedback while owners/admins/recruiters retain full visibility.

RPCs: `schedule_opportunity_interview`, `update_opportunity_interview`, `submit_interview_feedback`, `list_my_student_interviews`, `list_my_assigned_interviews`.

---

## 4. Assessments & Screening

- `public.opportunity_assessments`: Per-opportunity screening assignments (`coding`, `case_study`, `design`, `aptitude`, `portfolio_review`, `other`) with optional external portal link and deadline.
- `public.opportunity_assessment_submissions`: Per-application task assignment, student submission notes/link, reviewer result (`pending | passed | hold | failed`), score label, and private `reviewer_feedback` hidden from the candidate unless `release_feedback = true` (`review_assessment_submission`).

---

## 5. Placement Cell Workspace & Consent Privacy

Verified organizations with `org_type = 'placement_cell'` and a non-null linked `college_id` gain access to `OrgPlacementPanel`:
- `public.placement_drives`: Scoped drives (`campus_placement`, `internship_drive`, `pool_campus`, `pre_placement`) tied to the placement cell's college.
- `public.placement_outcomes`: Tracks final offers/acceptances per application within the drive scope.
- **Privacy Guarantee (`can_placement_cell_view_application`)**:
  - Students' private applications to independent employers are **never** exposed automatically to college placement staff.
  - Placement staff only see applications from students in the same `college_id` where either the opportunity was posted directly by that verified `placement_cell`, OR the posting is linked to that placement cell's drive **and** the student granted explicit `placement_consent_granted = true` while applying.
- **`get_placement_cell_analytics()`**: Returns strictly aggregated cohort counts (drive counts, consented applications, offers, placed students, department totals) without exposing individual unconsented student PII.

---

## 6. Optional Student Career Profile & Privacy Controls

- `public.candidate_career_profiles` pairs optionally with existing `profiles`, `colleges`, `departments`, `academic_programs`, and `graduation_year` (no onboarding changes, zero blockers to existing student flows).
- Students configure headline, skills, projects, experience, default links, default reusable resume (`<uid>/profile/<filename>` inside private bucket `career-resumes`), and explicit toggles (`share_education`, `share_department`, `share_graduation_year`, `share_projects`, `share_experience`, `share_links`, `allow_recruiter_discovery`).
- `apply_to_opportunity` builds a server-side `candidate_profile_snapshot` filtering out unshared sections before storing.

---

## 7. Analytics & Auditable Communications

- **`get_org_recruitment_analytics(p_org_id, p_days)`**: Bounded (7–365 day window, top 20 roles) aggregate counts and conversion rates (shortlisting rate, interview conversion, offer rate, accepted offers, avg days to offer, per-stage breakdown).
- **`opportunity_application_messages` + `send_application_message` / `list_application_messages`**: Scoped communication thread attributing hiring-team replies cleanly to `<Org Name> Hiring Team` without leaking personal recruiter contact info, generating CAMPUS notifications, and appending `communication` entries to immutable application history.

---

## 8. Excluded Scope (Reserved for Future Passes)
Paid employer recruitment subscriptions, job boosts, payment/billing integrations, AI candidate scoring/ranking, standalone recruiter onboarding outside CAMPUS identity, and built-in live video conferencing remain intentionally excluded from Pass 5.
