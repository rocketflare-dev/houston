// Imported first by main.tsx: zod must not try `new Function` (its fast path), which the CSP's script-src 'self'
// refuses and reports. Schemas read this when they are built, so it runs before any module that defines one.
import { z } from 'zod'

z.config({ jitless: true })
