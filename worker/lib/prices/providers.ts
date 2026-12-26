// Who bills a call: `gen_ai.provider.name` as senders write it, and the price file's own provider names, both as one
// family. A price only ever serves its own family: the same model costs something else at a reseller.

export const FAMILIES = ['anthropic', 'openai', 'gemini', 'vertex', 'cloudflare', 'bedrock', 'azure', 'azure_ai', 'mistral', 'cohere', 'xai', 'deepseek', 'groq'] as const
export type Family = (typeof FAMILIES)[number]

// semconv names first, then what else is around (older `gen_ai.system` values, SDKs' own provider ids)
const SENT: Record<Family, string[]> = {
  anthropic: ['anthropic'],
  openai: ['openai'],
  gemini: ['gcp.gemini', 'gcp.gen_ai', 'gemini', 'google', 'google.generative-ai', 'google_genai'],
  vertex: ['gcp.vertex_ai', 'vertex_ai', 'vertexai', 'google.vertex'],
  cloudflare: ['cloudflare.workers_ai', 'cloudflare', 'workers_ai', 'workers-ai', 'workersai', 'workersai.chat'],
  bedrock: ['aws.bedrock', 'aws_bedrock', 'bedrock', 'amazon-bedrock'],
  azure: ['azure.ai.openai', 'az.ai.openai', 'azure_openai', 'azure-openai', 'azure'],
  azure_ai: ['azure.ai.inference', 'az.ai.inference', 'azure_ai'],
  mistral: ['mistral_ai', 'mistralai', 'mistral'],
  cohere: ['cohere'],
  xai: ['x_ai', 'xai'],
  deepseek: ['deepseek'],
  groq: ['groq'],
}
const BY_SENT = new Map(FAMILIES.flatMap((f) => SENT[f].map((name) => [name, f] as const)))
/** The API a provider id can end in: `openai.responses`, `anthropic.messages`. */
const API = /\.(?:chat|messages|responses|completion|embeddings?)$/

/** The family behind a span's provider; undefined for one that isn't known (its calls have no price). */
export const familyOf = (provider: string): Family | undefined => {
  const name = provider.trim().toLowerCase()
  return BY_SENT.get(name) ?? BY_SENT.get(name.replace(API, ''))
}

const SOURCE: Record<string, Family> = {
  anthropic: 'anthropic',
  openai: 'openai',
  'text-completion-openai': 'openai',
  gemini: 'gemini',
  cloudflare: 'cloudflare',
  bedrock: 'bedrock',
  bedrock_converse: 'bedrock',
  azure: 'azure',
  azure_ai: 'azure_ai',
  mistral: 'mistral',
  cohere: 'cohere',
  cohere_chat: 'cohere',
  xai: 'xai',
  deepseek: 'deepseek',
  groq: 'groq',
}
/** The family of a price file entry's `litellm_provider`; undefined for the resellers and hosts left out. */
export const sourceFamily = (name: string): Family | undefined => (Object.hasOwn(SOURCE, name) ? SOURCE[name] : /^vertex_ai(?:-|$)/.test(name) ? 'vertex' : undefined)
/** The prefix that family's keys carry there: `vertex_ai/claude-…`. */
export const sourcePrefix = (f: Family) => (f === 'vertex' ? 'vertex_ai/' : `${f}/`)

const OWNERS: [RegExp, Family][] = [
  [/^claude-/, 'anthropic'],
  [/^(?:gpt-|chatgpt-|o\d(?:-|$)|text-embedding-(?:3-|ada-))/, 'openai'],
  [/^(?:models\/)?gemini-/, 'gemini'],
  [/^@cf\//, 'cloudflare'],
  [/^(?:mistral|ministral|magistral|codestral|devstral|pixtral)-/, 'mistral'],
  [/^command-/, 'cohere'],
  [/^grok-/, 'xai'],
  [/^deepseek-/, 'deepseek'],
]
/** Who makes and sells a model under this bare id. An id with a gateway's or a cloud's prefix has no owner. */
export const ownerOf = (model: string): Family | undefined => {
  const id = model.trim().toLowerCase()
  return OWNERS.find(([re]) => re.test(id))?.[1]
}
