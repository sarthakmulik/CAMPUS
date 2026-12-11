import { useEffect, useMemo, useRef, useState } from 'react'
import { Film, Image as ImageIcon, Layers, Play, Plus, QrCode, ShieldCheck, ShoppingBag, Sparkles, Trash2, X } from 'lucide-react'
import type {
  AdCampaignDetail,
  AdCollectionItem,
  AdCollegeChip,
  AdCreativeSlide,
  AdFormat,
  CampaignStatus,
  CtaKey,
} from '../lib/ads'
import {
  CTA_LABELS,
  attachAdCreative,
  adMediaUrl,
  createAdCampaign,
  setAdCampaignStatus,
  setAdCampaignTargets,
  updateAdCampaign,
} from '../lib/ads'
import {
  AD_FORMATS,
  AD_PLACEMENTS,
  CAMPAIGN_OBJECTIVES,
  attachMyCampaignCreative,
  createBrandCampaign,
  resolveBrandLogoUrl,
  setMyCampaignTargets,
  submitMyCampaignForReview,
  updateMyCampaign,
  type AdBrand,
  type AdPlacement,
  type CampaignObjective,
  type MyCampaignRow,
} from '../lib/brandMarketing'
import { uploadAdImageAsset, uploadAdVideoAsset, type AdMediaProvider } from '../lib/adMediaUpload'
import { canEncodeSlideshowVideo, renderSlideshowToVideo, type SlideshowTransition } from '../lib/slideshowEncoder'
import { probeVideo } from '../lib/media'
import type { UploadStage } from '../services/mediaUploadService'
import CollegePicker from './CollegePicker'

const MAX_CREATIVE_BYTES = 50 * 1024 * 1024 // Backblaze B2 supports up to 50 MB compressed video
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp'])
const VIDEO_TYPES = new Set(['video/mp4', 'video/webm', 'video/quicktime'])
const STEPS = ['Details', 'Creative', 'Colleges', 'Schedule', 'Review'] as const

type Draft = {
  brandId: string
  adFormat: AdFormat
  objective: CampaignObjective
  placements: AdPlacement[]
  qrEnabled: boolean
  name: string
  advertiserName: string
  headline: string
  description: string
  cta: CtaKey
  destinationUrl: string
  logoUrl: string
  contactName: string
  contactEmail: string
  contactPhone: string
  reference: string
  budget: string
  startAt: string
  endAt: string
  publishAs: 'schedule' | 'now' | 'review' | 'draft'
}

type PickedCreative = {
  file: File
  kind: 'image' | 'video'
  previewUrl: string
  durationSeconds: number | null
}

type LocalSlideItem = {
  id: string
  kind: 'image' | 'video'
  file: File | null
  previewUrl: string
  existingUrl?: string | null
  existingThumbUrl?: string | null
  storageProvider?: 'imagekit' | 'b2' | 'supabase'
  durationSeconds?: number | null
  headline: string
  destinationUrl: string
}

type LocalCollectionItem = {
  id: string
  title: string
  price: string
  badge: string
  destinationUrl: string
  file: File | null
  previewUrl: string
  existingUrl?: string | null
}

const EMPTY_DRAFT: Draft = {
  brandId: '',
  adFormat: 'image',
  objective: 'traffic',
  placements: ['feed', 'discover'],
  qrEnabled: true,
  name: '',
  advertiserName: '',
  headline: '',
  description: '',
  cta: 'learn_more',
  destinationUrl: '',
  logoUrl: '',
  contactName: '',
  contactEmail: '',
  contactPhone: '',
  reference: '',
  budget: '',
  startAt: '',
  endAt: '',
  publishAs: 'schedule',
}

function isoToLocalInput(iso: string | null | undefined): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function urlOk(value: string): boolean {
  try {
    const url = new URL(value.trim())
    return (url.protocol === 'https:' || url.protocol === 'http:') && /^https?:\/\/[^\s]+$/.test(value.trim())
  } catch {
    return false
  }
}

function formatIcon(fmt: AdFormat) {
  switch (fmt) {
    case 'image': return <ImageIcon size={15} aria-hidden="true"/>
    case 'video': return <Film size={15} aria-hidden="true"/>
    case 'carousel': return <Layers size={15} aria-hidden="true"/>
    case 'slideshow': return <Sparkles size={15} aria-hidden="true"/>
    case 'collection': return <ShoppingBag size={15} aria-hidden="true"/>
    case 'story': return <Play size={15} aria-hidden="true"/>
    case 'reels': return <Film size={15} aria-hidden="true"/>
  }
}

function stageLabel(stage: UploadStage | 'slideshow', pct: number): string {
  switch (stage) {
    case 'validating': return 'Validating creative…'
    case 'compressing': return 'Optimizing media for fast loading…'
    case 'slideshow': return `Generating animated slideshow… ${pct}%`
    case 'thumbnail': return 'Creating video poster thumbnail…'
    case 'uploading': return `Uploading creative… ${pct}%`
    case 'done': return 'Upload complete!'
  }
}

function defaultSchedulePair(): { startAt: string; endAt: string } {
  const start = new Date(Date.now() + 60 * 60 * 1000)
  start.setMinutes(0, 0, 0)
  const end = new Date(start.getTime() + 7 * 24 * 60 * 60 * 1000)
  return {
    startAt: isoToLocalInput(start.toISOString()),
    endAt: isoToLocalInput(end.toISOString()),
  }
}

/**
 * Guided, 5-step Meta-style campaign wizard supporting all 7 Ad Formats:
 * Image, Video, Carousel, Slideshow, Collection, Story, and Reels.
 * Images compress to WebP & upload to ImageKit; Videos compress & upload to Backblaze B2.
 */
export function CampaignWizard({
  mode,
  ownerMode = 'admin',
  brands,
  defaultBrandId,
  campaignId,
  initial,
  initialBrandCampaign,
  onSaved,
  onCancel,
  flash,
}: {
  mode: 'create' | 'edit'
  ownerMode?: 'admin' | 'brand'
  brands?: AdBrand[]
  defaultBrandId?: string | null
  campaignId?: string | null
  initial?: AdCampaignDetail | null
  initialBrandCampaign?: MyCampaignRow | null
  onSaved: (campaignId: string) => void
  onCancel: () => void
  flash?: (message: string) => void
}) {
  const [step, setStep] = useState(0)
  const [draft, setDraft] = useState<Draft>(() => {
    const def = mode === 'create' ? defaultSchedulePair() : { startAt: '', endAt: '' }
    return {
      ...EMPTY_DRAFT,
      startAt: def.startAt,
      endAt: def.endAt,
      publishAs: ownerMode === 'brand' ? 'review' : 'schedule',
    }
  })
  const [targets, setTargets] = useState<AdCollegeChip[]>([])
  const [originalTargetIds, setOriginalTargetIds] = useState<string[]>([])
  const [picked, setPicked] = useState<PickedCreative | null>(null)
  const [slides, setSlides] = useState<LocalSlideItem[]>([])
  const [slideshowTransition, setSlideshowTransition] = useState<SlideshowTransition>('fade')
  const [renderedSlideshow, setRenderedSlideshow] = useState<PickedCreative | null>(null)
  const [collectionItems, setCollectionItems] = useState<LocalCollectionItem[]>([])

  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [uploadStage, setUploadStage] = useState<UploadStage | 'slideshow'>('validating')
  const [progress, setProgress] = useState(0)
  const abortRef = useRef<AbortController | null>(null)
  const stepRefs = useRef<Array<HTMLDivElement | null>>([])

  const selectedBrand = useMemo(
    () => (brands ?? []).find(b => b.id === draft.brandId) ?? null,
    [brands, draft.brandId],
  )

  useEffect(() => {
    if (mode !== 'create' || ownerMode !== 'brand' || !brands?.length) return
    const targetBrand = brands.find(b => b.id === defaultBrandId) ?? brands[0]
    if (!targetBrand) return
    setDraft(prev => prev.brandId ? prev : ({
      ...prev,
      brandId: targetBrand.id,
      advertiserName: targetBrand.name,
      logoUrl: resolveBrandLogoUrl(targetBrand) ?? '',
      destinationUrl: prev.destinationUrl || targetBrand.website_url || '',
    }))
  }, [mode, ownerMode, brands, defaultBrandId])

  useEffect(() => {
    const hydrateSlides = (raw?: AdCreativeSlide[]) => {
      if (!Array.isArray(raw)) return []
      return raw.map((s, idx) => ({
        id: s.id || `s-${idx}`,
        kind: s.kind,
        file: null,
        previewUrl: adMediaUrl(s.media_url) || s.media_url,
        existingUrl: s.media_url,
        existingThumbUrl: s.thumb_url ?? null,
        storageProvider: s.storage_provider,
        headline: s.headline ?? '',
        destinationUrl: s.destination_url ?? '',
      }))
    }
    const hydrateCollection = (raw?: AdCollectionItem[]) => {
      if (!Array.isArray(raw)) return []
      return raw.map((item, idx) => ({
        id: item.id || `p-${idx}`,
        title: item.title,
        price: item.price ?? '',
        badge: item.badge ?? '',
        destinationUrl: item.destination_url,
        file: null,
        previewUrl: adMediaUrl(item.image_url) || item.image_url,
        existingUrl: item.image_url,
      }))
    }

    if (mode === 'edit' && initial) {
      const c = initial.campaign as AdCampaignDetail['campaign'] & {
        brand_id?: string | null
        ad_format?: AdFormat
        objective?: CampaignObjective
        placements?: AdPlacement[]
        qr_enabled?: boolean
        creative_slides?: AdCreativeSlide[]
        collection_items?: AdCollectionItem[]
      }
      setDraft({
        brandId: c.brand_id ?? '',
        adFormat: c.ad_format ?? (c.creative_kind === 'video' ? 'video' : 'image'),
        objective: c.objective ?? 'traffic',
        placements: Array.isArray(c.placements) && c.placements.length ? c.placements : ['feed'],
        qrEnabled: c.qr_enabled ?? true,
        name: c.name,
        advertiserName: c.advertiser_name,
        headline: c.headline,
        description: c.description,
        cta: c.cta,
        destinationUrl: c.destination_url,
        logoUrl: c.advertiser_logo_url ?? '',
        contactName: initial.private?.contact_name ?? '',
        contactEmail: initial.private?.contact_email ?? '',
        contactPhone: initial.private?.contact_phone ?? '',
        reference: '',
        budget: c.budget != null ? String(c.budget) : '',
        startAt: isoToLocalInput(c.start_at),
        endAt: isoToLocalInput(c.end_at),
        publishAs: ownerMode === 'brand' ? 'review' : 'schedule',
      })
      setTargets(initial.targets)
      setOriginalTargetIds(initial.targets.map(t => t.id))
      setSlides(hydrateSlides(c.creative_slides))
      setCollectionItems(hydrateCollection(c.collection_items))
    } else if (mode === 'edit' && initialBrandCampaign) {
      const c = initialBrandCampaign
      setDraft({
        brandId: c.brand_id ?? '',
        adFormat: c.ad_format ?? (c.creative_kind === 'video' ? 'video' : 'image'),
        objective: c.objective ?? 'traffic',
        placements: Array.isArray(c.placements) && c.placements.length ? c.placements : ['feed'],
        qrEnabled: c.qr_enabled ?? true,
        name: c.name,
        advertiserName: c.advertiser_name,
        headline: c.headline,
        description: c.description,
        cta: c.cta,
        destinationUrl: c.destination_url,
        logoUrl: c.advertiser_logo_url ?? '',
        contactName: '',
        contactEmail: '',
        contactPhone: '',
        reference: '',
        budget: c.budget != null ? String(c.budget) : '',
        startAt: isoToLocalInput(c.start_at),
        endAt: isoToLocalInput(c.end_at),
        publishAs: 'review',
      })
      setTargets(c.colleges)
      setOriginalTargetIds(c.colleges.map(t => t.id))
      setSlides(hydrateSlides(c.creative_slides))
      setCollectionItems(hydrateCollection(c.collection_items))
    }
  }, [mode, ownerMode, initial, initialBrandCampaign])

  const existingCreative = (initial?.campaign.creative_path || initialBrandCampaign?.creative_path)
    ? (() => {
        const src = initial?.campaign ?? initialBrandCampaign!
        return {
          path: src.creative_path!,
          kind: src.creative_kind as 'image' | 'video' | null,
          mime: src.creative_mime,
          thumb: adMediaUrl(src.creative_thumb_path),
          url: adMediaUrl(src.creative_path),
          duration: src.creative_duration_seconds,
        }
      })()
    : null

  const set = (patch: Partial<Draft>) => setDraft(prev => ({ ...prev, ...patch }))

  const togglePlacement = (pl: AdPlacement) => {
    setDraft(prev => {
      const has = prev.placements.includes(pl)
      if (has && prev.placements.length === 1) return prev
      return {
        ...prev,
        placements: has ? prev.placements.filter(item => item !== pl) : [...prev.placements, pl],
      }
    })
  }

  /* ------------------------------------------------------- step validation */

  const problems = useMemo((): string[] => {
    if (step === 0) {
      const list: string[] = []
      if (ownerMode === 'brand' && !draft.brandId) list.push('Select one of your Brand IDs first.')
      if (draft.placements.length === 0) list.push('Choose at least one placement.')
      if (draft.name.trim().length < 3 || draft.name.trim().length > 80) list.push('Campaign name must be 3–80 characters.')
      if (draft.advertiserName.trim().length < 2) list.push('Advertiser / business name is required (2+ characters).')
      if (draft.headline.trim().length < 4 || draft.headline.trim().length > 96) list.push('Headline must be 4–96 characters.')
      if (draft.description.trim().length < 4 || draft.description.trim().length > 280) list.push('Description must be 4–280 characters.')
      if (!urlOk(draft.destinationUrl)) list.push('Destination must be a valid http(s):// URL.')
      if (draft.contactEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(draft.contactEmail)) list.push('Contact email looks invalid.')
      return list
    }
    if (step === 1) {
      const fmt = draft.adFormat
      if (fmt === 'carousel' || fmt === 'slideshow') {
        if (slides.length < 2) {
          return [`Add at least 2 ${fmt === 'slideshow' ? 'photos' : 'cards'} for a ${fmt} ad (2–6 allowed).`]
        }
        if (slides.length > 6) return ['Maximum 6 slides/cards allowed.']
        return []
      }
      if (fmt === 'collection') {
        if (!picked && !(existingCreative && mode === 'edit')) {
          return ['Choose a cover image or video for the Collection hero.']
        }
        if (collectionItems.length < 2) {
          return ['Add at least 2 products to your Collection catalogue (2–8 recommended).']
        }
        const invalidItem = collectionItems.find(item => !item.title.trim() || (!item.file && !item.existingUrl))
        if (invalidItem) return ['Every Collection product needs a photo and title.']
        return []
      }
      if (picked) {
        if (picked.file.size > MAX_CREATIVE_BYTES) return ['Creative exceeds the 50 MB limit.']
        if (picked.kind === 'video' && (picked.durationSeconds ?? 0) > 60) return ['Video ads must be 60 seconds or shorter.']
        if ((fmt === 'video' || fmt === 'reels') && picked.kind !== 'video') {
          return [`${AD_FORMATS[fmt].label} requires a promotional video.`]
        }
        if (fmt === 'image' && picked.kind !== 'image') {
          return ['Image Ad requires an image file (switch format to Video/Reels for video).']
        }
        return []
      }
      if (existingCreative && mode === 'edit') return []
      return [`Upload creative media for ${AD_FORMATS[fmt].label}.`]
    }
    if (step === 2) {
      if (targets.length === 0) return ['Select at least one target college — a campaign must always define its audience.']
      return []
    }
    if (step === 3) {
      const list: string[] = []
      if (!draft.startAt || !draft.endAt) list.push('Pick both a start and an end date/time.')
      else if (new Date(draft.endAt).getTime() <= new Date(draft.startAt).getTime()) list.push('The end must be after the start.')
      if (draft.budget && (Number.isNaN(Number(draft.budget)) || Number(draft.budget) < 0)) list.push('Budget must be zero or a positive number.')
      return list
    }
    return []
  }, [step, draft, picked, slides, collectionItems, existingCreative, mode, targets, ownerMode])

  useEffect(() => { setError(null) }, [step])
  const canNext = problems.length === 0

  /* ------------------------------------------------- hybrid upload & submit */

  const uploadPrimaryAsset = async (
    targetCampaignId: string,
    file: File,
    kind: 'image' | 'video',
    durationSeconds?: number | null,
  ) => {
    const controller = new AbortController()
    abortRef.current = controller
    setUploading(true)
    setProgress(0)
    setUploadStage('validating')
    try {
      if (kind === 'image') {
        const edge = draft.adFormat === 'story' ? 1080 : 1080
        return await uploadAdImageAsset({
          campaignId: targetCampaignId,
          file,
          maxEdge: edge,
          quality: 0.8,
          onProgress: setProgress,
          onStage: setUploadStage,
          signal: controller.signal,
        })
      }
      return await uploadAdVideoAsset({
        campaignId: targetCampaignId,
        file,
        durationSeconds,
        maxSeconds: draft.adFormat === 'reels' ? 30 : 60,
        onProgress: setProgress,
        onStage: setUploadStage,
        signal: controller.signal,
      })
    } finally {
      setUploading(false)
      abortRef.current = null
    }
  }

  const processSlidesAndUpload = async (targetCampaignId: string): Promise<{
    primaryKind: 'image' | 'video'
    primaryMime: string
    primaryPath: string
    primaryThumb: string | null
    primarySize: number
    primaryDuration: number | null
    provider: AdMediaProvider
    uploadedSlides: AdCreativeSlide[]
  }> => {
    const controller = new AbortController()
    abortRef.current = controller
    setUploading(true)
    const uploadedSlides: AdCreativeSlide[] = []
    let sawIk = false
    let sawB2 = false

    try {
      // 1. Compress and upload every slide item (Image -> ImageKit, Video -> Backblaze B2)
      for (let i = 0; i < slides.length; i++) {
        const s = slides[i]
        setUploadStage('compressing')
        setProgress(Math.round(((i + 0.5) / slides.length) * 60))
        if (s.file) {
          if (s.kind === 'video') {
            const res = await uploadAdVideoAsset({
              campaignId: targetCampaignId,
              file: s.file,
              durationSeconds: s.durationSeconds,
              signal: controller.signal,
            })
            if (res.provider === 'b2') sawB2 = true
            uploadedSlides.push({
              id: s.id,
              kind: 'video',
              media_url: res.pathOrUrl,
              thumb_url: res.thumbPathOrUrl,
              storage_provider: res.provider === 'b2' ? 'b2' : 'supabase',
              headline: s.headline.trim() || null,
              destination_url: urlOk(s.destinationUrl) ? s.destinationUrl.trim() : null,
            })
          } else {
            const res = await uploadAdImageAsset({
              campaignId: targetCampaignId,
              file: s.file,
              maxEdge: 1080,
              quality: 0.8,
              signal: controller.signal,
            })
            if (res.provider === 'imagekit') sawIk = true
            uploadedSlides.push({
              id: s.id,
              kind: 'image',
              media_url: res.pathOrUrl,
              storage_provider: res.provider === 'imagekit' ? 'imagekit' : 'supabase',
              headline: s.headline.trim() || null,
              destination_url: urlOk(s.destinationUrl) ? s.destinationUrl.trim() : null,
            })
          }
        } else if (s.existingUrl) {
          uploadedSlides.push({
            id: s.id,
            kind: s.kind,
            media_url: s.existingUrl,
            thumb_url: s.existingThumbUrl ?? null,
            storage_provider: s.storageProvider,
            headline: s.headline.trim() || null,
            destination_url: urlOk(s.destinationUrl) ? s.destinationUrl.trim() : null,
          })
        }
      }

      // 2. For Slideshow format: synthesize real WebM promotional video -> Backblaze B2!
      if (draft.adFormat === 'slideshow') {
        const imageFiles = slides.map(s => s.file).filter((f): f is File => Boolean(f && f.type.startsWith('image/')))
        let slideshowVideo = renderedSlideshow
        if (!slideshowVideo && imageFiles.length >= 2 && canEncodeSlideshowVideo()) {
          setUploadStage('slideshow')
          const built = await renderSlideshowToVideo({
            files: imageFiles,
            transition: slideshowTransition,
            onProgress: pct => setProgress(60 + Math.round(pct * 0.2)),
          }).catch(() => null)
          if (built) {
            slideshowVideo = {
              file: built.videoFile,
              kind: 'video',
              previewUrl: URL.createObjectURL(built.videoFile),
              durationSeconds: built.durationSeconds,
            }
          }
        }
        if (slideshowVideo) {
          const vidRes = await uploadAdVideoAsset({
            campaignId: targetCampaignId,
            file: slideshowVideo.file,
            durationSeconds: slideshowVideo.durationSeconds,
            skipCompress: true,
            onStage: setUploadStage,
            onProgress: pct => setProgress(80 + Math.round(pct * 0.2)),
            signal: controller.signal,
          })
          return {
            primaryKind: 'video',
            primaryMime: slideshowVideo.file.type || 'video/webm',
            primaryPath: vidRes.pathOrUrl,
            primaryThumb: vidRes.thumbPathOrUrl || uploadedSlides[0]?.media_url || null,
            primarySize: vidRes.sizeBytes,
            primaryDuration: vidRes.durationSeconds,
            provider: sawIk || vidRes.provider === 'b2' ? 'hybrid' : 'supabase',
            uploadedSlides,
          }
        }
      }

      const first = uploadedSlides[0]
      const firstFile = slides[0]?.file
      return {
        primaryKind: first.kind,
        primaryMime: firstFile?.type || (first.kind === 'video' ? 'video/mp4' : 'image/webp'),
        primaryPath: first.media_url,
        primaryThumb: first.thumb_url ?? null,
        primarySize: firstFile?.size || 1024,
        primaryDuration: slides[0]?.durationSeconds ?? null,
        provider: sawIk && sawB2 ? 'hybrid' : sawB2 ? 'b2' : sawIk ? 'imagekit' : 'supabase',
        uploadedSlides,
      }
    } finally {
      setUploading(false)
      abortRef.current = null
    }
  }

  const processCollectionAndUpload = async (targetCampaignId: string): Promise<AdCollectionItem[]> => {
    setUploading(true)
    const out: AdCollectionItem[] = []
    try {
      for (let i = 0; i < collectionItems.length; i++) {
        const item = collectionItems[i]
        setUploadStage('compressing')
        setProgress(Math.round(((i + 0.5) / collectionItems.length) * 100))
        let imgUrl = item.existingUrl || ''
        if (item.file) {
          const res = await uploadAdImageAsset({
            campaignId: targetCampaignId,
            file: item.file,
            maxEdge: 640,
            quality: 0.8,
          })
          imgUrl = res.pathOrUrl
        }
        out.push({
          id: item.id,
          title: item.title.trim(),
          price: item.price.trim() || null,
          badge: item.badge.trim() || null,
          image_url: imgUrl,
          destination_url: urlOk(item.destinationUrl) ? item.destinationUrl.trim() : draft.destinationUrl.trim(),
        })
      }
      return out
    } finally {
      setUploading(false)
    }
  }

  const submit = async () => {
    setBusy(true)
    setError(null)
    try {
      const targetIds = [...new Set(targets.map(t => t.id))]
      const isMultiSlide = draft.adFormat === 'carousel' || draft.adFormat === 'slideshow'
      const isCollection = draft.adFormat === 'collection'

      let resolvedCampaignId = ''

      if (ownerMode === 'brand') {
        if (mode === 'create') {
          resolvedCampaignId = await createBrandCampaign({
            brand_id: draft.brandId,
            name: draft.name.trim(),
            headline: draft.headline.trim(),
            description: draft.description.trim(),
            cta: draft.cta,
            destination_url: draft.destinationUrl.trim(),
            start_at: new Date(draft.startAt).toISOString(),
            end_at: new Date(draft.endAt).toISOString(),
            objective: draft.objective,
            ad_format: draft.adFormat,
            placements: draft.placements,
            qr_enabled: draft.qrEnabled,
            budget: draft.budget === '' ? null : Number(draft.budget),
          })
        } else {
          resolvedCampaignId = initialBrandCampaign!.id
          await updateMyCampaign(resolvedCampaignId, {
            name: draft.name.trim(),
            headline: draft.headline.trim(),
            description: draft.description.trim(),
            cta: draft.cta,
            destination_url: draft.destinationUrl.trim(),
            objective: draft.objective,
            ad_format: draft.adFormat,
            placements: draft.placements,
            qr_enabled: draft.qrEnabled,
            budget: draft.budget === '' ? null : Number(draft.budget),
            start_at: new Date(draft.startAt).toISOString(),
            end_at: new Date(draft.endAt).toISOString(),
          })
        }

        const changedTargets = mode === 'create'
          || targetIds.length !== originalTargetIds.length
          || targetIds.some(tid => !originalTargetIds.includes(tid))
        if (changedTargets) {
          await setMyCampaignTargets(resolvedCampaignId, targetIds)
        }

        if (isMultiSlide && slides.some(s => s.file || !s.existingUrl)) {
          const pack = await processSlidesAndUpload(resolvedCampaignId)
          await attachMyCampaignCreative({
            campaignId: resolvedCampaignId,
            kind: pack.primaryKind,
            mime: pack.primaryMime,
            path: pack.primaryPath,
            sizeBytes: pack.primarySize,
            durationSeconds: pack.primaryDuration,
            thumbPath: pack.primaryThumb,
            adFormat: draft.adFormat,
            mediaProvider: pack.provider,
            creativeSlides: pack.uploadedSlides,
          })
        } else if (isMultiSlide) {
          await updateMyCampaign(resolvedCampaignId, {
            creative_slides: slides.map(s => ({
              id: s.id,
              kind: s.kind,
              media_url: s.existingUrl!,
              thumb_url: s.existingThumbUrl ?? null,
              storage_provider: s.storageProvider,
              headline: s.headline.trim() || null,
              destination_url: urlOk(s.destinationUrl) ? s.destinationUrl.trim() : null,
            })),
          })
        } else if (isCollection) {
          const uploadedItems = await processCollectionAndUpload(resolvedCampaignId)
          if (picked) {
            const hero = await uploadPrimaryAsset(resolvedCampaignId, picked.file, picked.kind, picked.durationSeconds)
            await attachMyCampaignCreative({
              campaignId: resolvedCampaignId,
              kind: hero.kind,
              mime: hero.mime,
              path: hero.pathOrUrl,
              sizeBytes: hero.sizeBytes,
              durationSeconds: hero.durationSeconds,
              thumbPath: hero.thumbPathOrUrl,
              adFormat: 'collection',
              mediaProvider: hero.provider === 'b2' ? 'hybrid' : hero.provider,
              collectionItems: uploadedItems,
            })
          } else {
            await updateMyCampaign(resolvedCampaignId, {
              ad_format: 'collection',
              collection_items: uploadedItems,
            })
          }
        } else if (picked) {
          const res = await uploadPrimaryAsset(resolvedCampaignId, picked.file, picked.kind, picked.durationSeconds)
          await attachMyCampaignCreative({
            campaignId: resolvedCampaignId,
            kind: res.kind,
            mime: res.mime,
            path: res.pathOrUrl,
            sizeBytes: res.sizeBytes,
            durationSeconds: res.durationSeconds,
            thumbPath: res.thumbPathOrUrl,
            adFormat: draft.adFormat,
            mediaProvider: res.provider,
          })
        }

        if (draft.publishAs === 'review') {
          await submitMyCampaignForReview(resolvedCampaignId)
        }
        return resolvedCampaignId
      }

      // Admin Mode (100% preserved + upgraded with 7 formats + hybrid uploads)
      if (mode === 'create') {
        resolvedCampaignId = await createAdCampaign({
          name: draft.name.trim(),
          advertiser_name: draft.advertiserName.trim(),
          headline: draft.headline.trim(),
          description: draft.description.trim(),
          cta: draft.cta,
          destination_url: draft.destinationUrl.trim(),
          start_at: new Date(draft.startAt).toISOString(),
          end_at: new Date(draft.endAt).toISOString(),
          budget: draft.budget === '' ? null : Number(draft.budget),
          advertiser_logo_url: draft.logoUrl.trim() || null,
          private: {
            contact_name: draft.contactName.trim() || undefined,
            contact_email: draft.contactEmail.trim() || undefined,
            contact_phone: draft.contactPhone.trim() || undefined,
            internal_notes: undefined,
          },
          reference: draft.reference.trim() || null,
        })
        await updateMyCampaign(resolvedCampaignId, {
          objective: draft.objective,
          ad_format: draft.adFormat,
          placements: draft.placements,
          qr_enabled: draft.qrEnabled,
        }).catch(() => { /* pre-0104 fallback */ })

        await setAdCampaignTargets(resolvedCampaignId, targetIds)

        if (isMultiSlide) {
          const pack = await processSlidesAndUpload(resolvedCampaignId)
          await attachAdCreative({
            campaignId: resolvedCampaignId,
            kind: pack.primaryKind,
            mime: pack.primaryMime,
            path: pack.primaryPath,
            sizeBytes: pack.primarySize,
            durationSeconds: pack.primaryDuration,
            thumbPath: pack.primaryThumb,
            adFormat: draft.adFormat,
            mediaProvider: pack.provider,
            creativeSlides: pack.uploadedSlides,
          })
        } else if (isCollection && picked) {
          const items = await processCollectionAndUpload(resolvedCampaignId)
          const hero = await uploadPrimaryAsset(resolvedCampaignId, picked.file, picked.kind, picked.durationSeconds)
          await attachAdCreative({
            campaignId: resolvedCampaignId,
            kind: hero.kind,
            mime: hero.mime,
            path: hero.pathOrUrl,
            sizeBytes: hero.sizeBytes,
            durationSeconds: hero.durationSeconds,
            thumbPath: hero.thumbPathOrUrl,
            adFormat: 'collection',
            mediaProvider: hero.provider === 'b2' ? 'hybrid' : hero.provider,
            collectionItems: items,
          })
        } else if (picked) {
          const res = await uploadPrimaryAsset(resolvedCampaignId, picked.file, picked.kind, picked.durationSeconds)
          await attachAdCreative({
            campaignId: resolvedCampaignId,
            kind: res.kind,
            mime: res.mime,
            path: res.pathOrUrl,
            sizeBytes: res.sizeBytes,
            durationSeconds: res.durationSeconds,
            thumbPath: res.thumbPathOrUrl,
            adFormat: draft.adFormat,
            mediaProvider: res.provider,
          })
        }
        await setAdCampaignStatus(resolvedCampaignId, draft.publishAs === 'now' ? 'active' : 'scheduled')
        return resolvedCampaignId
      }

      // Admin Edit mode
      const c = initial!.campaign
      resolvedCampaignId = c.id
      const patch: Record<string, unknown> = {}
      if (draft.name.trim() !== c.name) patch.name = draft.name.trim()
      if (draft.advertiserName.trim() !== c.advertiser_name) patch.advertiser_name = draft.advertiserName.trim()
      if (draft.headline.trim() !== c.headline) patch.headline = draft.headline.trim()
      if (draft.description.trim() !== c.description) patch.description = draft.description.trim()
      if (draft.cta !== c.cta) patch.cta = draft.cta
      if (draft.destinationUrl.trim() !== c.destination_url) patch.destination_url = draft.destinationUrl.trim()
      if ((draft.logoUrl.trim() || null) !== (c.advertiser_logo_url ?? null)) patch.advertiser_logo_url = draft.logoUrl.trim() || null
      if ((draft.budget === '' ? null : Number(draft.budget)) !== (c.budget ?? null)) patch.budget = draft.budget === '' ? null : Number(draft.budget)
      if (new Date(draft.startAt).toISOString() !== c.start_at) patch.start_at = new Date(draft.startAt).toISOString()
      if (new Date(draft.endAt).toISOString() !== c.end_at) patch.end_at = new Date(draft.endAt).toISOString()
      if (draft.contactName !== (initial!.private?.contact_name ?? '') || draft.contactEmail !== (initial!.private?.contact_email ?? '')
        || draft.contactPhone !== (initial!.private?.contact_phone ?? '')) {
        patch.contact_name = draft.contactName.trim() || null
        patch.contact_email = draft.contactEmail.trim() || null
        patch.contact_phone = draft.contactPhone.trim() || null
      }
      if (Object.keys(patch).length > 0) {
        await updateAdCampaign(c.id, patch)
      }
      const changedTargets = targetIds.length !== originalTargetIds.length
        || targetIds.some(id => !originalTargetIds.includes(id))
      if (changedTargets) {
        await setAdCampaignTargets(c.id, targetIds)
      }
      if (isMultiSlide && slides.some(s => s.file || !s.existingUrl)) {
        const pack = await processSlidesAndUpload(c.id)
        await attachAdCreative({
          campaignId: c.id,
          kind: pack.primaryKind,
          mime: pack.primaryMime,
          path: pack.primaryPath,
          sizeBytes: pack.primarySize,
          durationSeconds: pack.primaryDuration,
          thumbPath: pack.primaryThumb,
          adFormat: draft.adFormat,
          mediaProvider: pack.provider,
          creativeSlides: pack.uploadedSlides,
        })
      } else if (isMultiSlide) {
        await updateMyCampaign(c.id, {
          ad_format: draft.adFormat,
          creative_slides: slides.map(s => ({
            id: s.id,
            kind: s.kind,
            media_url: s.existingUrl!,
            thumb_url: s.existingThumbUrl ?? null,
            storage_provider: s.storageProvider,
            headline: s.headline.trim() || null,
            destination_url: urlOk(s.destinationUrl) ? s.destinationUrl.trim() : null,
          })),
        })
      } else if (isCollection) {
        const uploadedItems = await processCollectionAndUpload(c.id)
        if (picked) {
          const hero = await uploadPrimaryAsset(c.id, picked.file, picked.kind, picked.durationSeconds)
          await attachAdCreative({
            campaignId: c.id,
            kind: hero.kind,
            mime: hero.mime,
            path: hero.pathOrUrl,
            sizeBytes: hero.sizeBytes,
            durationSeconds: hero.durationSeconds,
            thumbPath: hero.thumbPathOrUrl,
            adFormat: 'collection',
            mediaProvider: hero.provider === 'b2' ? 'hybrid' : hero.provider,
            collectionItems: uploadedItems,
          })
        } else {
          await updateMyCampaign(c.id, {
            ad_format: 'collection',
            collection_items: uploadedItems,
          })
        }
      } else if (picked) {
        const res = await uploadPrimaryAsset(c.id, picked.file, picked.kind, picked.durationSeconds)
        await attachAdCreative({
          campaignId: c.id,
          kind: res.kind,
          mime: res.mime,
          path: res.pathOrUrl,
          sizeBytes: res.sizeBytes,
          durationSeconds: res.durationSeconds,
          thumbPath: res.thumbPathOrUrl,
          adFormat: draft.adFormat,
          mediaProvider: res.provider,
        })
      }
      return c.id
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong while saving the campaign.')
      return null
    } finally {
      setBusy(false)
    }
  }

  /* ----------------------------------------------------------- file pick -- */

  const pickFile = async (file: File | null) => {
    if (!file) return
    const isImage = IMAGE_TYPES.has(file.type)
    const isVideo = VIDEO_TYPES.has(file.type)
    if (!isImage && !isVideo) {
      setError('Upload a JPEG, PNG or WebP image, or an MP4/WebM/MOV video.')
      return
    }
    if (file.size > MAX_CREATIVE_BYTES) {
      setError('That file is larger than 50 MB — pick a smaller creative.')
      return
    }
    if (isVideo) {
      try {
        const probe = await probeVideo(file)
        const limit = draft.adFormat === 'reels' ? 30 : 60
        if (probe.duration > limit) {
          setError(`That video is ${Math.round(probe.duration)}s — max ${limit}s for ${AD_FORMATS[draft.adFormat].label}.`)
          return
        }
        setPicked({ file, kind: 'video', previewUrl: URL.createObjectURL(file), durationSeconds: probe.duration })
      } catch {
        setError('CAMPUS could not read that video. MP4 and WebM work best.')
        return
      }
    } else {
      setPicked({ file, kind: 'image', previewUrl: URL.createObjectURL(file), durationSeconds: null })
    }
    setError(null)
  }

  const addSlidesFiles = async (fileList: FileList | null) => {
    if (!fileList?.length) return
    const remaining = Math.max(0, 6 - slides.length)
    const added: LocalSlideItem[] = []
    for (const file of Array.from(fileList).slice(0, remaining)) {
      const isImage = IMAGE_TYPES.has(file.type)
      const isVideo = VIDEO_TYPES.has(file.type)
      if (!isImage && !isVideo) continue
      if (draft.adFormat === 'slideshow' && !isImage) {
        setError('Slideshow Ads take 2–6 photos and convert them into a lightweight video.')
        continue
      }
      let durationSeconds: number | null = null
      if (isVideo) {
        const probe = await probeVideo(file).catch(() => null)
        durationSeconds = probe?.duration ?? 15
      }
      added.push({
        id: `sl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        kind: isVideo ? 'video' : 'image',
        file,
        previewUrl: URL.createObjectURL(file),
        durationSeconds,
        headline: '',
        destinationUrl: '',
      })
    }
    if (added.length) {
      setRenderedSlideshow(null)
      setSlides(prev => [...prev, ...added])
      setError(null)
    }
  }

  const handleBuildSlideshowPreview = async () => {
    const imgs = slides.map(s => s.file).filter((f): f is File => Boolean(f && f.type.startsWith('image/')))
    if (imgs.length < 2) {
      setError('Add at least 2 photos first to generate the slideshow video.')
      return
    }
    setUploading(true)
    setUploadStage('slideshow')
    setProgress(0)
    try {
      const built = await renderSlideshowToVideo({
        files: imgs,
        transition: slideshowTransition,
        onProgress: setProgress,
      })
      if (!built) {
        setError('Animated video preview is unavailable in this browser — your slideshow will still play smoothly for viewers.')
      } else {
        setRenderedSlideshow({
          file: built.videoFile,
          kind: 'video',
          previewUrl: URL.createObjectURL(built.videoFile),
          durationSeconds: built.durationSeconds,
        })
        flash?.(`Generated ${built.durationSeconds}s animated slideshow!`)
      }
    } finally {
      setUploading(false)
    }
  }

  const addCollectionProduct = (file: File | null) => {
    if (!file || !IMAGE_TYPES.has(file.type)) {
      setError('Pick a JPEG, PNG or WebP product image.')
      return
    }
    if (collectionItems.length >= 8) {
      setError('Collection Ads support up to 8 featured products.')
      return
    }
    setCollectionItems(prev => [
      ...prev,
      {
        id: `prod-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        title: `Product ${prev.length + 1}`,
        price: '',
        badge: '',
        destinationUrl: draft.destinationUrl,
        file,
        previewUrl: URL.createObjectURL(file),
      },
    ])
    setError(null)
  }

  useEffect(() => () => { if (picked) URL.revokeObjectURL(picked.previewUrl) }, [picked])
  useEffect(() => () => { if (renderedSlideshow) URL.revokeObjectURL(renderedSlideshow.previewUrl) }, [renderedSlideshow])
  useEffect(() => () => {
    for (const s of slides) if (s.file && s.previewUrl.startsWith('blob:')) URL.revokeObjectURL(s.previewUrl)
  }, [slides])
  useEffect(() => () => {
    for (const p of collectionItems) if (p.file && p.previewUrl.startsWith('blob:')) URL.revokeObjectURL(p.previewUrl)
  }, [collectionItems])

  /* --------------------------------------------------------------- render -- */

  const previewAd = useMemo(() => ({
    advertiser_name: draft.advertiserName.trim() || 'Advertiser',
    advertiser_logo_url: draft.logoUrl.trim() || null,
    headline: draft.headline.trim() || 'Your headline appears here',
    description: draft.description.trim() || 'Supporting text for the campaign appears here.',
    cta: draft.cta,
    destination_url: draft.destinationUrl.trim() || 'https://example.com',
    ad_format: draft.adFormat,
    creative_kind: (renderedSlideshow?.kind ?? picked?.kind ?? existingCreative?.kind ?? slides[0]?.kind ?? 'image') as 'image' | 'video',
    creative_url: renderedSlideshow?.previewUrl ?? picked?.previewUrl ?? existingCreative?.url ?? slides[0]?.previewUrl ?? '',
    creative_mime: picked?.file.type ?? existingCreative?.mime ?? null,
    creative_thumb_url: existingCreative?.thumb ?? null,
    creative_duration_seconds: picked?.durationSeconds ?? existingCreative?.duration ?? null,
    slides: slides.map(s => ({ id: s.id, kind: s.kind, url: s.previewUrl, headline: s.headline })),
    collection: collectionItems.map(p => ({ id: p.id, title: p.title, price: p.price, url: p.previewUrl })),
  }), [draft, picked, renderedSlideshow, existingCreative, slides, collectionItems])

  const goStep = (next: number) => {
    setStep(Math.max(0, Math.min(STEPS.length - 1, next)))
    stepRefs.current[Math.min(STEPS.length - 1, next)]?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  const advance = async () => {
    if (step === STEPS.length - 1) {
      const id = await submit()
      if (id) {
        flash?.(mode === 'create' ? 'Campaign created and optimized.' : 'Campaign updated.')
        onSaved(id)
      }
      return
    }
    goStep(step + 1)
  }

  return (
    <div className="ad-wizard" ref={node => { stepRefs.current[4] = node }}>
      <div className="ad-wizard-head">
        <div>
          <p className="ad-eyebrow">{mode === 'create' ? 'New campaign' : 'Edit campaign'} · {AD_FORMATS[draft.adFormat].label}</p>
          <h3>{STEPS[step]}</h3>
        </div>
        <button className="icon-button" aria-label="Close the campaign wizard" onClick={onCancel}><X size={20}/></button>
      </div>

      <div className="ad-wizard-steps" role="list" aria-label="Wizard progress">
        {STEPS.map((label, index) => (
          <button
            key={label}
            role="listitem"
            className={`ad-step-dot${index === step ? ' on' : index < step ? ' done' : ''}`}
            onClick={() => index < step && goStep(index)}
            disabled={index > step}
            aria-current={index === step ? 'step' : undefined}
          >
            {index + 1}. {label}
          </button>
        ))}
      </div>

      {error && <p className="ad-error" role="alert">{error}</p>}

      <div className="ad-wizard-body">
        {step === 0 && (
          <div className="ad-form">
            {ownerMode === 'brand' && brands && brands.length > 0 && (
              <label className="ad-field">
                <span>Brand ID *</span>
                <select
                  value={draft.brandId}
                  onChange={e => {
                    const b = brands.find(item => item.id === e.target.value)
                    set({
                      brandId: e.target.value,
                      advertiserName: b?.name ?? draft.advertiserName,
                      logoUrl: resolveBrandLogoUrl(b) ?? '',
                      destinationUrl: draft.destinationUrl || b?.website_url || '',
                    })
                  }}
                >
                  {brands.map(b => (
                    <option key={b.id} value={b.id}>
                      {b.name} (@{b.handle}){b.verification_status === 'verified' ? ' ✓ Verified' : ''}
                    </option>
                  ))}
                </select>
                {selectedBrand && (
                  <small>
                    Running as <strong>@{selectedBrand.handle}</strong>
                    {selectedBrand.verification_status === 'verified' && (
                      <> · <ShieldCheck size={12} style={{ verticalAlign: 'text-bottom' }} aria-hidden="true"/> Verified Brand</>
                    )}
                  </small>
                )}
              </label>
            )}

            <div className="ad-field">
              <span>Ad Format * <small style={{ fontWeight: 500, color: 'var(--muted)' }}>(Auto-optimized for fast loading)</small></span>
              <div className="brand-format-grid" role="radiogroup" aria-label="Ad format">
                {(Object.keys(AD_FORMATS) as AdFormat[]).map(fmtKey => {
                  const meta = AD_FORMATS[fmtKey]
                  const active = draft.adFormat === fmtKey
                  return (
                    <button
                      type="button"
                      key={fmtKey}
                      role="radio"
                      aria-checked={active}
                      className={`brand-format-card${active ? ' on' : ''}`}
                      onClick={() => {
                        setPicked(null)
                        setRenderedSlideshow(null)
                        set({ adFormat: fmtKey, placements: meta.defaultPlacements })
                      }}
                    >
                      <b>{formatIcon(fmtKey)} {meta.label}</b>
                      <small>{meta.tagline}</small>
                      <span className="brand-format-route">{meta.storageLabel}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="ad-field">
              <span>Campaign objective *</span>
              <div className="brand-choice-grid" role="radiogroup" aria-label="Campaign objective">
                {(Object.keys(CAMPAIGN_OBJECTIVES) as CampaignObjective[]).map(objKey => {
                  const meta = CAMPAIGN_OBJECTIVES[objKey]
                  const active = draft.objective === objKey
                  return (
                    <button
                      type="button"
                      key={objKey}
                      role="radio"
                      aria-checked={active}
                      className={`brand-choice-card${active ? ' on' : ''}`}
                      onClick={() => set({ objective: objKey, cta: mode === 'create' ? meta.defaultCta : draft.cta })}
                    >
                      <b>{meta.label}</b>
                      <small>{meta.summary}</small>
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="ad-field">
              <span>Placements *</span>
              <div className="brand-placement-list">
                {(Object.keys(AD_PLACEMENTS) as AdPlacement[]).map(pl => {
                  const checked = draft.placements.includes(pl)
                  return (
                    <label key={pl} className={`brand-placement-row${checked ? ' on' : ''}`}>
                      <input type="checkbox" checked={checked} onChange={() => togglePlacement(pl)}/>
                      <span>
                        <b>{AD_PLACEMENTS[pl].label}</b>
                        <small>{AD_PLACEMENTS[pl].desc}</small>
                      </span>
                    </label>
                  )
                })}
              </div>
            </div>

            <label className="ad-field">
              <span>Campaign name *</span>
              <input value={draft.name} onChange={e => set({ name: e.target.value })} maxLength={80} placeholder="e.g. Café Aroma launch week"/>
            </label>
            {ownerMode !== 'brand' && (
              <label className="ad-field">
                <span>Advertiser / business name *</span>
                <input value={draft.advertiserName} onChange={e => set({ advertiserName: e.target.value })} maxLength={80} placeholder="e.g. Café Aroma Pune"/>
              </label>
            )}
            <label className="ad-field">
              <span>Headline *</span>
              <input value={draft.headline} onChange={e => set({ headline: e.target.value })} maxLength={96} placeholder="e.g. Student combo: chai + sandwich at ₹99"/>
            </label>
            <label className="ad-field">
              <span>Description *</span>
              <textarea value={draft.description} onChange={e => set({ description: e.target.value })} maxLength={280} rows={3} placeholder="Supporting text shown under the creative (≤280 characters)"/>
            </label>
            <div className="ad-field-pair">
              <label className="ad-field">
                <span>Call to action *</span>
                <select value={draft.cta} onChange={e => set({ cta: e.target.value as CtaKey })}>
                  {(Object.keys(CTA_LABELS) as CtaKey[]).map(key => <option key={key} value={key}>{CTA_LABELS[key]}</option>)}
                </select>
              </label>
              <label className="ad-field">
                <span>Destination URL *</span>
                <input value={draft.destinationUrl} onChange={e => set({ destinationUrl: e.target.value })} inputMode="url" placeholder="https://…"/>
              </label>
            </div>
            <label className="brand-qr-toggle">
              <input type="checkbox" checked={draft.qrEnabled} onChange={e => set({ qrEnabled: e.target.checked })}/>
              <span>
                <b><QrCode size={14} aria-hidden="true"/> Generate trackable QR Pass &amp; deep link</b>
                <small>Students scanning your poster or link open this campaign on CAMPUS and count toward QR analytics.</small>
              </span>
            </label>
            {ownerMode !== 'brand' && (
              <>
                <label className="ad-field">
                  <span>Advertiser logo URL (optional)</span>
                  <input value={draft.logoUrl} onChange={e => set({ logoUrl: e.target.value })} inputMode="url" placeholder="https://…/logo.png"/>
                </label>
                <details className="ad-private-note">
                  <summary>Internal bookkeeping (admins only)</summary>
                  <div className="ad-field-pair">
                    <label className="ad-field">
                      <span>Contact person</span>
                      <input value={draft.contactName} onChange={e => set({ contactName: e.target.value })}/>
                    </label>
                    <label className="ad-field">
                      <span>Contact email</span>
                      <input value={draft.contactEmail} onChange={e => set({ contactEmail: e.target.value })} inputMode="email"/>
                    </label>
                  </div>
                  <div className="ad-field-pair">
                    <label className="ad-field">
                      <span>Contact phone</span>
                      <input value={draft.contactPhone} onChange={e => set({ contactPhone: e.target.value })} inputMode="tel"/>
                    </label>
                    <label className="ad-field">
                      <span>Reference (stored with notes)</span>
                      <input value={draft.reference} onChange={e => set({ reference: e.target.value })}/>
                    </label>
                  </div>
                </details>
              </>
            )}
          </div>
        )}

        {step === 1 && (
          <div className="ad-form">
            <p className="ad-step-hint">
              <strong>{AD_FORMATS[draft.adFormat].label}:</strong> {AD_FORMATS[draft.adFormat].aspectHint} ·{' '}
              <b>{AD_FORMATS[draft.adFormat].storageLabel}</b> — automatically optimized for fast feed loading.
            </p>

            {/* FORMATS 3 & 4: CAROUSEL OR SLIDESHOW */}
            {(draft.adFormat === 'carousel' || draft.adFormat === 'slideshow') && (
              <div className="brand-multi-builder">
                <label className="ad-field ad-filedrop">
                  <span>
                    {draft.adFormat === 'slideshow'
                      ? `Upload 2–6 photos (${slides.length}/6)`
                      : `Add Carousel images or videos (${slides.length}/6)`}
                  </span>
                  <input
                    type="file"
                    multiple
                    accept={draft.adFormat === 'slideshow' ? 'image/jpeg,image/png,image/webp' : isSupabaseAccept}
                    onChange={e => void addSlidesFiles(e.target.files)}
                    disabled={uploading || slides.length >= 6}
                  />
                  <small>Photos and short clips are automatically optimized for instant student viewing.</small>
                </label>

                {slides.length > 0 && (
                  <div className="brand-slide-editor-list">
                    {slides.map((s, idx) => (
                      <div key={s.id} className="brand-slide-editor-row">
                        <div className="brand-slide-thumb">
                          {s.kind === 'video'
                            ? <video src={s.previewUrl} muted playsInline preload="metadata"/>
                            : <img src={s.previewUrl} alt={`Slide ${idx + 1}`}/>}
                          <span>#{idx + 1}</span>
                        </div>
                        <div className="brand-slide-fields">
                          <input
                            placeholder={`Card ${idx + 1} headline (optional)`}
                            maxLength={64}
                            value={s.headline}
                            onChange={e => setSlides(prev => prev.map(x => x.id === s.id ? { ...x, headline: e.target.value } : x))}
                          />
                          {draft.adFormat === 'carousel' && (
                            <input
                              placeholder="Card link URL (defaults to main destination)"
                              value={s.destinationUrl}
                              onChange={e => setSlides(prev => prev.map(x => x.id === s.id ? { ...x, destinationUrl: e.target.value } : x))}
                            />
                          )}
                        </div>
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`Remove slide ${idx + 1}`}
                          onClick={() => setSlides(prev => prev.filter(x => x.id !== s.id))}
                        >
                          <Trash2 size={16}/>
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {draft.adFormat === 'slideshow' && slides.length >= 2 && (
                  <div className="brand-slideshow-controls">
                    <label className="ad-field">
                      <span>Motion transition style</span>
                      <select
                        value={slideshowTransition}
                        onChange={e => setSlideshowTransition(e.target.value as SlideshowTransition)}
                      >
                        <option value="fade">Smooth Crossfade</option>
                        <option value="zoom">Ken-Burns Zoom</option>
                        <option value="slide">Dynamic Push Slide</option>
                      </select>
                    </label>
                    <button type="button" className="ad-action" disabled={uploading} onClick={() => void handleBuildSlideshowPreview()}>
                      <Sparkles size={14}/> {renderedSlideshow ? 'Regenerate Slideshow Video' : 'Render Slideshow Video Preview'}
                    </button>
                    {renderedSlideshow && (
                      <video className="ads-detail-media" src={renderedSlideshow.previewUrl} controls muted playsInline loop/>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* FORMATS 1, 2, 5(cover), 6, 7 */}
            {(draft.adFormat !== 'carousel' && draft.adFormat !== 'slideshow') && (
              <>
                <label className="ad-field ad-filedrop">
                  <span>
                    {draft.adFormat === 'collection'
                      ? 'Choose Hero Cover Media (image or video) *'
                      : draft.adFormat === 'reels'
                        ? 'Choose 9:16 Vertical Video (MP4/WebM ≤ 30s) *'
                        : draft.adFormat === 'story'
                          ? 'Choose 9:16 Vertical Story (Image or Video) *'
                          : draft.adFormat === 'video'
                            ? 'Choose Promotional Video (MP4/WebM ≤ 60s) *'
                            : 'Choose Ad Image (JPEG/PNG/WebP) *'}
                  </span>
                  <input
                    type="file"
                    accept={
                      draft.adFormat === 'image'
                        ? 'image/jpeg,image/png,image/webp'
                        : draft.adFormat === 'video' || draft.adFormat === 'reels'
                          ? 'video/mp4,video/webm,video/quicktime'
                          : isSupabaseAccept
                    }
                    onChange={e => void pickFile(e.target.files?.[0] ?? null)}
                    disabled={uploading}
                  />
                  <small>Media is automatically compressed and optimized for crisp, fast loading across campus.</small>
                </label>

                {picked && (
                  <button type="button" className={`ad-creative-choice${picked.kind === 'video' ? ' video' : ''}`}>
                    {picked.kind === 'image'
                      ? <img src={picked.previewUrl} alt="Selected creative preview"/>
                      : <video src={picked.previewUrl} controls muted playsInline preload="metadata"/>}
                    <i onClick={() => setPicked(null)} className="ad-creative-remove" role="button" aria-label="Remove chosen creative">✕</i>
                  </button>
                )}
                {!picked && existingCreative && (
                  <div className="ad-creative-choice existing">
                    {existingCreative.kind === 'video'
                      ? <video src={existingCreative.url ?? ''} poster={existingCreative.thumb ?? undefined} controls muted playsInline preload="metadata"/>
                      : <img src={existingCreative.url ?? ''} alt="Current creative"/>}
                    <small>Current creative — choosing a new file replaces it cleanly.</small>
                  </div>
                )}
              </>
            )}

            {/* FORMAT 5: COLLECTION CATALOGUE BUILDER */}
            {draft.adFormat === 'collection' && (
              <div className="brand-collection-builder">
                <div className="brand-collection-head">
                  <b>Product Catalogue ({collectionItems.length}/8)</b>
                  <label className="ad-action" style={{ cursor: 'pointer' }}>
                    <Plus size={14}/> Add Product
                    <input
                      type="file"
                      hidden
                      accept="image/jpeg,image/png,image/webp"
                      onChange={e => { addCollectionProduct(e.target.files?.[0] ?? null); e.target.value = '' }}
                    />
                  </label>
                </div>
                {collectionItems.map((prod, idx) => (
                  <div key={prod.id} className="brand-slide-editor-row">
                    <div className="brand-slide-thumb">
                      <img src={prod.previewUrl} alt={prod.title}/>
                      <span>#{idx + 1}</span>
                    </div>
                    <div className="brand-slide-fields">
                      <div className="ad-field-pair">
                        <input
                          placeholder="Product name *"
                          maxLength={48}
                          value={prod.title}
                          onChange={e => setCollectionItems(prev => prev.map(p => p.id === prod.id ? { ...p, title: e.target.value } : p))}
                        />
                        <input
                          placeholder="Price (e.g. ₹299)"
                          maxLength={20}
                          value={prod.price}
                          onChange={e => setCollectionItems(prev => prev.map(p => p.id === prod.id ? { ...p, price: e.target.value } : p))}
                        />
                      </div>
                      <div className="ad-field-pair">
                        <input
                          placeholder="Badge (e.g. 20% OFF)"
                          maxLength={24}
                          value={prod.badge}
                          onChange={e => setCollectionItems(prev => prev.map(p => p.id === prod.id ? { ...p, badge: e.target.value } : p))}
                        />
                        <input
                          placeholder="Product URL"
                          value={prod.destinationUrl}
                          onChange={e => setCollectionItems(prev => prev.map(p => p.id === prod.id ? { ...p, destinationUrl: e.target.value } : p))}
                        />
                      </div>
                    </div>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Remove product ${idx + 1}`}
                      onClick={() => setCollectionItems(prev => prev.filter(p => p.id !== prod.id))}
                    >
                      <Trash2 size={16}/>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {step === 2 && (
          <div className="ad-form">
            <p className="ad-step-hint">Every campaign must target at least one college. Ads only deliver to matching campuses.</p>
            <CollegePicker mode={ownerMode} selected={targets} onChange={next => setTargets(next)} flash={flash}/>
          </div>
        )}

        {step === 3 && (
          <div className="ad-form">
            <div className="ad-field-pair">
              <label className="ad-field">
                <span>Start *</span>
                <input type="datetime-local" value={draft.startAt} onChange={e => set({ startAt: e.target.value })}/>
              </label>
              <label className="ad-field">
                <span>End *</span>
                <input type="datetime-local" value={draft.endAt} onChange={e => set({ endAt: e.target.value })}/>
              </label>
            </div>
            <label className="ad-field">
              <span>Planning budget (₹, optional)</span>
              <input value={draft.budget} onChange={e => set({ budget: e.target.value })} inputMode="decimal" placeholder="e.g. 2500"/>
              <small>Planning note only — CAMPUS has no billing yet, so this never claims spend or revenue.</small>
            </label>
            <div className="ad-publish-choice" role="radiogroup" aria-label="Publish behaviour">
              {ownerMode === 'brand' ? (
                <>
                  <label className={draft.publishAs === 'review' ? 'on' : ''}>
                    <input type="radio" name="publishAs" checked={draft.publishAs === 'review'} onChange={() => set({ publishAs: 'review' })}/>
                    <b>Submit for CAMPUS review</b>
                    <small>Checked by CAMPUS moderators, then auto-scheduled or published live for your chosen dates.</small>
                  </label>
                  <label className={draft.publishAs === 'draft' ? 'on' : ''}>
                    <input type="radio" name="publishAs" checked={draft.publishAs === 'draft'} onChange={() => set({ publishAs: 'draft' })}/>
                    <b>Save as draft</b>
                    <small>Keep private inside Brand Studio until you are ready to submit.</small>
                  </label>
                </>
              ) : (
                <>
                  <label className={draft.publishAs === 'schedule' ? 'on' : ''}>
                    <input type="radio" name="publishAs" checked={draft.publishAs === 'schedule'} onChange={() => set({ publishAs: 'schedule' })}/>
                    <b>Publish as scheduled</b>
                    <small>Goes live automatically at start time.</small>
                  </label>
                  <label className={draft.publishAs === 'now' ? 'on' : ''}>
                    <input type="radio" name="publishAs" checked={draft.publishAs === 'now'} onChange={() => set({ publishAs: 'now' })}/>
                    <b>Publish now</b>
                    <small>Becomes active immediately.</small>
                  </label>
                </>
              )}
            </div>
          </div>
        )}

        {step === 4 && (
          <div className="ad-form ad-review">
            <div className="ad-review-block">
              <b>Ad Format &amp; Spec</b>
              <p>{AD_FORMATS[draft.adFormat].label} · {AD_FORMATS[draft.adFormat].storageLabel}</p>
            </div>
            <div className="ad-review-block">
              <b>Campaign &amp; Objective</b>
              <p>{draft.name.trim()} · {CAMPAIGN_OBJECTIVES[draft.objective].label}</p>
            </div>
            <div className="ad-review-block">
              <b>Advertiser &amp; Placements</b>
              <p>
                {draft.advertiserName.trim()}
                {selectedBrand?.handle ? ` (@${selectedBrand.handle})` : ''}
                {' · '}
                {draft.placements.map(pl => AD_PLACEMENTS[pl].label).join(', ')}
                {draft.qrEnabled ? ' · QR Pass enabled' : ''}
              </p>
            </div>
            <div className="ad-review-block">
              <b>Call to action</b>
              <p>{CTA_LABELS[draft.cta]} → <span className="ad-url">{draft.destinationUrl.trim()}</span></p>
            </div>
            <div className="ad-review-block">
              <b>Target colleges ({targets.length})</b>
              <div className="college-chips">
                {targets.map(chip => <span key={chip.id} className="college-chip static">{chip.short_name || chip.name}</span>)}
              </div>
            </div>
            <div className="ad-review-block">
              <b>Schedule</b>
              <p>{draft.startAt.replace('T', ' ')} → {draft.endAt.replace('T', ' ')} (your local time)</p>
            </div>
            <div className="ad-preview-frame">
              <p className="ad-eyebrow">Mobile preview</p>
              <AdPreviewCard ad={previewAd}/>
            </div>
          </div>
        )}
      </div>

      {uploading && (
        <div className="ad-upload-progress" role="status">
          <span className="bar"><i style={{ width: `${progress}%` }}/></span>
          <span>{stageLabel(uploadStage, progress)}</span>
          <button type="button" onClick={() => abortRef.current?.abort()}>Cancel upload</button>
        </div>
      )}

      <div className="ad-wizard-footer">
        <button className="ad-secondary" onClick={() => goStep(step - 1)} disabled={step === 0 || busy || uploading}>
          Back
        </button>
        {!canNext && problems[0] && (
          <span className="ad-wizard-hint" role="status">{problems[0]}</span>
        )}
        {problems.length > 0 && step === STEPS.length - 1 ? null : (
          <button className="ad-primary" onClick={() => void advance()} disabled={!canNext || busy || uploading}>
            {busy
              ? 'Saving…'
              : step === STEPS.length - 1
                ? (ownerMode === 'brand' && draft.publishAs === 'review'
                  ? 'Submit for review'
                  : mode === 'create'
                    ? 'Create campaign'
                    : 'Save changes')
                : 'Next'}
          </button>
        )}
      </div>
    </div>
  )
}

const isSupabaseAccept = 'image/jpeg,image/png,image/webp,video/mp4,video/webm,video/quicktime'

function AdPreviewCard({
  ad,
}: {
  ad: {
    advertiser_name: string
    advertiser_logo_url: string | null
    headline: string
    description: string
    cta: CtaKey
    destination_url: string
    ad_format: AdFormat
    creative_kind: 'image' | 'video'
    creative_url: string
    creative_mime: string | null
    creative_thumb_url: string | null
    creative_duration_seconds: number | null
    slides: Array<{ id: string; kind: 'image' | 'video'; url: string; headline: string }>
    collection: Array<{ id: string; title: string; price: string; url: string }>
  }
}) {
  const initials = ad.advertiser_name.trim().split(/\s+/).filter(Boolean).map(p => p[0]).slice(0, 2).join('').toUpperCase() || 'SP'
  const vertical = ad.ad_format === 'story' || ad.ad_format === 'reels'

  return (
    <article className={`post-card ad-card preview fmt-${ad.ad_format}`} aria-label="Mobile preview of the sponsored card">
      <div className="post-head">
        <span className="post-author-link static">
          <span className="avatar post-avatar">
            {ad.advertiser_logo_url ? <img src={ad.advertiser_logo_url} alt=""/> : <span className="ad-initials">{initials}</span>}
          </span>
          <span className="post-id">
            <span className="post-namerow"><b>{ad.advertiser_name}</b></span>
            <span className="post-idline ad-sponsored-line">
              <span className="badge ad-sponsored-badge">Sponsored</span>
              <span className="ad-obj-pill">{AD_FORMATS[ad.ad_format].label}</span>
            </span>
          </span>
        </span>
      </div>
      <div className="post-content">
        <p className="post-body">{ad.headline}</p>
        {ad.ad_format === 'carousel' && ad.slides.length > 0 ? (
          <div className="ad-carousel-preview">
            {ad.slides.map(s => (
              <div key={s.id} className="ad-carousel-slide">
                {s.kind === 'video' ? <video src={s.url} muted playsInline/> : <img src={s.url} alt=""/>}
                {s.headline && <small>{s.headline}</small>}
              </div>
            ))}
          </div>
        ) : ad.creative_kind === 'video' && ad.creative_url ? (
          <video className={`post-media ad-media${vertical ? ' vertical' : ''}`} src={ad.creative_url} poster={ad.creative_thumb_url ?? undefined} controls muted playsInline preload="metadata"/>
        ) : ad.creative_url ? (
          <img className={`post-media ad-media${vertical ? ' vertical' : ''}`} src={ad.creative_url} alt=""/>
        ) : null}

        {ad.ad_format === 'collection' && ad.collection.length > 0 && (
          <div className="ad-collection-rail">
            {ad.collection.map(p => (
              <div key={p.id} className="ad-collection-card">
                <img src={p.url} alt={p.title}/>
                <b>{p.title}</b>
                {p.price && <span>{p.price}</span>}
              </div>
            ))}
          </div>
        )}

        <p className="post-body ad-desc">{ad.description}</p>
        <span className="ad-cta static">{CTA_LABELS[ad.cta]}</span>
        <p className="ad-fineprint">Sponsored by {ad.advertiser_name}</p>
      </div>
    </article>
  )
}

export type { CampaignStatus }
export default CampaignWizard
