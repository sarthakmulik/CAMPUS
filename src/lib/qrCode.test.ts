import test from 'node:test'
import assert from 'node:assert/strict'
import { buildBrandQrUrl, generateQrMatrix, qrMatrixToSvg } from './qrCode'

function checkFinderPattern(modules: Uint8Array, size: number, top: number, left: number) {
  for (let dy = 0; dy < 7; dy++) {
    for (let dx = 0; dx < 7; dx++) {
      const expected =
        dy === 0 || dy === 6 || dx === 0 || dx === 6 || (dy >= 2 && dy <= 4 && dx >= 2 && dx <= 4)
          ? 1
          : 0
      assert.equal(
        modules[(top + dy) * size + (left + dx)],
        expected,
        `Finder pattern mismatch at (${top + dy}, ${left + dx})`,
      )
    }
  }
}

test('generateQrMatrix produces spec-compliant finder, timing, dark module and SVG', () => {
  const shortUrl = buildBrandQrUrl('brewlab_pune')
  const q1 = generateQrMatrix(shortUrl)
  assert.ok(q1.version >= 1 && q1.version <= 10)
  assert.equal(q1.size, 17 + q1.version * 4)
  assert.equal(q1.modules.length, q1.size * q1.size)

  // All 3 finder patterns intact
  checkFinderPattern(q1.modules, q1.size, 0, 0)
  checkFinderPattern(q1.modules, q1.size, 0, q1.size - 7)
  checkFinderPattern(q1.modules, q1.size, q1.size - 7, 0)

  // Timing patterns alternating along row 6 and col 6
  for (let i = 8; i < q1.size - 8; i++) {
    assert.equal(q1.modules[6 * q1.size + i], i % 2 === 0 ? 1 : 0)
    assert.equal(q1.modules[i * q1.size + 6], i % 2 === 0 ? 1 : 0)
  }

  // Mandatory dark module at (size - 8, 8)
  assert.equal(q1.modules[(q1.size - 8) * q1.size + 8], 1)

  const svg = qrMatrixToSvg(q1)
  assert.ok(svg.startsWith('<svg '))
  assert.ok(svg.includes(`viewBox="0 0 ${q1.size + 8} ${q1.size + 8}"`))
  assert.ok(svg.includes('<path d="M'))
})

test('generateQrMatrix scales across longer campaign URLs and UTF-8 payloads', () => {
  const longCampaignUrl = buildBrandQrUrl(
    'camp-0123456789abcdef',
    '11111111-2222-4333-8444-555555555555',
  )
  const qLong = generateQrMatrix(longCampaignUrl)
  assert.ok(qLong.version >= 4, 'longer campaign URL should select version >= 4')
  checkFinderPattern(qLong.modules, qLong.size, 0, 0)

  const utf8 = generateQrMatrix('https://campus.social/#brand/chai_time_₹99')
  assert.ok(utf8.modules.length === utf8.size * utf8.size)
})

test('generateQrMatrix throws explicit error above Version 10 capacity', () => {
  assert.throws(
    () => generateQrMatrix('https://campus.social/#' + 'x'.repeat(240)),
    /exceeds supported Version 10 capacity/,
  )
})
