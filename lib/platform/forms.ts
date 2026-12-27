/**
 * Keeps a project's database in step with the forms its website really has.
 *
 * The website is generated first and the blueprint second, by different models. When the two
 * disagreed (a form posting to a collection that did not exist, or a required column the form never
 * asks for) every submission was refused. Everything here is deterministic: no model is involved.
 *
 * - extractFormHints       reads the generated source: which collections it submits to, with which fields
 * - alignBlueprintToForms  adds what is missing. Additive only, so it is also safe on a live project.
 */
import { isFormHelper } from '../form-helper'
import { collectionModule, iconFor, sortModules } from './presets'
import { toIdent, type Blueprint, type Collection, type Field, type FieldType } from './types'

type SourceFile = { file_path: string; file_content: string }
type InputKind = 'textarea' | 'select' | 'checkbox' | string

export type FormHints = {
  /** collection → every field name its forms use */
  forms: Record<string, string[]>
  /** collection → field names per form; null when a form's fields could not be read from the source */
  variants: Record<string, (string[] | null)[]>
  /** collection → field name → HTML control */
  controls: Record<string, Record<string, InputKind>>
  /** every input name in the project */
  names: string[]
}

const NON_FORM_NAMES = /^(viewport|description|keywords|author|robots|generator|theme-color|application-name|format-detection|referrer|color-scheme|og:|twitter:|apple-|msapplication|csrf|_)/
const NAME_ATTR = /\b(?:name|data-evo-field)\s*=\s*\{?\s*["'`]([a-z][A-Za-z0-9_\-[\]]{0,40})["'`]/g
const HOOK_CALL = /(?:const|let)\s+(\{[^}]*\}|\w+)\s*=\s*useRecordForm\s*\(\s*["'`]([^"'`]{1,60})["'`]/g
const isWord = (name: string) => !NON_FORM_NAMES.test(name)

function namesIn(scope: string, controls: Record<string, InputKind>): string[] {
  const names = new Set<string>()
  for (const match of scope.matchAll(NAME_ATTR)) {
    const name = match[1]
    if (!isWord(name)) continue
    names.add(name)
    const start = scope.lastIndexOf('<', match.index)
    const end = scope.indexOf('<', match.index)
    const tag = scope.slice(Math.max(0, start), end > 0 ? end : match.index + 300)
    const element = /^<\s*(textarea|select)\b/i.exec(tag)?.[1].toLowerCase()
    const type = element ?? /\btype\s*=\s*\{?\s*["'`](\w[\w-]*)["'`]/.exec(tag)?.[1]
    if (type) controls[name] = type
  }
  return [...names]
}

/**
 * Splits the bracket that opens at `open` into its top-level, comma-separated parts. Strings, template
 * literals and nested brackets are skipped: `${qty} × ${name} (${price} each)` is one part.
 */
function partsOf(src: string, open: number): { parts: string[]; end: number } {
  const parts: string[] = []
  const stack: string[] = []
  let start = open + 1
  for (let i = open; i < src.length; i++) {
    const ch = src[i]
    const quote = stack.at(-1)
    if (quote === '"' || quote === "'" || quote === '`') {
      if (ch === '\\') i++
      else if (ch === quote) stack.pop()
      else if (quote === '`' && ch === '$' && src[i + 1] === '{') { stack.push('{'); i++ }
    } else if (ch === '"' || ch === "'" || ch === '`') stack.push(ch)
    else if (ch === '(' || ch === '[' || ch === '{') stack.push(ch)
    else if (ch === ')' || ch === ']' || ch === '}') {
      stack.pop()
      if (!stack.length) return { parts: [...parts, src.slice(start, i)], end: i }
    } else if (ch === ',' && stack.length === 1) {
      parts.push(src.slice(start, i))
      start = i + 1
    }
  }
  return { parts: [], end: src.length }
}

/** `extra: { items, total: cartTotal }`, inline, returned by a function, or kept in a variable → items, total */
function extraKeys(src: string, callStart: number): string[] {
  const paren = src.indexOf('(', callStart)
  const call = src.slice(paren, partsOf(src, paren).end)
  let text = call
  let found = /\bextra\s*:\s*(?:\([^)]*\)\s*=>\s*)?\(?\s*\{/.exec(call)
  const variable = found ? null : /\bextra\s*:\s*([A-Za-z_]\w*)/.exec(call)?.[1] ?? (/[{,]\s*extra\s*[,}]/.test(call) ? 'extra' : null)
  if (variable) {
    text = src
    found = new RegExp(`\\b(?:const|let)\\s+${variable}\\b[^=]*=\\s*\\{`).exec(src)
  }
  if (!found) return []
  return partsOf(text, found.index + found[0].length - 1).parts
    .map((part) => /^\s*["']?([a-z][A-Za-z0-9_]*)["']?\s*(?::|$)/.exec(part)?.[1] ?? '')
    .filter(Boolean)
}

/** Reads `useRecordForm('…')`, `data-evo-collection="…"` and `collection="…"` props from generated source. */
export function extractFormHints(files: SourceFile[] = []): FormHints {
  const forms: Record<string, Set<string>> = {}
  const variants: FormHints['variants'] = {}
  const controls: FormHints['controls'] = {}
  const all = new Set<string>()

  const record = (rawKey: string, names: string[], readable: boolean, found: Record<string, InputKind>) => {
    const key = toIdent(rawKey, '')
    if (!key) return
    const set = (forms[key] ??= new Set())
    for (const name of names) set.add(name)
    ;(variants[key] ??= []).push(readable && names.length ? names : null)
    controls[key] = { ...found, ...controls[key] }
  }

  const sources = files.filter((file) => !isFormHelper(String(file?.file_path ?? ''))).slice(0, 80).map((file) => String(file?.file_content ?? '').slice(0, 250_000)).filter(Boolean)
  // A shared form component takes its collection as a prop; the fields are then listed as data.
  const sharedForm = sources.some((src) => /useRecordForm\s*\(\s*[A-Za-z_]/.test(src) || /data-evo-collection\s*=\s*\{\s*[A-Za-z_]/.test(src))

  for (const src of sources) {
    for (const name of namesIn(src, {})) all.add(name)
    const listed = [...src.matchAll(/\bname\s*:\s*["'`]([a-z][a-z0-9_]{0,40})["'`]/g)].map((m) => m[1]).filter(isWord)

    const scopeOf = (from: number) => {
      const end = src.slice(from).search(/<\/form>/i)
      return end > 0 ? src.slice(from, from + end) : src.slice(from, from + 8000)
    }
    const read = (key: string, scope: string, extra: string[] = []) => {
      const found: Record<string, InputKind> = {}
      // Inputs drawn from a list: name={field.name} or <Field {...field} />
      const dynamic = /\bname\s*=\s*\{\s*[A-Za-z_]/.test(scope) || /<[A-Z]\w*\b[^<]*\{\s*\.\.\.\s*[A-Za-z_]\w*\s*\}/.test(scope)
      const names = [...namesIn(scope, found), ...extra, ...(dynamic ? listed : [])]
      record(key, [...new Set(names)], !dynamic, found)
    }

    for (const call of src.matchAll(HOOK_CALL)) {
      const binding = call[1].startsWith('{') ? /\bformProps\s*:\s*(\w+)/.exec(call[1])?.[1] ?? 'formProps' : `${call[1]}.formProps`
      // One file may hold several forms with the same variable name: take the next one after this call.
      const start = src.indexOf('useRecordForm', call.index)
      const spread = src.indexOf(`{...${binding}}`, start)
      read(call[2], spread >= 0 ? scopeOf(spread) : src, extraKeys(src, start))
    }
    for (const match of src.matchAll(/data-evo-collection\s*=\s*\{?\s*["'`]([^"'`]{1,60})["'`]/g)) read(match[1], scopeOf(match.index ?? 0))
    if (sharedForm) {
      for (const match of src.matchAll(/(?<!data-evo-)\bcollection\s*[=:]\s*\{?\s*["'`]([a-z][a-z0-9_]{1,39})["'`]/g)) record(match[1], listed, false, {})
    }
  }

  return {
    forms: Object.fromEntries(Object.entries(forms).map(([key, set]) => [key, [...set].slice(0, 30)])),
    variants,
    controls,
    names: [...all].slice(0, 80),
  }
}

// ───────────────────────── matching ─────────────────────────
/** What each standard form key may be called in a business's own vocabulary, best match first. */
const FORM_MATCH: Record<string, RegExp[]> = {
  orders: [/^orders?$/, /order|purchase|sale/],
  reservations: [/reserv/, /booking|stay|rental_request/],
  appointments: [/appoint/, /booking|session|viewing|visit|consult|class/],
  leads: [/^(leads?|inquir|enquir)/, /lead|inquir|enquir|contact|message/, /quote|request/],
  signups: [/sign_?up|waitlist|newsletter|subscriber/, /registration|member|trial/],
}
const SYNONYMS = [
  ['name', 'full_name', 'customer_name', 'guest_name', 'contact_name', 'client_name', 'your_name', 'tenant_name', 'applicant_name'],
  ['email', 'customer_email', 'email_address', 'guest_email', 'contact_email', 'work_email'],
  ['phone', 'customer_phone', 'phone_number', 'tel', 'mobile', 'telephone', 'contact_number'],
  ['party_size', 'guests', 'guest_count', 'people', 'number_of_guests', 'covers'],
  ['message', 'notes', 'comments', 'special_requests', 'details', 'note', 'comment', 'requests'],
  ['quantity', 'qty'],
  ['total', 'amount', 'order_total', 'grand_total'],
  ['company', 'business', 'organisation', 'organization', 'company_name', 'business_name'],
  ['address', 'shipping_address', 'delivery_address', 'street_address'],
]
const singular = (key: string) => key.replace(/ies$/, 'y').replace(/s$/, '')
const sameMeaning = (a: string, b: string) => a === b || SYNONYMS.some((group) => group.includes(a) && group.includes(b))

function findTarget(formKey: string, collections: Collection[]): Collection | undefined {
  const exact = collections.find((c) => c.key === formKey) ?? collections.find((c) => singular(c.key) === singular(formKey))
  if (exact) return exact
  for (const pattern of FORM_MATCH[formKey] ?? []) {
    const hits = collections.filter((c) => pattern.test(c.key))
    if (hits.length) return hits.find((c) => c.publicCreate) ?? hits[0]
  }
  return undefined
}

/** True when the collection already has somewhere to keep what this form field sends. */
function covers(c: Collection, name: string, formNames: string[]): boolean {
  if (c.fields.some((f) => sameMeaning(f.key, name))) return true
  // The bridge joins "date" + "time" into one date-time, and first + last name into one name.
  if (/^(date|time)$|_(date|time)$/.test(name)) {
    const single = formNames.filter((n) => /^date$|_date$/.test(n)).length <= 1
    if (single && c.fields.some((f) => f.type === 'datetime')) return true
  }
  return /^(first|last)_name$/.test(name) && c.fields.some((f) => sameMeaning(f.key, 'name'))
}

// ───────────────────────── building fields and collections ─────────────────────────
const humanize = (key: string) => key.replace(/_/g, ' ').trim().replace(/^\w/, (c) => c.toUpperCase())

function inferType(key: string, control: InputKind | undefined): FieldType {
  if (control === 'email' || /(^|_)email($|_)/.test(key)) return 'email'
  if (control === 'tel' || /(^|_)(phone|tel|telephone|mobile|whatsapp)($|_)/.test(key)) return 'phone'
  if (control === 'textarea' || /(^|_)(message|notes?|comments?|details|requests|items|address|description)($|_)/.test(key)) return 'longtext'
  if (control === 'date' || /(^|_)(date|check_?in|check_?out|move_in|arrival|departure)$/.test(key)) return 'date'
  if (control === 'datetime-local') return 'datetime'
  if (control === 'checkbox') return 'boolean'
  // A <select> may offer "1–2 guests" or "Under $500": only free number inputs are stored as numbers.
  if (control === 'select') return 'text'
  if (/(^|_)(total|amount|price|subtotal|deposit)$/.test(key)) return 'money'
  if (control === 'number' || /(^|_)(quantity|qty|guests|party_size|nights|adults|children|count)$/.test(key)) return 'number'
  return 'text'
}

function formField(name: string, control: InputKind | undefined, showInTable: boolean): Field | null {
  const key = toIdent(name, '')
  if (!key || /^(id|created_at|updated_at|status|rowid)$/.test(key)) return null
  return { key, label: humanize(key), type: inferType(key, control), required: false, options: [], relation: null, showInTable, publicWritable: true }
}

const STATUS_OPTIONS: Record<string, string[]> = {
  orders: ['pending', 'confirmed', 'completed', 'cancelled'],
  reservations: ['requested', 'confirmed', 'completed', 'cancelled', 'no_show'],
  appointments: ['requested', 'confirmed', 'completed', 'cancelled', 'no_show'],
  leads: ['new', 'contacted', 'qualified', 'closed'],
  signups: ['new', 'contacted', 'active'],
}
const DEFAULT_FIELDS: Record<string, string[]> = {
  orders: ['customer_name', 'email', 'phone', 'items', 'total', 'address', 'notes'],
  reservations: ['customer_name', 'email', 'phone', 'date', 'time', 'party_size', 'notes'],
  appointments: ['customer_name', 'email', 'phone', 'service', 'date', 'time', 'notes'],
  leads: ['name', 'email', 'phone', 'message'],
  signups: ['name', 'email'],
}

function buildCollection(formKey: string, names: string[], controls: Record<string, InputKind>): Collection {
  const source = names.length ? names : DEFAULT_FIELDS[formKey] ?? DEFAULT_FIELDS.leads
  const fields: Field[] = []
  for (const name of source) {
    const field = formField(name, controls[name], fields.length < 5)
    if (field && !fields.some((f) => f.key === field.key)) fields.push(field)
  }
  if (!fields.length) fields.push(formField('name', undefined, true)!)
  const status: Field = {
    key: 'status', label: 'Status', type: 'enum', required: false, options: STATUS_OPTIONS[formKey] ?? ['new', 'in_progress', 'done', 'archived'],
    relation: null, showInTable: true, publicWritable: false,
  }
  const label = humanize(formKey)
  const title = fields.find((f) => sameMeaning(f.key, 'name')) ?? fields.find((f) => f.type === 'email') ?? fields.find((f) => f.type === 'text') ?? fields[0]
  return {
    key: formKey, label, singular: humanize(singular(formKey)), icon: iconFor(formKey), description: 'Submitted from the website',
    titleField: title.key, statusField: 'status', dateField: fields.find((f) => f.type === 'date' || f.type === 'datetime')?.key ?? null,
    publicCreate: true, publicRead: false, fields: [...fields, status],
  }
}

/** Answers that match no column are appended to a free-text field, so nothing a visitor typed is lost. */
function withNotesField(c: Collection): Collection {
  if (c.fields.some((f) => f.publicWritable && f.type === 'longtext')) return c
  const key = ['notes', 'message', 'website_details'].find((k) => !c.fields.some((f) => f.key === k))
  if (!key) return c
  return { ...c, fields: [...c.fields, { key, label: humanize(key), type: 'longtext', required: false, options: [], relation: null, showInTable: false, publicWritable: true }] }
}

/**
 * Makes sure every form on the website has a collection that accepts it. Never removes or renames a
 * collection or field, so records already stored stay valid.
 */
export function alignBlueprintToForms(blueprint: Blueprint, hints: FormHints): { blueprint: Blueprint; added: string[] } {
  let collections = blueprint.collections
  let modules = blueprint.modules
  const aliases: Record<string, string> = { ...blueprint.formAliases }
  const added: string[] = []

  for (const [formKey, names] of Object.entries(hints.forms)) {
    const controls = hints.controls[formKey] ?? {}
    const known = aliases[formKey] ? collections.find((c) => c.key === aliases[formKey]) : undefined
    const target = known ?? findTarget(formKey, collections)
    if (!target) {
      const created = withNotesField(buildCollection(formKey, names, controls))
      collections = [...collections, created]
      modules = sortModules([...modules, collectionModule(created)])
      added.push(created.label)
      continue
    }
    if (target.key !== formKey) aliases[formKey] = target.key

    const fields = target.fields.map((field) => {
      const sent = names.some((name) => sameMeaning(toIdent(name, ''), field.key))
      const always = (hints.variants[formKey] ?? []).every((form) => form?.some((name) => sameMeaning(toIdent(name, ''), field.key)))
      return {
        ...field,
        publicWritable: field.publicWritable || (sent && field.key !== target.statusField),
        // A column can only be required when every form that writes here asks for it. A choice the
        // website words differently is kept as a note, so it must not block the submission either.
        required: field.required && always && field.type !== 'enum' && field.type !== 'relation',
      }
    })
    for (const name of names) {
      const field = formField(name, controls[name], false)
      if (!field || fields.some((f) => f.key === field.key) || covers(target, field.key, names)) continue
      fields.push(field)
      added.push(`${target.label}: ${field.label}`)
    }
    const next = withNotesField({ ...target, publicCreate: true, fields })
    collections = collections.map((c) => (c.key === target.key ? next : c))
  }

  return {
    blueprint: { ...blueprint, collections, modules, ...(Object.keys(aliases).length ? { formAliases: aliases } : {}) },
    added,
  }
}
