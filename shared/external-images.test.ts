import { describe, expect, it } from 'vitest'
import { externalImageLabel } from './external-images.ts'

const ORIGIN = 'https://houston.example.com'

describe('externalImageLabel', () => {
  it('labels an image from another host with that host', () => {
    expect(externalImageLabel('https://img.example.net/a.png?d=secret', ORIGIN)).toBe('[image: img.example.net]')
    expect(externalImageLabel('//img.example.net/a.png', ORIGIN)).toBe('[image: img.example.net]')
  })

  it('lets same-origin, relative and data: images load', () => {
    for (const src of ['/logo.svg', 'logo.svg', `${ORIGIN}/a.png`, 'data:image/png;base64,AAAA']) expect(externalImageLabel(src, ORIGIN)).toBeNull()
  })

  it('treats another port or scheme as another origin', () => {
    expect(externalImageLabel('http://houston.example.com/a.png', ORIGIN)).toBe('[image: houston.example.com]')
    expect(externalImageLabel('https://houston.example.com:8443/a.png', ORIGIN)).toBe('[image: houston.example.com:8443]')
  })
})
