import { FragmentSchema, fragmentCodeText, fragmentSourceFiles } from './schema'
import { isFormHelper } from './form-helper'
import { ExecutionResult } from './types'
import { ModelMessage, DeepPartial } from 'ai'

export type MessageText = {
  type: 'text'
  text: string
}

export type MessageCode = {
  type: 'code'
  text: string
}

export type MessageImage = {
  type: 'image'
  image: string
}

export type Message = {
  role: 'assistant' | 'user'
  content: Array<MessageText | MessageCode | MessageImage>
  object?: DeepPartial<FragmentSchema>
  result?: ExecutionResult
}

export function toAISDKMessages(messages: Message[]): ModelMessage[] {
  return messages.map((message) => {
    // The platform's own form helper is never edited, so the model does not need to read it.
    const source = fragmentSourceFiles(message.object).filter((file) => !isFormHelper(file.file_path)).map((file) => `FILE: ${file.file_path}\n${file.file_content}`).join('\n\n')
    let includedSource = false
    const parts = message.content.flatMap<MessageText | MessageImage>((content) => {
      if (content.type === 'image') {
        return [{ type: 'image' as const, image: content.image }]
      }
      // The UI displays entry code, but edit context must include the full bundle.
      if (content.type === 'code' && source) {
        if (includedSource) return []
        includedSource = true
        return [{ type: 'text' as const, text: source }]
      }
      const text = fragmentCodeText(content.text)
      return text ? [{ type: 'text' as const, text }] : []
    })
    if (source && !includedSource) parts.push({ type: 'text', text: source })

    // Assistant array parts must be text | tool-call. Non-string `code`
    // (stream partials / multi-file) used to blow up streamObject's Zod check.
    if (message.role === 'assistant') {
      return {
        role: 'assistant' as const,
        content: parts
          .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
          .map((p) => p.text)
          .join('\n\n'),
      }
    }

    return {
      role: 'user' as const,
      content: parts.length > 0 ? parts : '',
    }
  })
}

/**
 * The conversation one follow-up edit is sent with: the original brief, the project exactly as it
 * is on screen now, and the request to apply.
 *
 * The chat history is shared by all three design directions and keeps every earlier answer with
 * its full source. Sending it whole made an edit start from whichever version the model picked out
 * of that history: a request made on one direction came back as a copy of another direction, and
 * Inspect edits or restored versions were silently dropped. Earlier requests need no replay — the
 * ones that belong to this project are already in its source.
 */
export function toEditMessages(messages: Message[], current: DeepPartial<FragmentSchema> | undefined): Message[] {
  const firstAnswer = messages.findIndex((message) => message.role === 'assistant')
  let request = messages.length - 1
  while (request >= 0 && messages[request].role !== 'user') request--
  if (!current || firstAnswer < 0 || request < firstAnswer) return messages
  const project: Message = {
    role: 'assistant',
    content: [
      { type: 'text', text: typeof current.commentary === 'string' ? current.commentary : '' },
      { type: 'code', text: fragmentCodeText(current.code) },
    ],
    object: current,
  }
  return [...messages.slice(0, firstAnswer), project, messages[request]]
}

export async function toMessageImage(files: File[]) {
  if (files.length === 0) {
    return []
  }

  return Promise.all(
    files.map(async (file) => {
      const base64 = Buffer.from(await file.arrayBuffer()).toString('base64')
      return `data:${file.type};base64,${base64}`
    }),
  )
}
