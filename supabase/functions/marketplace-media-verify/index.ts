// CAMPUS edge function: marketplace-media-verify
// Server-authoritative raster image verification, bounded upload proxy,
// intent-bound Supabase verification, and service-role verified backfill.

import { initPhoton, PhotonImage } from 'npm:@cf-wasm/photon@0.4.2/others'
import { decodeFrames } from 'npm:modern-gif@2.1.0'
import {
  DecoderUnavailableError,
  sanitizeGifMetadataBytes,
  type RasterDecodeFn,
  type RasterFormat,
} from '../_shared/imageValidation.ts'
import { createMarketplaceMediaVerifyHandler } from './handler.ts'

let photonReadyPromise: Promise<void> | null = null

async function ensurePhotonInitialized(): Promise<void> {
  if (!photonReadyPromise) {
    photonReadyPromise = (async () => {
      const wasmUrl = import.meta.resolve('npm:@cf-wasm/photon@0.4.2/photon.wasm')
      const res = await fetch(wasmUrl)
      if (!res.ok) {
        throw new DecoderUnavailableError(`Failed to load photon.wasm (${res.status}).`)
      }
      await initPhoton(await res.arrayBuffer())
    })().catch(err => {
      photonReadyPromise = null
      if (err instanceof DecoderUnavailableError) throw err
      throw new DecoderUnavailableError('Photon WASM initialization failed.')
    })
  }
  await photonReadyPromise
}

const denoRasterDecoder: RasterDecodeFn = async (bytes: Uint8Array, format: RasterFormat) => {
  if (format === 'gif') {
    // Ensure a standalone ArrayBuffer view when bytes is a zero-copy multipart subarray (`bytes.byteOffset > 0`)
    const gifSource = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice()
    const frames = decodeFrames(gifSource)
    let totalPixels = 0
    for (const f of frames) {
      const w = Number(f.width ?? 0)
      const h = Number(f.height ?? 0)
      if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1) {
        throw new Error('Invalid GIF frame dimensions.')
      }
      if (!f.data || f.data.byteLength < w * h * 4) {
        throw new Error('Truncated GIF pixel frame.')
      }
      totalPixels += w * h
    }
    const canonicalBytes = sanitizeGifMetadataBytes(bytes) ?? undefined
    return {
      width: Number(frames[0]?.width ?? 0),
      height: Number(frames[0]?.height ?? 0),
      frameCount: frames.length,
      totalPixels,
      ...(canonicalBytes ? { canonicalBytes } : {}),
    }
  }

  await ensurePhotonInitialized()
  const img = PhotonImage.new_from_byteslice(bytes)
  try {
    const width = img.get_width()
    const height = img.get_height()
    const rgba = img.get_raw_pixels()
    if (rgba.byteLength < width * height * 4) {
      throw new Error('Decoded raster pixel buffer mismatch.')
    }
    const canonicalBytes = format === 'jpeg'
      ? img.get_bytes_jpeg(88)
      : format === 'webp'
        ? img.get_bytes_webp()
        : img.get_bytes()
    return { width, height, frameCount: 1, totalPixels: width * height, canonicalBytes }
  } finally {
    img.free()
  }
}

const handler = createMarketplaceMediaVerifyHandler({
  env: key => Deno.env.get(key),
  decodeRaster: denoRasterDecoder,
})

Deno.serve((req, info) => {
  const remoteAddr = (info as { remoteAddr?: { transport?: string; hostname?: string } } | undefined)?.remoteAddr
  const verifiedRemoteIp = remoteAddr?.transport === 'tcp' && typeof remoteAddr.hostname === 'string'
    ? remoteAddr.hostname
    : null
  return handler(req, { remoteIp: verifiedRemoteIp })
})
