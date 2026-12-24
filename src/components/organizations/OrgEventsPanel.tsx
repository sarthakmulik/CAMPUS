import { useCallback, useEffect, useState } from 'react'
import {
  BadgeCheck,
  CalendarDays,
  Check,
  ExternalLink,
  Info,
  Loader2,
  MapPin,
  Pencil,
  Play,
  Plus,
  Square,
  Trash2,
  Users,
  Video,
  X,
} from 'lucide-react'
import type { College } from '../../lib/db'
import * as ev from '../../lib/events'
import {
  canManageOrgEvents,
  canPublishOrgEvents,
  fetchOrgEvents,
  invalidateOrgCaches,
  type OrgEventRow,
  type Organization,
} from '../../lib/organizations'
import CreateEventWizard from '../CreateEventWizard'

type FilterStatus = 'all' | 'published' | 'draft' | 'cancelled'

function toEventSummary(row: OrgEventRow, org: Organization): ev.EventSummary {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    summary: row.summary,
    category: row.category,
    tags: [],
    cover_url: row.cover_url,
    format: row.format,
    venue: row.venue,
    venue_address: null,
    city: row.city,
    map_url: null,
    starts_at: row.starts_at,
    ends_at: row.ends_at,
    timezone_name: row.timezone_name,
    audience: row.audience as ev.EventAudience,
    reg_eligibility: row.reg_eligibility as ev.EventEligibility,
    reg_type: row.reg_type,
    reg_opens_at: null,
    reg_deadline: row.reg_deadline,
    registration_url: null,
    capacity: row.capacity,
    seats_taken: row.seats_taken,
    going_count: row.going_count,
    interested_count: row.interested_count,
    featured: false,
    published: row.published,
    cancelled_at: row.cancelled_at,
    created_at: row.created_at,
    updated_at: null,
    college_id: org.college_id,
    college_name: org.college_name ?? null,
    college_short_name: null,
    club_id: null,
    club_name: null,
    club_slug: null,
    organizer_id: null,
    organizer_name: org.name,
    organizer_username: org.slug,
    my_status: null,
    saved: false,
    can_manage: row.can_manage,
    event_source: 'organization',
    publication_status: row.publication_status,
    organization_id: org.id,
    organization_name: org.name,
    organization_slug: org.slug,
    organization_logo_url: org.logo_url,
    organization_verification_status: org.verification_status,
    organization_type: org.org_type,
  }
}

export function OrgEventsPanel({
  organization,
  currentUserId,
  myCollegeId,
  colleges,
  flash,
}: {
  organization: Organization
  currentUserId: string | null
  myCollegeId: string | null
  colleges: College[]
  flash: (msg: string) => void
}) {
  const [filter, setFilter] = useState<FilterStatus>('all')
  const [events, setEvents] = useState<OrgEventRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [wizardOpen, setWizardOpen] = useState(false)
  const [editTarget, setEditTarget] = useState<ev.EventSummary | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [confirmCancelId, setConfirmCancelId] = useState<string | null>(null)
  const [attendeesFor, setAttendeesFor] = useState<string | null>(null)
  const [attendees, setAttendees] = useState<ev.AttendeeRow[]>([])
  const [attendeesLoading, setAttendeesLoading] = useState(false)

  const canManage = canManageOrgEvents(organization.my_role)
  const canPublish = canPublishOrgEvents(organization)
  const isSuspended = organization.verification_status === 'suspended'

  const load = useCallback(
    async (force = false) => {
      setLoading(true)
      setError(null)
      try {
        const list = await fetchOrgEvents(organization.id, filter, force)
        setEvents(list)
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not load organization events.')
      } finally {
        setLoading(false)
      }
    },
    [organization.id, filter],
  )

  useEffect(() => {
    void load(false)
  }, [load])

  const openPublicDetail = (slug: string) => {
    if (typeof window !== 'undefined' && slug) {
      window.location.hash = `#e/${encodeURIComponent(slug)}`
    }
  }

  const handleLifecycle = async (
    row: OrgEventRow,
    action: 'publish' | 'unpublish' | 'cancel' | 'delete',
  ) => {
    if (action === 'cancel' && confirmCancelId !== row.id) {
      setConfirmCancelId(row.id)
      return
    }
    setBusyId(row.id)
    try {
      if (action === 'publish') {
        await ev.publishEvent(row.id, true)
        flash(`"${row.title}" published under ${organization.name}.`)
      } else if (action === 'unpublish') {
        await ev.publishEvent(row.id, false)
        flash(`"${row.title}" moved to draft.`)
      } else if (action === 'cancel') {
        await ev.cancelEvent(row.id)
        setConfirmCancelId(null)
        flash(`"${row.title}" cancelled — registered attendees were notified.`)
      } else {
        await ev.deleteEvent(row.id)
        flash(`Deleted draft "${row.title}".`)
      }
      invalidateOrgCaches(organization.id)
      await load(true)
    } catch (err) {
      flash(err instanceof Error ? err.message : 'Could not update event.')
    } finally {
      setBusyId(null)
    }
  }

  const toggleAttendees = async (eventId: string) => {
    if (attendeesFor === eventId) {
      setAttendeesFor(null)
      setAttendees([])
      return
    }
    setAttendeesFor(eventId)
    setAttendeesLoading(true)
    try {
      const list = await ev.fetchAttendees(eventId)
      setAttendees(list)
    } catch (err) {
      setAttendees([])
      flash(err instanceof Error ? err.message : 'Could not load attendees.')
    } finally {
      setAttendeesLoading(false)
    }
  }

  return (
    <div style={{ marginTop: 14 }} className="org-stack">
      <div className="org-hero-card" style={{ border: 0, padding: 0 }}>
        <div>
          <h4 style={{ margin: 0, fontSize: 15 }}>Official Organization Events</h4>
          <p className="org-muted">
            Create, manage registrations, and publish official events verified under{' '}
            <b>{organization.name}</b>.
          </p>
        </div>
        {canManage && !isSuspended && organization.status === 'active' && (
          <button
            type="button"
            className="org-btn-primary"
            onClick={() => {
              setEditTarget(null)
              setWizardOpen(true)
            }}
          >
            <Plus size={14} /> Create Official Event
          </button>
        )}
      </div>

      {!canManage && (
        <div className="org-verif-info-box">
          <Info size={16} />
          <p className="org-muted" style={{ margin: 0 }}>
            Only owners, admins, and event managers can create, publish, or inspect private
            attendee lists for official organization events.
          </p>
        </div>
      )}

      {canManage && isSuspended && (
        <div className="org-verif-banner danger">
          <Info size={16} />
          <div>
            <b>Publishing Locked (Organization Suspended)</b>
            <p className="org-muted">
              Suspended organizations cannot publish new events or accept new registrations.
              Existing events remain preserved for historical and attendee records.
            </p>
          </div>
        </div>
      )}

      {canManage && !isSuspended && organization.verification_status !== 'verified' && (
        <div className="org-verif-banner warn">
          <Info size={16} />
          <div>
            <b>Verification Required Before Publishing</b>
            <p className="org-muted">
              You can save event drafts now, but only verified organizations can publish live
              official events to CAMPUS students.
            </p>
          </div>
        </div>
      )}

      <div className="org-org-strip" data-no-page-swipe="true">
        {(['all', 'published', 'draft', 'cancelled'] as FilterStatus[]).map(key => (
          <button
            key={key}
            type="button"
            className={`org-pill-btn${filter === key ? ' active' : ''}`}
            onClick={() => setFilter(key)}
          >
            {key === 'all'
              ? 'All Events'
              : key === 'published'
                ? 'Published'
                : key === 'draft'
                  ? 'Drafts'
                  : 'Cancelled'}
          </button>
        ))}
      </div>

      {error && (
        <div className="org-error-banner" role="alert">
          <span>{error}</span>
        </div>
      )}

      {loading ? (
        <p className="org-muted">
          <Loader2 size={14} className="spin" /> Loading workspace events…
        </p>
      ) : events.length === 0 ? (
        <div className="org-verif-info-box">
          <CalendarDays size={16} />
          <p className="org-muted" style={{ margin: 0 }}>
            No {filter === 'all' ? '' : `${filter} `}events found for {organization.name}.
          </p>
        </div>
      ) : (
        <div className="org-list">
          {events.map(row => {
            const isPast = new Date(row.ends_at ?? row.starts_at).getTime() < Date.now()
            const zeroSeats = row.seats_taken === 0 && row.going_count === 0 && row.waitlisted_count === 0
            return (
              <div className="org-card" key={row.id} style={{ padding: 14 }}>
                <div className="org-hero-card" style={{ border: 0, padding: 0 }}>
                  <div>
                    <div className="org-badges" style={{ marginTop: 0, marginBottom: 6 }}>
                      <span
                        className={`org-badge${
                          row.publication_status === 'published' ? ' verified' : ''
                        }`}
                      >
                        {row.publication_status}
                      </span>
                      {canPublish && row.published && (
                        <span className="org-badge role">
                          <BadgeCheck size={12} /> Verified Official
                        </span>
                      )}
                      <span className="org-badge">{row.category}</span>
                    </div>
                    <h4 style={{ margin: 0, fontSize: 15 }}>{row.title}</h4>
                    <p className="org-muted">
                      <CalendarDays size={12} style={{ verticalAlign: '-1px' }} />{' '}
                      {ev.fmtLong(row.starts_at)} ·{' '}
                      {row.format === 'online' ? (
                        <>
                          <Video size={12} style={{ verticalAlign: '-1px' }} /> Online
                        </>
                      ) : (
                        <>
                          <MapPin size={12} style={{ verticalAlign: '-1px' }} />{' '}
                          {row.venue || 'Venue'}
                        </>
                      )}
                    </p>
                    <p className="org-muted">
                      {row.reg_type === 'registration'
                        ? `${row.seats_taken}${row.capacity != null ? ` / ${row.capacity}` : ''} registered · ${row.waitlisted_count} waitlisted · ${row.attended_count} attended`
                        : `${row.going_count} going · ${row.interested_count} interested`}
                    </p>
                  </div>

                  <div className="org-btn-row">
                    {row.slug && (
                      <button
                        type="button"
                        className="org-btn-secondary"
                        onClick={() => openPublicDetail(row.slug)}
                      >
                        <ExternalLink size={13} /> Open
                      </button>
                    )}

                    {row.can_manage && !row.cancelled_at && (
                      <button
                        type="button"
                        className="org-btn-secondary"
                        disabled={busyId === row.id}
                        onClick={() => {
                          setEditTarget(toEventSummary(row, organization))
                          setWizardOpen(true)
                        }}
                      >
                        <Pencil size={13} /> Edit
                      </button>
                    )}

                    {row.can_manage && !row.published && !row.cancelled_at && !isPast && (
                      <button
                        type="button"
                        className="org-btn-primary"
                        disabled={busyId === row.id || !canPublish}
                        title={
                          canPublish
                            ? 'Publish official event'
                            : 'Organization must be verified to publish'
                        }
                        onClick={() => void handleLifecycle(row, 'publish')}
                      >
                        <Play size={13} /> Publish
                      </button>
                    )}

                    {row.can_manage && row.published && !row.cancelled_at && !isPast && (
                      <button
                        type="button"
                        className="org-btn-secondary"
                        disabled={busyId === row.id}
                        onClick={() => void handleLifecycle(row, 'unpublish')}
                      >
                        <Square size={13} /> Unpublish
                      </button>
                    )}

                    {row.can_manage && (
                      <button
                        type="button"
                        className="org-btn-secondary"
                        onClick={() => void toggleAttendees(row.id)}
                      >
                        <Users size={13} /> Attendees
                      </button>
                    )}

                    {row.can_manage && !row.cancelled_at && (
                      confirmCancelId === row.id ? (
                        <>
                          <button
                            type="button"
                            className="org-btn-danger"
                            disabled={busyId === row.id}
                            onClick={() => void handleLifecycle(row, 'cancel')}
                          >
                            Confirm Cancel
                          </button>
                          <button
                            type="button"
                            className="org-btn-secondary"
                            onClick={() => setConfirmCancelId(null)}
                          >
                            Keep
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="org-btn-danger"
                          disabled={busyId === row.id}
                          onClick={() => void handleLifecycle(row, 'cancel')}
                        >
                          <X size={13} /> Cancel
                        </button>
                      )
                    )}

                    {row.can_manage && zeroSeats && (
                      <button
                        type="button"
                        className="org-btn-danger"
                        disabled={busyId === row.id}
                        onClick={() => void handleLifecycle(row, 'delete')}
                        title="Delete empty event"
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                </div>

                {attendeesFor === row.id && (
                  <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--line)' }}>
                    <b style={{ fontSize: 12.5 }}>Registrations &amp; Responses</b>
                    {attendeesLoading ? (
                      <p className="org-muted">Loading attendee list…</p>
                    ) : attendees.length === 0 ? (
                      <p className="org-muted">No attendees yet.</p>
                    ) : (
                      <div className="org-list">
                        {attendees.map(att => (
                          <div className="org-list-row" key={`${att.user_id}:${att.status}`}>
                            <div className="org-list-user-copy">
                              <b>{att.display_name || `@${att.username || 'student'}`}</b>
                              <small>
                                {att.username ? `@${att.username} · ` : ''}
                                {att.status}
                                {att.attendance_status ? ` · ${att.attendance_status}` : ''}
                              </small>
                            </div>
                            {att.attendance_status === 'attended' && (
                              <span className="org-badge verified">
                                <Check size={11} /> Attended
                              </span>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {wizardOpen && currentUserId && (
        <CreateEventWizard
          key={editTarget?.id ?? `org-${organization.id}`}
          editing={editTarget}
          colleges={colleges}
          myCollegeId={myCollegeId}
          identityId={currentUserId}
          defaultOrganizationId={organization.id}
          notify={flash}
          onClose={() => {
            setWizardOpen(false)
            setEditTarget(null)
          }}
          onDone={(_slug, title, published) => {
            setWizardOpen(false)
            setEditTarget(null)
            invalidateOrgCaches(organization.id)
            void load(true)
            flash(published ? `"${title}" published.` : `"${title}" saved as draft.`)
          }}
        />
      )}
    </div>
  )
}

export default OrgEventsPanel
