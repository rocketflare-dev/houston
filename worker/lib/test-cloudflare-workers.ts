// Test-only stand-in for the `cloudflare:workers` module (vitest.config.ts aliases it), so modules that import the
// Durable Object class load under node. The object itself only runs in workerd.
export abstract class DurableObject<E = unknown> {
  constructor(
    protected ctx: unknown,
    protected env: E,
  ) {}
}
