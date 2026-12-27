import { z } from 'zod'
import { SERVER_MODELS } from './ai-provider'
import type { DiversityPair } from './design-diversity'
import type { ModelUsage } from './model-usage'

export const VARIANTS = [
  {
    id: 'minimal',
    label: 'Minimalist',
    sigil: 'M',
    temperature: 0.3,
  },
  {
    id: 'rich',
    label: 'Editorial',
    sigil: 'E',
    temperature: 0.7,
  },
  {
    id: 'playful',
    label: 'Vivid',
    sigil: 'V',
    temperature: 1.0,
  },
] as const

export type VariantId = (typeof VARIANTS)[number]['id']

/** Public identity of the model that produced a candidate (shown on tabs / evidence board). */
export type CandidateModel = {
  id: string
  name: string
  providerId: string
  /** Model id the provider reported for the finished response. */
  servedId?: string
  /** Tokens reported for this candidate, retries and redesigns included, with the estimated cost. */
  usage?: ModelUsage | null
}

/** A server-side model slot. Every id must also be listed in lib/models.json (getModelClient allowlist). */
export type BattleModel = CandidateModel & { provider: string; temperature?: number }

/** Judge seats, same provider: a model that did not compete in this run goes first. */
export function judgeAttempts(competitorIds: Iterable<string>): BattleModel[] {
  const used = new Set(competitorIds)
  return [...SERVER_MODELS.filter((m) => !used.has(m.id)), ...SERVER_MODELS.filter((m) => used.has(m.id))]
}

export function publicModel(m: { id: string; name: string; providerId: string }): CandidateModel {
  return { id: m.id, name: m.name, providerId: m.providerId }
}

// LLM-facing schema (OpenAI structured outputs: no optional fields).
export const verdictSchema = z.object({
  winnerId: z
    .enum(['minimal', 'rich', 'playful'])
    .describe('Id of the candidate that best fulfils the brief.'),
  reasoning: z
    .string()
    .describe('One short sentence explaining the verdict in editorial voice.'),
  scores: z
    .array(
      z.object({
        id: z.enum(['minimal', 'rich', 'playful']),
        clarity: z.number().min(0).max(1),
        completeness: z.number().min(0).max(1).describe('Every required function and piece of content is really there and works.'),
        adherence: z.number().min(0).max(1).describe('How fully it realises its OWN assigned design direction.'),
        identity: z.number().min(0).max(1).describe('Recognisable visual identity.'),
        layout: z.number().min(0).max(1).describe('Originality of the layout.'),
        typography: z.number().min(0).max(1),
        color: z.number().min(0).max(1),
        composition: z.number().min(0).max(1).describe('Order, pacing and composition of the sections.'),
        components: z.number().min(0).max(1).describe('Choice and arrangement of components.'),
        hierarchy: z.number().min(0).max(1),
        quality: z.number().min(0).max(1).describe('Overall design quality.'),
        comment: z
          .string()
          .describe('One short critique of this candidate, ~10 words.'),
      }),
    )
    .describe('One scoring entry per candidate.'),
})

export type JudgeVerdict = z.infer<typeof verdictSchema>

/** The judge's design criteria; their mean is the public "polish" score. */
export const DESIGN_CRITERIA = ['identity', 'layout', 'typography', 'color', 'composition', 'components', 'hierarchy', 'quality'] as const
export type DesignCriteria = Record<(typeof DESIGN_CRITERIA)[number] | 'completeness' | 'adherence', number>

/** Scores are null when the judge was unavailable — never fabricated. */
export type VerdictScore = {
  id: VariantId
  clarity: number | null
  fit: number | null
  polish: number | null
  composite: number | null
  comment: string
  /** The judge's detailed marks behind fit (completeness, adherence) and polish (the rest). */
  criteria?: DesignCriteria
  /** Taken off polish because the source measurably duplicates another candidate. */
  duplicationPenalty?: number
}

export type Verdict = {
  /** null when the verdict is provisional (no judge) — the client reconciles a winner from evidence/health. */
  winnerId: VariantId | null
  reasoning: string
  scores: VerdictScore[]
  /** true when both judge attempts failed; scores are null and nothing was invented. */
  provisional?: boolean
  judge?: CandidateModel | null
  /** Measured from the generated source (lib/design-diversity.ts), not an opinion of the judge. */
  diversity?: DiversityPair<VariantId>[]
  /** One plain sentence about how different the three designs are. */
  diversityNote?: string
}

/** Shown when a run's designs exist nowhere any more: not in the browser, on the server or in a preview. */
export const LOST_RUN = 'These designs were not saved before EvoStack closed, and no copy is left on the server. Generate again to replace them.'

export type TournamentEvent =
  | { type: 'candidate_start'; id: VariantId; label: string; sigil: string; model?: CandidateModel; note?: string }
  | { type: 'candidate_chunk'; id: VariantId; fragment: any; model?: CandidateModel }
  | { type: 'candidate_done'; id: VariantId; fragment: any; model?: CandidateModel }
  | { type: 'candidate_error'; id: VariantId; error: string; model?: CandidateModel }
  | { type: 'verdict'; verdict: Verdict }
  | { type: 'tournament_done' }
