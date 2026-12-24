/**
 * Node.js raster decoder wiring (`@cf-wasm/photon` + `modern-gif`) used by
 * automated Vitest / Node `tsx --test` suites to exercise genuine WASM/LZW
 * image decoding identically to Deno Edge Functions.
 */
import { PhotonImage } from '@cf-wasm/photon'
import { decodeFrames } from 'modern-gif'
import { sanitizeGifMetadataBytes, type RasterDecodeFn, type RasterFormat } from './imageValidation.ts'

export const nodeRasterDecoder: RasterDecodeFn = async (bytes: Uint8Array, format: RasterFormat) => {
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
