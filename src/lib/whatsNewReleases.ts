/**
 * Configuration-driven What's New release announcements & interactive tour steps.
 *
 * HOW TO ADD A FUTURE RELEASE:
 * 1. Prepend a new entry at the top of `WHATS_NEW_RELEASES` with a unique `releaseId`
 *    (e.g. `'2027.01-marketplace-photos'`).
 * 2. List only live, user-visible improvements. Never advertise backend-only
 *    changes or features behind disabled runtime flags.
 * 3. Use `isAvailable(ctx)` predicates on highlights and `tourSteps` so gated or
 *    logged-out-unavailable modules are automatically omitted.
 * 4. Add a matching `data-tour="<key>"` attribute on any new live DOM container
 *    referenced by `targetSelector`.
 */

export type TourEligibilityContext = {
  isAuthenticated: boolean
  configured: boolean
  marketplaceMediaEnabled: boolean
  paymentsEnabled: boolean
  careerResumeDownloadsReady: boolean
}

export type WhatsNewIconKey =
  | 'marketplace'
  | 'workspaces'
  | 'events'
  | 'careers'
  | 'notifications'
  | 'communities'

export interface WhatsNewHighlight {
  id: string
  icon: WhatsNewIconKey
  title: string
  summary: string
  badge?: string
  accent: 'indigo' | 'violet' | 'pink' | 'emerald'
  isAvailable?: (ctx: TourEligibilityContext) => boolean
}

export interface WhatsNewTourStep {
  id: string
  navTarget: string
  targetSelector: string
  fallbackSelector?: string
  title: string
  description: string
  honestNote?: string
  preferredPlacement?: 'bottom' | 'top' | 'auto'
  isAvailable?: (ctx: TourEligibilityContext) => boolean
}

export interface WhatsNewRelease {
  /** Unique immutable identifier for this announcement wave. */
  releaseId: string
  /** Human-readable version pill (matches APK/OTA/web wave, never hardcoded package.json 1.0.0). */
  versionLabel: string
  publishedLabel: string
  badge: string
  headline: string
  subtitle: string
  primaryCta: string
  secondaryCta: string
  highlights: WhatsNewHighlight[]
  tourSteps: WhatsNewTourStep[]
}

export const WHATS_NEW_RELEASES: readonly WhatsNewRelease[] = [
  {
    releaseId: '2026.12-pilot',
    versionLabel: 'CAMPUS 2026.12',
    publishedLabel: 'Major Release',
    badge: 'What’s New',
    headline: 'CAMPUS JUST GOT A MAJOR UPGRADE.',
    subtitle: "Your campus experience is getting better. Discover what's new and explore everything we've built.",
    primaryCta: "Explore What's New",
    secondaryCta: 'Maybe Later',
    highlights: [
      {
        id: 'hl-marketplace',
        icon: 'marketplace',
        title: 'Offline Student Marketplace',
        summary: 'Discover campus listings, save favourites, and chat with sellers to inspect items and complete deals offline.',
        badge: 'Offline Deals',
        accent: 'indigo',
        isAvailable: ctx => ctx.configured,
      },
      {
        id: 'hl-workspaces',
        icon: 'workspaces',
        title: 'Organization Workspaces',
        summary: 'Switch between your student profile and verified clubs, placement cells, committees, or company workspaces.',
        badge: 'Free Tier',
        accent: 'violet',
        isAvailable: ctx => ctx.isAuthenticated,
      },
      {
        id: 'hl-events',
        icon: 'events',
        title: 'Campus Events & Free Passes',
        summary: 'Browse fests and workshops filtered by college, club, or official organizer with instant free RSVP passes.',
        accent: 'pink',
      },
      {
        id: 'hl-careers',
        icon: 'careers',
        title: 'CAMPUS Careers & Applications',
        summary: 'Explore campus roles, submit in-app applications with links and notes, and track interview updates cleanly.',
        accent: 'indigo',
      },
      {
        id: 'hl-notifications',
        icon: 'notifications',
        title: 'Grouped Notification Center',
        summary: 'Faster filtering across mentions, communities, and events with accurate unread counters everywhere.',
        accent: 'emerald',
        isAvailable: ctx => ctx.isAuthenticated,
      },
      {
        id: 'hl-communities',
        icon: 'communities',
        title: 'Instant Communities & Chat',
        summary: 'Jump into Feed, Chat, Resources, and Events immediately with layered local caching and refined chat.',
        accent: 'violet',
      },
    ],
    tourSteps: [
      {
        id: 'step-marketplace',
        navTarget: 'Marketplace',
        targetSelector: '[data-tour="marketplace-overview"]',
        fallbackSelector: '.mk-page',
        title: 'Student Marketplace (Offline Deals)',
        description:
          'Browse campus listings, filter by category or college, save items, and message sellers directly. Meet in person, inspect the product, and settle offline.',
        honestNote:
          'CAMPUS does not collect or process payments — all deals are completed directly offline between students.',
        preferredPlacement: 'bottom',
        isAvailable: ctx => ctx.configured,
      },
      {
        id: 'step-workspaces',
        navTarget: 'Org Studio',
        targetSelector: '[data-tour="org-studio-hero"]',
        fallbackSelector: '.org-studio',
        title: 'Organization Workspaces',
        description:
          'Create or join official workspaces for college clubs, committees, placement cells, or companies, and manage team memberships on the free tier.',
        preferredPlacement: 'bottom',
        isAvailable: ctx => ctx.isAuthenticated,
      },
      {
        id: 'step-events',
        navTarget: 'Events',
        targetSelector: '[data-tour="events-header"]',
        fallbackSelector: '.events-page',
        title: 'Events & Free Passes',
        description:
          'Discover hackathons, fests, and workshops by organizer type, RSVP in one tap, and manage your free event passes.',
        preferredPlacement: 'bottom',
      },
      {
        id: 'step-careers',
        navTarget: 'Opportunities',
        targetSelector: '[data-tour="careers-overview"]',
        fallbackSelector: '.careers-page',
        title: 'CAMPUS Careers & Pipelines',
        description:
          'Discover internships and campus openings, apply with cover notes and links, and track every stage from review to interview.',
        honestNote:
          'Note: private resume file downloads are currently paused until our remaining server rollout finishes.',
        preferredPlacement: 'bottom',
      },
      {
        id: 'step-notifications',
        navTarget: 'Notifications',
        targetSelector: '[data-tour="notifications-head"]',
        fallbackSelector: '.nc-page',
        title: 'Sharper Notification Center',
        description:
          'Stay on top of mentions, chats, events, and community activity with grouped rows and accurate unread badge counts.',
        preferredPlacement: 'bottom',
        isAvailable: ctx => ctx.isAuthenticated,
      },
      {
        id: 'step-communities',
        navTarget: 'Communities',
        targetSelector: '[data-tour="communities-head"]',
        fallbackSelector: '.communities-page',
        title: 'Communities & Instant Chat',
        description:
          'Explore clubs and dorm spaces that open immediately from local cache, with cleaner mobile Community Chat navigation.',
        preferredPlacement: 'bottom',
      },
    ],
  },
]

export function getLatestWhatsNewRelease(): WhatsNewRelease {
  return WHATS_NEW_RELEASES[0]
}

export function getEligibleHighlights(
  release: WhatsNewRelease,
  ctx: TourEligibilityContext,
): WhatsNewHighlight[] {
  return release.highlights.filter(item => (item.isAvailable ? item.isAvailable(ctx) : true))
}

export function getEligibleTourSteps(
  release: WhatsNewRelease,
  ctx: TourEligibilityContext,
): WhatsNewTourStep[] {
  return release.tourSteps.filter(step => (step.isAvailable ? step.isAvailable(ctx) : true))
}
