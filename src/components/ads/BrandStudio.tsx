import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  Archive,
  ArrowUpRight,
  BarChart3,
  Building2,
  CheckCircle2,
  Clock,
  CreditCard,
  Layers,
  Megaphone,
  Pause,
  Pencil,
  Plus,
  QrCode,
  Send,
  ShieldCheck,
  Sparkles,
  Upload,
  X,
} from 'lucide-react'
import type { AdAnalytics } from '../../lib/ads'
import { CTA_LABELS, adMediaUrl } from '../../lib/ads'
import {
  AD_FORMATS,
  AD_PLACEMENTS,
  BRAND_CATEGORIES,
  CAMPAIGN_OBJECTIVES,
  EXIT_CLASS_LABELS,
  EXTENDED_STATUS_LABELS,
  getMyCampaignAnalytics,
  listMyBrands,
  listMyCampaigns,
  normalizeBrandHandle,
  resolveBrandLogoUrl,
  setMyCampaignPause,
  submitMyCampaignForReview,
  uploadBrandLogo,
  upsertMyBrand,
  validateBrandInput,
  type AdBrand,
  type AdExitClass,
  type BrandCategory,
  type MyCampaignRow,
} from '../../lib/brandMarketing'
import { buildBrandQrUrl } from '../../lib/qrCode'
import CampaignWizard from '../CampaignWizard'
import AdMediaPlayer from './AdMediaPlayer'
import QrCodeCard from './QrCodeCard'
import { PaymentCheckoutSheet } from '../organizations/PaymentCheckoutSheet'
import { fetchMyOrganizations, canManageOrg, type Organization } from '../../lib/organizations'
import { isPaymentsEnabled, startPaidCampaignOrder, type PaymentOrderRecord } from '../../lib/monetization'

type StudioTab = 'overview' | 'brand' | 'campaigns' | 'qr'

type BrandFormState = {
  id: string | null
  name: string
  handle: string
  category: BrandCategory
  tagline: string
  bio: string
  website_url: string
  instagram_handle: string
  contact_email: string
  contact_phone: string
  logo_path: string | null
  logo_url: string | null
  requestVerification: boolean
}

const EMPTY_BRAND_FORM: BrandFormState = {
  id: null,
  name: '',
  handle: '',
  category: 'cafe_food',
  tagline: '',
  bio: '',
  website_url: '',
  instagram_handle: '',
  contact_email: '',
  contact_phone: '',
  logo_path: null,
  logo_url: null,
  requestVerification: true,
}

function brandToForm(b: AdBrand): BrandFormState {
  return {
    id: b.id,
    name: b.name,
    handle: b.handle,
    category: b.category,
    tagline: b.tagline ?? '',
    bio: b.bio ?? '',
    website_url: b.website_url ?? '',
    instagram_handle: b.instagram_handle ?? '',
    contact_email: b.contact_email ?? '',
    contact_phone: b.contact_phone ?? '',
    logo_path: b.logo_path ?? null,
    logo_url: b.logo_url ?? null,
    requestVerification: b.verification_status === 'pending' || b.verification_status === 'verified',
  }
}

export function BrandStudio({
  isMember,
  onSignIn,
  onOpenBrandLanding,
  flash,
}: {
  isMember: boolean
  onSignIn?: () => void
  onOpenBrandLanding?: (slug: string, campaignId?: string | null) => void
  flash: (msg: string) => void
}) {
  const [tab, setTab] = useState<StudioTab>('overview')
  const [brands, setBrands] = useState<AdBrand[]>([])
  const [campaigns, setCampaigns] = useState<MyCampaignRow[]>([])
  const [activeBrandId, setActiveBrandId] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)

  const [creatingNewBrand, setCreatingNewBrand] = useState(false)
  const [brandForm, setBrandForm] = useState<BrandFormState>(EMPTY_BRAND_FORM)
  const [handleTouched, setHandleTouched] = useState(false)
  const [savingBrand, setSavingBrand] = useState(false)
  const [uploadingLogo, setUploadingLogo] = useState(false)
  const [brandFormError, setBrandFormError] = useState<string | null>(null)

  const [wizardMode, setWizardMode] = useState<
    | null
    | { kind: 'create' }
    | { kind: 'edit'; campaign: MyCampaignRow }
  >(null)

  const [analyticsTarget, setAnalyticsTarget] = useState<{
    campaign: MyCampaignRow
    data: AdAnalytics | null
    loading: boolean
    error: string | null
  } | null>(null)

  const [qrFocusCampaign, setQrFocusCampaign] = useState<MyCampaignRow | null>(null)
  const [myOrgs, setMyOrgs] = useState<Organization[]>([])
  const [fundTargetCampaign, setFundTargetCampaign] = useState<MyCampaignRow | null>(null)
  const [fundOrgId, setFundOrgId] = useState<string>('')
  const [fundRupees, setFundRupees] = useState('999')
  const [fundingBusy, setFundingBusy] = useState(false)
  const [fundCheckoutOrder, setFundCheckoutOrder] = useState<PaymentOrderRecord | null>(null)

  const refresh = useCallback(async () => {
    if (!isMember) {
      setLoading(false)
      return
    }
    setLoading(true)
    setLoadError(null)
    try {
      const [bRows, cRows, orgRows] = await Promise.all([
        listMyBrands(),
        listMyCampaigns(),
        fetchMyOrganizations(false).catch(() => [] as Organization[]),
      ])
      setBrands(bRows)
      setCampaigns(cRows)
      const adminOrgs = orgRows.filter(o => o.status === 'active' && canManageOrg(o.my_role))
      setMyOrgs(adminOrgs)
      setFundOrgId(prev => (prev && adminOrgs.some(o => o.id === prev) ? prev : adminOrgs[0]?.id ?? ''))
      setActiveBrandId(prev => {
        if (prev && bRows.some(b => b.id === prev)) return prev
        return bRows[0]?.id ?? null
      })
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not load Brand Studio.')
    } finally {
      setLoading(false)
    }
  }, [isMember])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const activeBrand = useMemo(
    () => brands.find(b => b.id === activeBrandId) ?? brands[0] ?? null,
    [brands, activeBrandId],
  )

  useEffect(() => {
    if (creatingNewBrand) return
    if (activeBrand) {
      setBrandForm(brandToForm(activeBrand))
      setHandleTouched(true)
    } else {
      setBrandForm(EMPTY_BRAND_FORM)
      setHandleTouched(false)
    }
  }, [activeBrand, creatingNewBrand])

  const brandCampaigns = useMemo(() => {
    if (!activeBrand) return campaigns
    return campaigns.filter(c => c.brand_id === activeBrand.id || !c.brand_id)
  }, [campaigns, activeBrand])

  const metrics = useMemo(() => {
    const activeCount = brandCampaigns.filter(c => c.status === 'active').length
    const reviewCount = brandCampaigns.filter(c => c.status === 'pending_review').length
    const imps = brandCampaigns.reduce((s, c) => s + Number(c.impressions_count || 0), 0)
    const clicks = brandCampaigns.reduce((s, c) => s + Number(c.clicks_count || 0), 0)
    const exits = brandCampaigns.reduce((s, c) => s + Number(c.exits_count || 0), 0)
    const qrScans = brandCampaigns.reduce((s, c) => s + Number(c.qr_scans_count || 0), 0) + Number(activeBrand?.qr_scans_count || 0)
    const ctr = imps > 0 ? Number(((clicks / imps) * 100).toFixed(2)) : 0
    const exitRate = imps > 0 ? Number(((exits / imps) * 100).toFixed(2)) : 0
    return { activeCount, reviewCount, imps, clicks, exits, qrScans, ctr, exitRate }
  }, [brandCampaigns, activeBrand])

  const handleSaveBrand = async (e: React.FormEvent) => {
    e.preventDefault()
    const issues = validateBrandInput({
      handle: brandForm.handle,
      name: brandForm.name,
      website_url: brandForm.website_url,
      contact_email: brandForm.contact_email,
    })
    if (issues.length > 0) {
      setBrandFormError(issues[0])
      return
    }
    setSavingBrand(true)
    setBrandFormError(null)
    try {
      const saved = await upsertMyBrand({
        id: brandForm.id,
        handle: brandForm.handle,
        name: brandForm.name,
        category: brandForm.category,
        tagline: brandForm.tagline,
        bio: brandForm.bio,
        website_url: brandForm.website_url,
        instagram_handle: brandForm.instagram_handle,
        contact_email: brandForm.contact_email,
        contact_phone: brandForm.contact_phone,
        logo_path: brandForm.logo_path,
        logo_url: brandForm.logo_url,
        requestVerification: brandForm.requestVerification,
      })
      setCreatingNewBrand(false)
      setActiveBrandId(saved.id)
      flash(brandForm.id ? 'Brand ID updated.' : `Brand ID @${saved.handle} created!`)
      await refresh()
      if (!brandForm.id) setTab('overview')
    } catch (err) {
      setBrandFormError(err instanceof Error ? err.message : 'Could not save Brand ID.')
    } finally {
      setSavingBrand(false)
    }
  }

  const handleUploadBrandLogo = async (file: File | null) => {
    if (!file || !activeBrand) return
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      flash('Brand logo must be a JPEG, PNG, or WebP image.')
      return
    }
    if (file.size > 5 * 1024 * 1024) {
      flash('Logo image must be 5 MB or smaller.')
      return
    }
    setUploadingLogo(true)
    try {
      const up = uploadBrandLogo(activeBrand.id, file)
      const res = await up.promise
      await upsertMyBrand({
        id: activeBrand.id,
        handle: activeBrand.handle,
        name: activeBrand.name,
        category: activeBrand.category,
        tagline: activeBrand.tagline,
        bio: activeBrand.bio,
        website_url: activeBrand.website_url,
        instagram_handle: activeBrand.instagram_handle,
        contact_email: activeBrand.contact_email,
        contact_phone: activeBrand.contact_phone,
        logo_path: res.path,
        logo_url: res.publicUrl,
      })
      flash('Brand logo uploaded.')
      await refresh()
    } catch (err) {
      flash(err instanceof Error ? err.message : 'Logo upload failed.')
    } finally {
      setUploadingLogo(false)
    }
  }

  const openAnalytics = async (campaign: MyCampaignRow) => {
    setAnalyticsTarget({ campaign, data: null, loading: true, error: null })
    try {
      const data = await getMyCampaignAnalytics(campaign.id)
      setAnalyticsTarget({ campaign, data, loading: false, error: null })
    } catch (err) {
      setAnalyticsTarget({
        campaign,
        data: null,
        loading: false,
        error: err instanceof Error ? err.message : 'Could not load analytics.',
      })
    }
  }

  const runCampaignAction = async (
    campaign: MyCampaignRow,
    action: 'submit' | 'pause' | 'archive',
  ) => {
    try {
      if (action === 'submit') {
        await submitMyCampaignForReview(campaign.id)
        flash(`"${campaign.name}" submitted for CAMPUS review.`)
      } else {
        await setMyCampaignPause(campaign.id, action)
        flash(action === 'pause' ? `Paused "${campaign.name}".` : `Archived "${campaign.name}".`)
      }
      await refresh()
    } catch (err) {
      flash(err instanceof Error ? err.message : 'Action failed.')
    }
  }

  if (!isMember) {
    return (
      <section className="ads-page brand-studio">
        <div className="brand-hero-card">
          <div className="brand-hero-copy">
            <p className="ad-eyebrow">CAMPUS Brand Marketing</p>
            <h2>Launch targeted campus campaigns & Brand QR Passes</h2>
            <p>
              Create your official Brand ID, generate trackable QR codes for fests, cafés, or clubs,
              and run college-targeted ads reviewed by CAMPUS moderators.
            </p>
            {onSignIn && (
              <button type="button" className="ad-primary" onClick={onSignIn}>
                Sign in to open Brand Studio
              </button>
            )}
          </div>
        </div>
      </section>
    )
  }

  if (wizardMode) {
    return (
      <CampaignWizard
        mode={wizardMode.kind === 'edit' ? 'edit' : 'create'}
        ownerMode="brand"
        brands={brands}
        defaultBrandId={activeBrand?.id ?? null}
        initialBrandCampaign={wizardMode.kind === 'edit' ? wizardMode.campaign : null}
        onSaved={async () => {
          setWizardMode(null)
          setTab('campaigns')
          await refresh()
        }}
        onCancel={() => setWizardMode(null)}
        flash={flash}
      />
    )
  }

  const startNewBrand = () => {
    setCreatingNewBrand(true)
    setBrandForm(EMPTY_BRAND_FORM)
    setHandleTouched(false)
    setBrandFormError(null)
    setTab('brand')
  }

  const activeBrandLogo = resolveBrandLogoUrl(activeBrand)
  const activeBrandQrUrl = activeBrand ? buildBrandQrUrl(activeBrand.qr_slug) : ''

  return (
    <section className="ads-page brand-studio" aria-label="CAMPUS Brand Studio">
      <header className="ads-head">
        <div>
          <p className="ad-eyebrow">CAMPUS Ads Manager</p>
          <h2 className="ads-title">
            <Megaphone size={21} aria-hidden="true"/> Brand Studio
          </h2>
          <p className="ads-sub">
            Create Brand IDs · Target colleges · Track QR scans & Ad Exit Classes
          </p>
        </div>

        <div className="brand-head-actions">
          {activeBrand && activeBrand.verification_status !== 'suspended' && (
            <button
              type="button"
              className="ads-create-button"
              onClick={() => setWizardMode({ kind: 'create' })}
            >
              <Plus size={15} aria-hidden="true"/> Create Campaign
            </button>
          )}
        </div>
      </header>

      {/* Brand Selector Switcher */}
      {brands.length > 0 && (
        <div className="brand-switcher-bar">
          <div className="brand-switcher-scroll">
            {brands.map(b => {
              const selected = !creatingNewBrand && b.id === activeBrand?.id
              const logo = resolveBrandLogoUrl(b)
              return (
                <button
                  key={b.id}
                  type="button"
                  className={`brand-pill${selected ? ' on' : ''}`}
                  onClick={() => {
                    setCreatingNewBrand(false)
                    setActiveBrandId(b.id)
                  }}
                >
                  {logo ? (
                    <img src={logo} alt="" />
                  ) : (
                    <span className="brand-pill-init">{b.name.slice(0, 2).toUpperCase()}</span>
                  )}
                  <span className="brand-pill-meta">
                    <b>{b.name}</b>
                    <small>@{b.handle}</small>
                  </span>
                  <span className={`brand-verif-dot ${b.verification_status}`} title={b.verification_status} />
                </button>
              )
            })}
            {brands.length < 5 && (
              <button type="button" className="brand-pill add" onClick={startNewBrand}>
                <Plus size={14} aria-hidden="true"/> New Brand ID
              </button>
            )}
          </div>
        </div>
      )}

      {loadError && <p className="ad-error" role="alert">{loadError}</p>}

      {/* Onboarding Banner when user has 0 Brand IDs */}
      {!loading && brands.length === 0 && (
        <div className="brand-hero-card">
          <div className="brand-hero-copy">
            <span className="brand-hero-badge"><Sparkles size={13}/> Step 1 of 2 · Brand Identity</span>
            <h3>Create your CAMPUS Brand ID</h3>
            <p>
              Just like Meta Business Suite, every advertiser on CAMPUS starts with a verified Brand ID.
              You get a scannable Brand QR Pass, college-targeted ad campaigns, and real-time exit &amp; engagement analytics.
            </p>
          </div>
        </div>
      )}

      {(brands.length > 0 || creatingNewBrand) && (
        <nav className="ads-tabs" aria-label="Brand Studio sections">
          {([
            ['overview', 'Overview', BarChart3],
            ['brand', 'Brand ID', Building2],
            ['campaigns', `Campaigns (${brandCampaigns.length})`, Layers],
            ['qr', 'QR & Flyers', QrCode],
          ] as const).map(([key, label, Icon]) => (
            <button
              key={key}
              type="button"
              className={tab === key ? 'on' : ''}
              onClick={() => setTab(key)}
            >
              <Icon size={14} aria-hidden="true"/> {label}
            </button>
          ))}
        </nav>
      )}

      {loading && <p className="ads-state" role="status">Loading your Brand Studio…</p>}

      {/* TAB: OVERVIEW */}
      {!loading && activeBrand && tab === 'overview' && !creatingNewBrand && (
        <>
          <div className="brand-verif-banner" data-status={activeBrand.verification_status}>
            <div>
              <b>
                {activeBrand.verification_status === 'verified' && (
                  <><ShieldCheck size={15}/> Verified Brand ID · @{activeBrand.handle}</>
                )}
                {activeBrand.verification_status === 'pending' && (
                  <><Clock size={15}/> Verification in progress · @{activeBrand.handle}</>
                )}
                {activeBrand.verification_status === 'unverified' && (
                  <><Building2 size={15}/> Standard Brand ID · @{activeBrand.handle}</>
                )}
                {activeBrand.verification_status === 'suspended' && (
                  <><AlertTriangle size={15}/> Brand ID suspended · @{activeBrand.handle}</>
                )}
              </b>
              <p>
                {activeBrand.verification_status === 'verified'
                  ? 'Your verified badge appears on every Sponsored Card, Brand Sheet, and QR Pass.'
                  : activeBrand.verification_status === 'suspended'
                    ? (activeBrand.verification_note || 'Contact CAMPUS admins for reinstatement.')
                    : 'All self-serve campaigns are checked by CAMPUS moderators before serving to students.'}
              </p>
            </div>
            <button
              type="button"
              className="ad-secondary"
              onClick={() => onOpenBrandLanding?.(activeBrand.qr_slug)}
            >
              Preview Brand Page <ArrowUpRight size={14}/>
            </button>
          </div>

          <div className="ads-tiles brand-tiles">
            <div className="ads-tile">
              <span className="ads-tile-value">{metrics.activeCount}</span>
              <span className="ads-tile-label">Active campaigns</span>
              <span className="ads-tile-hint">{metrics.reviewCount} pending review</span>
            </div>
            <div className="ads-tile">
              <span className="ads-tile-value">{metrics.imps.toLocaleString()}</span>
              <span className="ads-tile-label">Impressions</span>
              <span className="ads-tile-hint">50%+ viewed ≥ 1s</span>
            </div>
            <div className="ads-tile">
              <span className="ads-tile-value">{metrics.clicks.toLocaleString()}</span>
              <span className="ads-tile-label">CTA Clicks</span>
              <span className="ads-tile-hint">CTR {metrics.ctr}%</span>
            </div>
            <div className="ads-tile">
              <span className="ads-tile-value">{metrics.qrScans.toLocaleString()}</span>
              <span className="ads-tile-label">QR Scans</span>
              <span className="ads-tile-hint">Offline + link opens</span>
            </div>
            <div className="ads-tile">
              <span className="ads-tile-value">{metrics.exitRate}%</span>
              <span className="ads-tile-label">Ad Exit Rate</span>
              <span className="ads-tile-hint">{metrics.exits} hides/reports</span>
            </div>
          </div>

          <div className="brand-overview-split">
            <QrCodeCard
              title={activeBrand.name}
              subtitle={activeBrand.tagline || BRAND_CATEGORIES[activeBrand.category]?.label}
              handle={activeBrand.handle}
              verified={activeBrand.verification_status === 'verified'}
              url={activeBrandQrUrl}
              scanCount={activeBrand.qr_scans_count}
              logoUrl={activeBrandLogo}
              badgeLabel="Brand Hub QR"
              compact
              onPreview={() => onOpenBrandLanding?.(activeBrand.qr_slug)}
              flash={flash}
            />

            <div className="brand-quick-panel">
              <h4>Campaign Pipeline</h4>
              {brandCampaigns.length === 0 ? (
                <div className="brand-empty-inline">
                  <p>No campaigns launched under <b>{activeBrand.name}</b> yet.</p>
                  <button
                    type="button"
                    className="ad-primary"
                    onClick={() => setWizardMode({ kind: 'create' })}
                  >
                    <Plus size={14}/> Launch first campaign
                  </button>
                </div>
              ) : (
                <ul className="ads-mini-list" style={{ margin: 0 }}>
                  {brandCampaigns.slice(0, 4).map(c => (
                    <li key={c.id}>
                      <button type="button" onClick={() => void openAnalytics(c)}>
                        <span className={`ads-status st-${c.status}`}>{EXTENDED_STATUS_LABELS[c.status]}</span>
                        <b>{c.name}</b>
                        <span>{c.impressions_count.toLocaleString()} imps · {c.clicks_count.toLocaleString()} clicks</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </>
      )}

      {/* TAB: BRAND ID PROFILE (or onboarding create form when 0 brands) */}
      {!loading && (tab === 'brand' || brands.length === 0 || creatingNewBrand) && (
        <div className="brand-editor-grid">
          <form className="brand-form-card" onSubmit={handleSaveBrand}>
            <div className="brand-form-head">
              <div>
                <h3>{brandForm.id ? `Edit @${brandForm.handle}` : 'Create Brand ID'}</h3>
                <p>Shown on sponsored headers, QR passes, and your public CAMPUS Brand card.</p>
              </div>
              {creatingNewBrand && brands.length > 0 && (
                <button
                  type="button"
                  className="ad-secondary"
                  onClick={() => setCreatingNewBrand(false)}
                >
                  Cancel
                </button>
              )}
            </div>

            {brandFormError && <p className="ad-error" style={{ margin: 0 }} role="alert">{brandFormError}</p>}

            {brandForm.id && activeBrand && (
              <div className="brand-logo-uploader">
                {activeBrandLogo ? (
                  <img className="brand-logo-preview" src={activeBrandLogo} alt={activeBrand.name} />
                ) : (
                  <span className="brand-logo-preview fallback">{activeBrand.name.slice(0, 2).toUpperCase()}</span>
                )}
                <div>
                  <b>Brand Avatar / Logo</b>
                  <small>Square PNG, JPEG, or WebP (≤ 5 MB)</small>
                </div>
                <label className="ad-action" style={{ cursor: uploadingLogo ? 'wait' : 'pointer' }}>
                  <Upload size={13} aria-hidden="true"/> {uploadingLogo ? 'Uploading…' : 'Upload Logo'}
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    hidden
                    disabled={uploadingLogo}
                    onChange={e => void handleUploadBrandLogo(e.target.files?.[0] ?? null)}
                  />
                </label>
              </div>
            )}

            <div className="ad-field-pair">
              <label className="ad-field">
                <span>Brand / Business Name *</span>
                <input
                  value={brandForm.name}
                  maxLength={80}
                  placeholder="e.g. BrewLab Coffee"
                  onChange={e => {
                    const nextName = e.target.value
                    setBrandForm(prev => ({
                      ...prev,
                      name: nextName,
                      handle: !handleTouched && !prev.id ? normalizeBrandHandle(nextName) : prev.handle,
                    }))
                  }}
                />
              </label>
              <label className="ad-field">
                <span>Brand Handle *</span>
                <input
                  value={brandForm.handle}
                  maxLength={32}
                  placeholder="e.g. brewlab_pune"
                  onChange={e => {
                    setHandleTouched(true)
                    setBrandForm(prev => ({ ...prev, handle: normalizeBrandHandle(e.target.value) }))
                  }}
                />
                <small>Unique URL handle: #brand/{brandForm.handle || 'your_brand'}</small>
              </label>
            </div>

            <div className="ad-field-pair">
              <label className="ad-field">
                <span>Category *</span>
                <select
                  value={brandForm.category}
                  onChange={e => setBrandForm(prev => ({ ...prev, category: e.target.value as BrandCategory }))}
                >
                  {(Object.keys(BRAND_CATEGORIES) as BrandCategory[]).map(cat => (
                    <option key={cat} value={cat}>{BRAND_CATEGORIES[cat].label}</option>
                  ))}
                </select>
              </label>
              <label className="ad-field">
                <span>Tagline</span>
                <input
                  value={brandForm.tagline}
                  maxLength={140}
                  placeholder="e.g. Student espresso bar 2 mins from main gate"
                  onChange={e => setBrandForm(prev => ({ ...prev, tagline: e.target.value }))}
                />
              </label>
            </div>

            <label className="ad-field">
              <span>About Brand / Showcase Bio</span>
              <textarea
                rows={3}
                maxLength={500}
                value={brandForm.bio}
                placeholder="Tell students what you offer, campus perks, timings, or event info…"
                onChange={e => setBrandForm(prev => ({ ...prev, bio: e.target.value }))}
              />
            </label>

            <div className="ad-field-pair">
              <label className="ad-field">
                <span>Website / Store URL</span>
                <input
                  type="url"
                  value={brandForm.website_url}
                  placeholder="https://…"
                  onChange={e => setBrandForm(prev => ({ ...prev, website_url: e.target.value }))}
                />
              </label>
              <label className="ad-field">
                <span>Instagram Handle</span>
                <input
                  value={brandForm.instagram_handle}
                  maxLength={40}
                  placeholder="@brewlab.campus"
                  onChange={e => setBrandForm(prev => ({ ...prev, instagram_handle: e.target.value }))}
                />
              </label>
            </div>

            <div className="ad-field-pair">
              <label className="ad-field">
                <span>Business Contact Email</span>
                <input
                  type="email"
                  value={brandForm.contact_email}
                  placeholder="hello@brand.com"
                  onChange={e => setBrandForm(prev => ({ ...prev, contact_email: e.target.value }))}
                />
              </label>
              <label className="ad-field">
                <span>Contact Phone / WhatsApp</span>
                <input
                  type="tel"
                  value={brandForm.contact_phone}
                  maxLength={24}
                  placeholder="+91 98…"
                  onChange={e => setBrandForm(prev => ({ ...prev, contact_phone: e.target.value }))}
                />
              </label>
            </div>

            <label className="brand-qr-toggle">
              <input
                type="checkbox"
                checked={brandForm.requestVerification}
                onChange={e => setBrandForm(prev => ({ ...prev, requestVerification: e.target.checked }))}
              />
              <span>
                <b><CheckCircle2 size={14} aria-hidden="true"/> Request CAMPUS Brand Verification</b>
                <small>Verified brands receive a trust badge on sponsored ads &amp; QR cards after admin check.</small>
              </span>
            </label>

            <div className="brand-form-actions">
              <button type="submit" className="ad-primary" disabled={savingBrand}>
                {savingBrand ? 'Saving Brand ID…' : brandForm.id ? 'Save Brand Changes' : 'Create Brand ID'}
              </button>
            </div>
          </form>

          {activeBrand && !creatingNewBrand && (
            <QrCodeCard
              title={activeBrand.name}
              subtitle={activeBrand.tagline || BRAND_CATEGORIES[activeBrand.category].label}
              handle={activeBrand.handle}
              verified={activeBrand.verification_status === 'verified'}
              url={activeBrandQrUrl}
              scanCount={activeBrand.qr_scans_count}
              logoUrl={activeBrandLogo}
              badgeLabel="Live Brand QR Sticker"
              onPreview={() => onOpenBrandLanding?.(activeBrand.qr_slug)}
              flash={flash}
            />
          )}
        </div>
      )}

      {/* TAB: CAMPAIGNS */}
      {!loading && activeBrand && tab === 'campaigns' && !creatingNewBrand && (
        brandCampaigns.length === 0 ? (
          <p className="ads-state">
            No campaigns under <b>{activeBrand.name}</b> yet.
            {activeBrand.verification_status !== 'suspended' && (
              <>
                {' '}Click{' '}
                <button type="button" className="ad-action inline" onClick={() => setWizardMode({ kind: 'create' })}>
                  Create Campaign
                </button>{' '}
                to design your first targeted CAMPUS ad.
              </>
            )}
          </p>
        ) : (
          <ul className="ads-campaign-cards">
            {brandCampaigns.map(c => {
              const thumb = adMediaUrl(c.creative_thumb_path ?? c.creative_path)
              const ctr = c.impressions_count > 0
                ? ((c.clicks_count / c.impressions_count) * 100).toFixed(2)
                : '0.00'
              const editable = c.status === 'draft' || c.status === 'rejected' || c.status === 'paused'
              return (
                <li key={c.id} className="ads-campaign-card">
                  <div className="ads-campaign-top">
                    <div className="ads-creative-thumb">
                      {thumb
                        ? <AdMediaPlayer
                            kind={c.creative_kind === 'video' && !c.creative_thumb_path ? 'video' : 'image'}
                            src={thumb}
                            alt=""
                            className=""
                            width={240}
                            controls={false}
                          />
                        : <span className="ads-creative-empty">No media</span>}
                    </div>
                    <div className="ads-campaign-id">
                      <span className={`ads-status st-${c.status}`}>{EXTENDED_STATUS_LABELS[c.status]}</span>
                      <b>{c.name}</b>
                      <span className="ads-advertiser">
                        {(c.ad_format && AD_FORMATS[c.ad_format]?.label) || 'Image Ad'} ·{' '}
                        {CAMPAIGN_OBJECTIVES[c.objective]?.label || c.objective} · {CTA_LABELS[c.cta]} ·{' '}
                        {c.placements.map(pl => AD_PLACEMENTS[pl]?.label || pl).join(' / ')}
                      </span>
                    </div>
                  </div>

                  {c.status === 'rejected' && c.review_status_note && (
                    <p className="ad-error" style={{ margin: 0 }}>
                      <AlertTriangle size={14} aria-hidden="true"/> Reviewer note: {c.review_status_note}
                    </p>
                  )}

                  <div className="ads-campaign-metrics brand-metrics-5">
                    <span><i>Impressions</i><b>{c.impressions_count.toLocaleString()}</b></span>
                    <span><i>Clicks</i><b>{c.clicks_count.toLocaleString()}</b></span>
                    <span><i>CTR</i><b>{ctr}%</b></span>
                    <span><i>QR Scans</i><b>{c.qr_scans_count.toLocaleString()}</b></span>
                    <span><i>Exits</i><b>{c.exits_count.toLocaleString()}</b></span>
                  </div>

                  <div className="ads-campaign-meta">
                    <span>{new Date(c.start_at).toLocaleDateString()} → {new Date(c.end_at).toLocaleDateString()}</span>
                    <div className="college-chips">
                      {c.colleges.slice(0, 4).map(col => (
                        <span key={col.id} className="college-chip static">{col.short_name || col.name}</span>
                      ))}
                      {c.colleges.length > 4 && (
                        <span className="college-chip static">+{c.colleges.length - 4} more</span>
                      )}
                    </div>
                  </div>

                  <div className="ads-campaign-actions">
                    {editable && (
                      <>
                        <button
                          type="button"
                          className="ad-action"
                          onClick={() => setWizardMode({ kind: 'edit', campaign: c })}
                        >
                          <Pencil size={13}/> Edit
                        </button>
                        <button
                          type="button"
                          className="ad-action"
                          onClick={() => void runCampaignAction(c, 'submit')}
                        >
                          <Send size={13}/> Submit for review
                        </button>
                        {isPaymentsEnabled() && myOrgs.length > 0 && (
                          <button
                            type="button"
                            className="ad-action"
                            onClick={() => setFundTargetCampaign(c)}
                          >
                            <CreditCard size={13}/> Fund Budget
                          </button>
                        )}
                      </>
                    )}
                    {(c.status === 'active' || c.status === 'scheduled' || c.status === 'pending_review') && (
                      <button
                        type="button"
                        className="ad-action"
                        onClick={() => void runCampaignAction(c, 'pause')}
                      >
                        <Pause size={13}/> Pause
                      </button>
                    )}
                    {(c.status === 'draft' || c.status === 'paused' || c.status === 'rejected' || c.status === 'completed') && (
                      <button
                        type="button"
                        className="ad-action"
                        onClick={() => void runCampaignAction(c, 'archive')}
                      >
                        <Archive size={13}/> Archive
                      </button>
                    )}
                    <button type="button" className="ad-action" onClick={() => void openAnalytics(c)}>
                      <BarChart3 size={13}/> Insights &amp; Exits
                    </button>
                    {c.qr_enabled && c.qr_slug && (
                      <button type="button" className="ad-action" onClick={() => setQrFocusCampaign(c)}>
                        <QrCode size={13}/> QR Pass
                      </button>
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
        )
      )}

      {/* TAB: QR & FLYERS */}
      {!loading && activeBrand && tab === 'qr' && !creatingNewBrand && (
        <div className="brand-qr-grid">
          <QrCodeCard
            title={activeBrand.name}
            subtitle="Main Brand Showcase & Active Offers Hub"
            handle={activeBrand.handle}
            verified={activeBrand.verification_status === 'verified'}
            url={activeBrandQrUrl}
            scanCount={activeBrand.qr_scans_count}
            logoUrl={activeBrandLogo}
            badgeLabel="Official Brand QR"
            onPreview={() => onOpenBrandLanding?.(activeBrand.qr_slug)}
            flash={flash}
          />
          {brandCampaigns
            .filter(c => c.qr_enabled && c.qr_slug && c.status !== 'archived')
            .map(c => (
              <QrCodeCard
                key={c.id}
                title={c.name}
                subtitle={`${CAMPAIGN_OBJECTIVES[c.objective]?.label ?? 'Campaign'} · ${EXTENDED_STATUS_LABELS[c.status]}`}
                handle={activeBrand.handle}
                verified={activeBrand.verification_status === 'verified'}
                url={buildBrandQrUrl(c.qr_slug!, c.id)}
                scanCount={c.qr_scans_count}
                logoUrl={activeBrandLogo}
                badgeLabel="Campaign QR Pass"
                compact
                onPreview={() => onOpenBrandLanding?.(c.qr_slug!, c.id)}
                flash={flash}
              />
            ))}
        </div>
      )}

      {/* CAMPAIGN INSIGHTS & EXIT CLASS MODAL */}
      {analyticsTarget && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Campaign insights">
          <div className="modal-card brand-insights-modal">
            <div className="modal-head">
              <div>
                <p className="ad-eyebrow">Campaign Insights &amp; Quality</p>
                <h3>{analyticsTarget.campaign.name}</h3>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="Close insights"
                onClick={() => setAnalyticsTarget(null)}
              >
                <X size={18}/>
              </button>
            </div>

            {analyticsTarget.loading && <p className="ads-state">Loading performance &amp; exit breakdown…</p>}
            {analyticsTarget.error && <p className="ad-error">{analyticsTarget.error}</p>}
            {analyticsTarget.data && (
              <div className="brand-insights-body">
                <div className="ads-campaign-metrics brand-metrics-5">
                  <span><i>Impressions</i><b>{analyticsTarget.data.impressions.toLocaleString()}</b></span>
                  <span><i>Clicks</i><b>{analyticsTarget.data.clicks.toLocaleString()}</b></span>
                  <span><i>CTR</i><b>{analyticsTarget.data.ctr}%</b></span>
                  <span><i>QR Scans</i><b>{(analyticsTarget.data.qr_scans ?? 0).toLocaleString()}</b></span>
                  <span><i>Exit Rate</i><b>{analyticsTarget.data.exit_rate ?? 0}%</b></span>
                </div>

                <div className="ads-detail-block">
                  <b>Ad Exit Class Breakdown (Viewer Feedback)</b>
                  {!analyticsTarget.data.by_exit_class?.length ? (
                    <p className="ad-fineprint">Zero ad hides or negative exit feedback recorded yet.</p>
                  ) : (
                    <ul className="exit-breakdown-list">
                      {analyticsTarget.data.by_exit_class.map(row => {
                        const totalExits = Math.max(1, analyticsTarget.data!.exits ?? 1)
                        const pct = Math.round((row.count / totalExits) * 100)
                        const label = EXIT_CLASS_LABELS[row.exit_class as AdExitClass] || row.exit_class
                        return (
                          <li key={row.exit_class}>
                            <span>{label}</span>
                            <div className="exit-bar-track"><i style={{ width: `${pct}%` }}/></div>
                            <b>{row.count} ({pct}%)</b>
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </div>

                <div className="ads-detail-block">
                  <b>By Targeted College</b>
                  {analyticsTarget.data.by_college.length === 0 ? (
                    <p className="ad-fineprint">No college impressions recorded yet.</p>
                  ) : (
                    <table className="ads-table">
                      <thead>
                        <tr><th>College</th><th>Imps</th><th>Clicks</th><th>CTR</th></tr>
                      </thead>
                      <tbody>
                        {analyticsTarget.data.by_college.map(c => (
                          <tr key={c.college}>
                            <td>{c.college}</td>
                            <td>{c.impressions}</td>
                            <td>{c.clicks}</td>
                            <td>{c.ctr}%</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* FOCUSED CAMPAIGN QR MODAL */}
      {qrFocusCampaign && activeBrand && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Campaign QR Code">
          <div className="modal-card brand-qr-modal">
            <div className="modal-head">
              <h3>{qrFocusCampaign.name} · QR Pass</h3>
              <button type="button" className="icon-button" onClick={() => setQrFocusCampaign(null)} aria-label="Close QR">
                <X size={18}/>
              </button>
            </div>
            <QrCodeCard
              title={qrFocusCampaign.name}
              subtitle={qrFocusCampaign.headline}
              handle={activeBrand.handle}
              verified={activeBrand.verification_status === 'verified'}
              url={buildBrandQrUrl(qrFocusCampaign.qr_slug || activeBrand.qr_slug, qrFocusCampaign.id)}
              scanCount={qrFocusCampaign.qr_scans_count}
              logoUrl={activeBrandLogo}
              badgeLabel="Campaign QR Pass"
              onPreview={() => {
                const slug = qrFocusCampaign.qr_slug || activeBrand.qr_slug
                setQrFocusCampaign(null)
                onOpenBrandLanding?.(slug, qrFocusCampaign.id)
              }}
              flash={flash}
            />
          </div>
        </div>
      )}

      {isPaymentsEnabled() && fundTargetCampaign && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Fund Sponsored Campaign">
          <form
            className="org-card careers-checkout-modal careers-editor-form"
            onSubmit={e => {
              e.preventDefault()
              if (!fundOrgId) return
              setFundingBusy(true)
              const budgetPaise = Math.max(10000, Math.round(Number(fundRupees || '999') * 100))
              void startPaidCampaignOrder({
                campaignId: fundTargetCampaign.id,
                orgId: fundOrgId,
                budgetMinor: budgetPaise,
              })
                .then(ord => {
                  setFundTargetCampaign(null)
                  setFundCheckoutOrder(ord)
                })
                .catch(err => flash(err instanceof Error ? err.message : 'Could not initiate campaign payment.'))
                .finally(() => setFundingBusy(false))
            }}
          >
            <div className="org-section-head">
              <h4><CreditCard size={15}/> Fund Campaign: {fundTargetCampaign.name}</h4>
              <button type="button" className="org-btn-secondary" onClick={() => setFundTargetCampaign(null)}>
                <X size={14}/> Close
              </button>
            </div>
            <label className="careers-field">
              <span>Billing Organization</span>
              <select value={fundOrgId} onChange={e => setFundOrgId(e.target.value)} required>
                {myOrgs.map(o => (
                  <option key={o.id} value={o.id}>{o.name}</option>
                ))}
              </select>
            </label>
            <label className="careers-field">
              <span>Campaign Budget (INR, min ₹100)</span>
              <input
                type="number"
                min={100}
                step="1"
                value={fundRupees}
                onChange={e => setFundRupees(e.target.value)}
                required
              />
            </label>
            <button type="submit" className="org-btn-primary careers-full-btn" disabled={fundingBusy}>
              {fundingBusy ? 'Preparing Order...' : 'Proceed to Checkout'}
            </button>
          </form>
        </div>
      )}

      {isPaymentsEnabled() && (
        <PaymentCheckoutSheet
          order={fundCheckoutOrder}
          title="Campaign Budget Checkout"
          onClose={() => setFundCheckoutOrder(null)}
          onVerified={() => {
            setFundCheckoutOrder(null)
            void refresh()
          }}
          notify={flash}
        />
      )}
    </section>
  )
}

export default BrandStudio
