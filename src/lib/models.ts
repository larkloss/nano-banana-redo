import type { ImageSize, Provider, ThinkingChoice } from '../types'

export interface ModelInfo {
  id: string
  label: string
  description: string
  provider: Provider
  // Video models return an mp4 instead of a still, which changes the prompt
  // editor (one whole box), the option set and how results are displayed
  output: 'image' | 'video'
  supportsImageSize: boolean
  supportsThinking: boolean
  // The thinking levels the user chooses between, where the choice is
  // offered. Without it a model that thinks is asked for 'high'.
  thinkingLevels?: readonly ThinkingChoice[]
  // Google Search / Image Search grounding tools (Nano Banana 3 and 2.1)
  supportsGrounding: boolean
  // Reference images the model accepts in one request
  maxReferences: number
  supportsSystemInstruction: boolean
  // xAI exposes a 1k/2k resolution switch instead of Gemini's 1K/2K/4K sizes
  supportsResolution: boolean
  // Reference images: Gemini takes them inline; xAI routes them through a
  // separate image-editing endpoint that this app doesn't call yet
  supportsReferences: boolean
  aspectRatios: string[]
  // Short tag used in downloaded filenames, e.g. abigail-<filenameSlug>_<timestamp>_01.png
  filenameSlug: string
  // Edits only where a mask allows ("hard mask-based editing": the picture
  // and a black-and-white mask of the same size) — what painted edits in the
  // edit studio are made with
  supportsMaskEdit?: boolean
  // The model's name on Google Cloud (Vertex AI). Without one the model is
  // not offered through Vertex AI.
  vertexId?: string
}

const EXTENDED_RATIOS = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', '1:4', '4:1', '1:8', '8:1']
// xAI's documented set (plus the shared "Auto" chip, which maps to aspect_ratio: auto)
const XAI_RATIOS = [
  '1:1',
  '16:9',
  '9:16',
  '4:3',
  '3:4',
  '3:2',
  '2:3',
  '2:1',
  '1:2',
  '19.5:9',
  '9:19.5',
  '20:9',
  '9:20',
]

const OMNI_RATIOS = ['16:9', '9:16']
// GPT Image 2+ accepts arbitrary WIDTHxHEIGHT sizes (divisible by 16, between
// 1:3 and 3:1), so the familiar ratio chips map onto concrete sizes in openai.ts
const OPENAI_RATIOS = ['1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16', '21:9']

export const OMNI_RESOLUTIONS = ['360p', '720p', '1080p', '4k'] as const

// From least to most thinking; 'high' is what this app has always asked for
export const THINKING_CHOICES: readonly ThinkingChoice[] = ['minimal', 'medium', 'high']
export const THINKING_LABELS: Record<ThinkingChoice, string> = { minimal: 'Minimal', medium: 'Medium', high: 'High' }

export const MODELS: ModelInfo[] = [
  {
    // Sizes are 1K to 4K here. The model also answers at 8K (67 MP): not
    // offered, since nothing downstream — the edit studio's compositor above
    // all — is built for pictures that large.
    id: 'gemini-nano-banana-3',
    label: 'Nano Banana 3',
    description: 'Newest image model · up to 4K · 14 references · thinking level of your choice · search grounding',
    provider: 'gemini',
    output: 'image',
    supportsImageSize: true,
    supportsThinking: true,
    thinkingLevels: THINKING_CHOICES,
    supportsGrounding: true,
    maxReferences: 14,
    supportsSystemInstruction: true,
    supportsResolution: false,
    supportsReferences: true,
    aspectRatios: EXTENDED_RATIOS,
    filenameSlug: 'nano-banana-3',
    supportsMaskEdit: true,
    vertexId: 'gemini-nano-banana-3',
  },
  {
    id: 'gemini-nano-banana-2.1',
    label: 'Nano Banana 2.1',
    description: 'Previous generation · up to 4K · 14 references · high thinking · search grounding',
    provider: 'gemini',
    output: 'image',
    supportsImageSize: true,
    supportsThinking: true,
    supportsGrounding: true,
    maxReferences: 14,
    supportsSystemInstruction: true,
    supportsResolution: false,
    supportsReferences: true,
    aspectRatios: EXTENDED_RATIOS,
    filenameSlug: 'nano-banana-2-1',
    vertexId: 'gemini-nano-banana-2.1',
  },
  {
    id: 'gemini-3-pro-image-preview',
    label: 'Nano Banana Pro',
    description: 'Gemini 3 Pro Image · highest quality, up to 4K',
    provider: 'gemini',
    output: 'image',
    supportsImageSize: true,
    supportsThinking: false,
    supportsGrounding: false,
    maxReferences: 6,
    supportsSystemInstruction: true,
    supportsResolution: false,
    supportsReferences: true,
    aspectRatios: EXTENDED_RATIOS,
    filenameSlug: 'pro',
    // (no "-preview" on Google Cloud)
    vertexId: 'gemini-3-pro-image',
  },
  {
    id: 'gemini-omni-1.1-flash',
    label: 'Gemini Omni 1.1 Flash',
    description: 'Video with audio · 360p draft → 4K · uses your Gemini key',
    provider: 'gemini',
    output: 'video',
    supportsImageSize: false,
    supportsThinking: false,
    supportsGrounding: false,
    maxReferences: 6,
    // Omni rejects system instructions, temperature and negative prompts —
    // negatives go in the prompt itself ("no dialogue", "no scene cuts")
    supportsSystemInstruction: false,
    supportsResolution: false,
    supportsReferences: true,
    aspectRatios: OMNI_RATIOS,
    filenameSlug: 'omni',
  },
  {
    id: 'gpt-image-2.5-flare',
    label: 'GPT Image 2.5 Flare',
    description: 'OpenAI · fast, high-quality everyday generation · needs an OpenAI key',
    provider: 'openai',
    output: 'image',
    supportsImageSize: false,
    supportsThinking: false,
    supportsGrounding: false,
    maxReferences: 6,
    supportsSystemInstruction: false,
    supportsResolution: false,
    supportsReferences: true,
    aspectRatios: OPENAI_RATIOS,
    filenameSlug: 'gpt25-flare',
  },
  {
    id: 'gpt-image-2.5-sunburst',
    label: 'GPT Image 2.5 Sunburst',
    description: 'OpenAI · best when editing precision matters (reference photos) · needs an OpenAI key',
    provider: 'openai',
    output: 'image',
    supportsImageSize: false,
    supportsThinking: false,
    supportsGrounding: false,
    maxReferences: 6,
    supportsSystemInstruction: false,
    supportsResolution: false,
    supportsReferences: true,
    aspectRatios: OPENAI_RATIOS,
    filenameSlug: 'gpt25-sunburst',
  },
  {
    id: 'gpt-image-2',
    label: 'GPT Image 2',
    description: 'OpenAI · previous generation',
    provider: 'openai',
    output: 'image',
    supportsImageSize: false,
    supportsThinking: false,
    supportsGrounding: false,
    maxReferences: 6,
    supportsSystemInstruction: false,
    supportsResolution: false,
    supportsReferences: true,
    aspectRatios: OPENAI_RATIOS,
    filenameSlug: 'gpt2',
  },
  {
    id: 'grok-imagine-image-2.0',
    label: 'Grok Imagine 2.0',
    description: 'xAI Imagine 2.0 · newest · adds a low/medium quality switch',
    provider: 'xai',
    output: 'image',
    supportsImageSize: false,
    supportsThinking: false,
    supportsGrounding: false,
    maxReferences: 6,
    supportsSystemInstruction: false,
    supportsResolution: true,
    supportsReferences: true,
    aspectRatios: XAI_RATIOS,
    filenameSlug: 'grok2',
  },
  {
    id: 'grok-imagine-image-quality',
    label: 'Grok Imagine Quality',
    description: 'xAI Imagine · $0.05/image · 1k/2k · needs an xAI key',
    provider: 'xai',
    output: 'image',
    supportsImageSize: false,
    supportsThinking: false,
    supportsGrounding: false,
    maxReferences: 6,
    supportsSystemInstruction: false,
    supportsResolution: true,
    supportsReferences: true,
    aspectRatios: XAI_RATIOS,
    filenameSlug: 'grok-quality',
  },
  {
    id: 'grok-imagine-image',
    label: 'Grok Imagine',
    description: 'xAI Imagine · $0.02/image · cheaper drafts',
    provider: 'xai',
    output: 'image',
    supportsImageSize: false,
    supportsThinking: false,
    supportsGrounding: false,
    maxReferences: 6,
    supportsSystemInstruction: false,
    supportsResolution: true,
    supportsReferences: true,
    aspectRatios: XAI_RATIOS,
    filenameSlug: 'grok',
  },
]

export function getModel(id: string): ModelInfo {
  return MODELS.find((m) => m.id === id) ?? MODELS[0]
}

// The answer size to ask a Gemini image model for, so that the answer comes
// at about a picture's own resolution (part of it is pasted back into the
// picture, and would look softer than the rest otherwise). By area, not by
// the longer side: a long thin picture is no bigger.
export function imageSizeForPixels(width: number, height: number): ImageSize {
  const megapixels = (width * height) / 1e6
  return megapixels > 5.5 ? '4K' : megapixels > 1.6 ? '2K' : '1K'
}

export function getProvider(id: string): Provider {
  return getModel(id).provider
}

export const PROVIDER_LABELS: Record<Provider, string> = {
  gemini: 'Google Gemini',
  openai: 'OpenAI GPT Image',
  xai: 'xAI Grok',
}

export const PROVIDER_ORDER: Provider[] = ['gemini', 'openai', 'xai']
