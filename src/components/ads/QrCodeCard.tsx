import { useMemo, useState } from 'react'
import { Check, Copy, Download, ExternalLink, QrCode, ShieldCheck, Sparkles } from 'lucide-react'
import { generateQrMatrix, qrMatrixToSvg } from '../../lib/qrCode'

export type QrCodeCardProps = {
  title: string
  subtitle?: string | null
  handle?: string | null
  verified?: boolean
  url: string
  scanCount?: number | null
  logoUrl?: string | null
  badgeLabel?: string
  compact?: boolean
  onPreview?: () => void
  flash?: (msg: string) => void
}

function downloadBlob(blob: Blob, filename: string) {
  const objectUrl = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = objectUrl
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000)
}

export function QrCodeCard({
  title,
  subtitle,
  handle,
  verified,
  url,
  scanCount,
  logoUrl,
  badgeLabel = 'CAMPUS QR PASS',
  compact = false,
  onPreview,
  flash,
}: QrCodeCardProps) {
  const [copied, setCopied] = useState(false)

  const matrix = useMemo(() => {
    try {
      return generateQrMatrix(url)
    } catch {
      return null
    }
  }, [url])

  const pathData = useMemo(() => {
    if (!matrix) return ''
    const parts: string[] = []
    for (let r = 0; r < matrix.size; r++) {
      for (let c = 0; c < matrix.size; c++) {
        if (matrix.modules[r * matrix.size + c]) {
          parts.push(`M${c + 4},${r + 4}h1v1h-1z`)
        }
      }
    }
    return parts.join('')
  }, [matrix])

  const safeFileSlug = (handle || title || 'campus-brand')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'campus-brand'

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
      flash?.('QR destination link copied.')
      setTimeout(() => setCopied(false), 1800)
    } catch {
      flash?.(url)
    }
  }

  const handleDownloadSvg = () => {
    if (!matrix) return
    const svg = qrMatrixToSvg(matrix, 4, '#111827', '#ffffff')
    downloadBlob(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }), `${safeFileSlug}-qr.svg`)
    flash?.('Downloaded vector SVG QR.')
  }

  const handleDownloadPng = () => {
    if (!matrix) return
    const canvas = document.createElement('canvas')
    const W = 720
    const H = 880
    canvas.width = W
    canvas.height = H
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    // Branded dark slate / gradient poster backdrop
    const bgGrad = ctx.createLinearGradient(0, 0, W, H)
    bgGrad.addColorStop(0, '#131d3b')
    bgGrad.addColorStop(0.55, '#251e59')
    bgGrad.addColorStop(1, '#3b1c5a')
    ctx.fillStyle = bgGrad
    ctx.fillRect(0, 0, W, H)

    // White QR ticket card
    const cardX = 54
    const cardY = 58
    const cardW = W - 108
    const cardH = H - 116
    ctx.fillStyle = '#ffffff'
    ctx.beginPath()
    ctx.roundRect(cardX, cardY, cardW, cardH, 36)
    ctx.fill()

    // Header text
    ctx.fillStyle = '#6654f5'
    ctx.font = '700 22px system-ui, -apple-system, sans-serif'
    ctx.textAlign = 'center'
    ctx.fillText(badgeLabel.toUpperCase(), W / 2, cardY + 56)

    ctx.fillStyle = '#111827'
    ctx.font = '800 34px system-ui, -apple-system, sans-serif'
    ctx.fillText(title.slice(0, 28), W / 2, cardY + 102)

    if (handle) {
      ctx.fillStyle = '#6b7280'
      ctx.font = '600 22px system-ui, -apple-system, sans-serif'
      ctx.fillText(`@${handle}${verified ? ' ✓ Verified' : ''}`, W / 2, cardY + 136)
    }

    // Crisp QR modules centered inside white box with 4-module quiet zone
    const qrBoxSize = 440
    const qrOriginX = (W - qrBoxSize) / 2
    const qrOriginY = cardY + 168
    const totalMods = matrix.size + 8
    const modPx = qrBoxSize / totalMods

    ctx.fillStyle = '#ffffff'
    ctx.fillRect(qrOriginX, qrOriginY, qrBoxSize, qrBoxSize)
    ctx.fillStyle = '#111827'
    for (let r = 0; r < matrix.size; r++) {
      for (let c = 0; c < matrix.size; c++) {
        if (matrix.modules[r * matrix.size + c]) {
          ctx.fillRect(
            Math.floor(qrOriginX + (c + 4) * modPx),
            Math.floor(qrOriginY + (r + 4) * modPx),
            Math.ceil(modPx),
            Math.ceil(modPx)
          )
        }
      }
    }

    ctx.fillStyle = '#4b5563'
    ctx.font = '600 20px system-ui, -apple-system, sans-serif'
    ctx.fillText('Scan to open Brand Showcase & Active Offers', W / 2, qrOriginY + qrBoxSize + 52)
    ctx.fillStyle = '#9ca3af'
    ctx.font = '500 17px system-ui, -apple-system, sans-serif'
    ctx.fillText(url.slice(0, 56), W / 2, qrOriginY + qrBoxSize + 84)

    canvas.toBlob(blob => {
      if (blob) {
        downloadBlob(blob, `${safeFileSlug}-campus-qr.png`)
        flash?.('Downloaded printable PNG flyer QR.')
      }
    }, 'image/png')
  }

  const totalSize = matrix ? matrix.size + 8 : 33

  return (
    <div className={`qr-card${compact ? ' compact' : ''}`}>
      <div className="qr-card-top">
        <span className="qr-card-eyebrow">
          <QrCode size={13} aria-hidden="true"/> {badgeLabel}
        </span>
        {typeof scanCount === 'number' && (
          <span className="qr-scan-pill" title="Recorded QR scans">
            <Sparkles size={12} aria-hidden="true"/> {scanCount.toLocaleString()} {scanCount === 1 ? 'scan' : 'scans'}
          </span>
        )}
      </div>

      <div className="qr-brand-row">
        {logoUrl ? (
          <img className="qr-brand-logo" src={logoUrl} alt="" />
        ) : (
          <span className="qr-brand-logo fallback" aria-hidden="true">
            {title.slice(0, 2).toUpperCase() || 'BR'}
          </span>
        )}
        <div className="qr-brand-copy">
          <b>
            {title}
            {verified && (
              <span className="brand-verified-badge" title="Verified Brand ID">
                <ShieldCheck size={14} aria-hidden="true"/> Verified
              </span>
            )}
          </b>
          {handle && <span>@{handle}</span>}
          {subtitle && <small>{subtitle}</small>}
        </div>
      </div>

      {matrix && (
        <div className="qr-matrix-wrap">
          <svg
            className="qr-matrix-svg"
            viewBox={`0 0 ${totalSize} ${totalSize}`}
            shapeRendering="crispEdges"
            role="img"
            aria-label={`QR code linking to ${title}`}
          >
            <rect width={totalSize} height={totalSize} fill="#ffffff" />
            <path d={pathData} fill="#111827" />
          </svg>
        </div>
      )}

      <p className="qr-url-preview" title={url}>{url}</p>

      <div className="qr-actions">
        <button type="button" className="ad-primary qr-btn" onClick={handleDownloadPng}>
          <Download size={14} aria-hidden="true"/> PNG Flyer
        </button>
        <button type="button" className="ad-secondary qr-btn" onClick={handleDownloadSvg}>
          <Download size={14} aria-hidden="true"/> SVG
        </button>
        <button type="button" className="ad-secondary qr-btn" onClick={() => void handleCopy()}>
          {copied ? <Check size={14} aria-hidden="true"/> : <Copy size={14} aria-hidden="true"/>}
          {copied ? 'Copied' : 'Copy link'}
        </button>
        {onPreview && (
          <button type="button" className="ad-action qr-btn" onClick={onPreview}>
            <ExternalLink size={14} aria-hidden="true"/> Open landing
          </button>
        )}
      </div>
    </div>
  )
}

export default QrCodeCard
