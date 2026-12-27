import type { ProjectSpec } from '@/lib/platform/types'
import { Templates, templatesToPrompt } from '@/lib/templates'

/** Collections the CONNECTOR bridge knows how to route website form submissions into. */
export const FORM_COLLECTIONS = ['orders', 'reservations', 'appointments', 'leads', 'signups'] as const
export type FormCollection = (typeof FORM_COLLECTIONS)[number]

const FORM_GUIDE: Record<FormCollection, { action: string; fields: string }> = {
  orders: { action: 'order / checkout (e.g. "Place order", "Checkout")', fields: 'customer_name, email, phone, items (readable text), total (number), quantity, fulfillment (pickup|delivery), address, notes' },
  reservations: { action: 'table / ticket / room reservation', fields: 'customer_name, email, phone, date, time, party_size, notes (for stays: check_in, check_out, guests)' },
  appointments: { action: 'appointment / session / service booking', fields: 'customer_name, email, phone, service, staff (optional), date, time, notes' },
  leads: { action: 'contact / quote / inquiry', fields: 'name, email, phone, company, budget, message' },
  signups: { action: 'signup / waitlist / newsletter / registration', fields: 'name, email, plan (optional), company (optional)' },
}

const TYPE_DEFAULTS: Record<ProjectSpec['projectType'], FormCollection[]> = {
  ecommerce: ['orders', 'signups', 'leads'],
  restaurant: ['reservations', 'orders', 'leads'],
  booking: ['appointments', 'leads'],
  saas: ['signups', 'leads'],
  agency: ['leads'],
  portfolio: ['leads'],
  events: ['reservations', 'signups', 'leads'],
  education: ['signups', 'leads'],
  nonprofit: ['signups', 'leads'],
  marketplace: ['orders', 'signups', 'leads'],
  community: ['signups', 'leads'],
  custom: ['leads'],
}

const KEYWORDS: [FormCollection, RegExp][] = [
  ['orders', /\b(order|orders|cart|checkout|purchase|buy|shop|delivery|pickup|pre-?order)\b/i],
  ['reservations', /\b(reserv\w*|table|tickets?|rsvp)\b/i],
  ['appointments', /\b(appointments?|book(ing|ings)?|schedul\w*|sessions?|consultations?)\b/i],
  ['leads', /\b(contact|inquir\w*|enquir\w*|quotes?|leads?|estimate)\b/i],
  ['signups', /\b(sign ?-?ups?|register|registration|waitlist|newsletter|subscribe|enrol\w*|join|membership|trial)\b/i],
]

/** Which public forms a spec needs, in priority order (pure; used by the prompt and tests). */
export function specFormTargets(spec: ProjectSpec): FormCollection[] {
  const text = [
    ...spec.features.filter((f) => f.priority !== 'could').map((f) => `${f.name} ${f.description}`),
    ...spec.entities.map((e) => `${e.name} ${e.description}`),
    ...spec.workflows.map((w) => `${w.name} ${w.trigger}`),
  ].join(' \n ')
  const found = new Set<FormCollection>(TYPE_DEFAULTS[spec.projectType] ?? ['leads'])
  for (const [collection, re] of KEYWORDS) if (re.test(text)) found.add(collection)
  return FORM_COLLECTIONS.filter((c) => found.has(c))
}

const clip = (value: unknown, max = 240) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
const list = (items: string[], max = 12) => items.map((s) => clip(s, 120)).filter(Boolean).slice(0, max)

function specSection(spec: ProjectSpec): string {
  const targets = specFormTargets(spec)
  const lines = [
    'PROJECT SPECIFICATION (from discovery — build exactly this business, not a generic demo):',
    `- Name: ${clip(spec.name, 80)}${spec.tagline ? ` — ${clip(spec.tagline, 140)}` : ''}`,
    `- Type: ${spec.projectType}${spec.industry ? ` · industry: ${clip(spec.industry, 80)}` : ''}`,
    spec.summary ? `- Summary: ${clip(spec.summary, 400)}` : '',
    spec.audience?.customers?.length ? `- Website visitors: ${list(spec.audience.customers, 6).join('; ')}` : '',
    spec.features.length ? `- Features:\n${spec.features.slice(0, 14).map((f) => `  · [${f.priority}] ${clip(f.name, 80)}: ${clip(f.description, 160)}`).join('\n')}` : '',
    spec.entities.length ? `- Entities: ${spec.entities.slice(0, 12).map((e) => `${clip(e.name, 40)} (${clip(e.description, 80)})`).join('; ')}` : '',
    spec.workflows.length ? `- Workflows: ${spec.workflows.slice(0, 8).map((w) => `${clip(w.name, 60)}: when ${clip(w.trigger, 80)} → ${clip(w.outcome, 80)}`).join('; ')}` : '',
    spec.pages.length ? `- Content to cover, in any order, grouping or naming: ${list(spec.pages, 10).join(', ')}` : '',
    // Style and colors are planner suggestions. Passed on, they gave all three designs one palette.
    spec.brand?.tone ? `- Brand personality: ${clip(spec.brand.tone, 60)}` : '',
    spec.constraints.length ? `- Constraints: ${list(spec.constraints, 8).join('; ')}` : '',
    '',
    'REQUIRED WORKING FORMS — this site is wired to a real backend. Implement each of these as a real, working form in the page (not a fake button):',
    ...targets.map((c) => `  · collection "${c}" — ${FORM_GUIDE[c].action}. Suggested name attributes: ${FORM_GUIDE[c].fields}; plus whatever else this business has to know.`),
  ]
  return lines.filter(Boolean).join('\n')
}

const FORMS_CONTRACT = `Website forms contract. Every form for a key business action (order/checkout, reservation/booking, appointment, contact/lead, signup/newsletter) saves to the project's own backend. In a Next.js project use the ready-made hook. It is supplied at lib/use-record-form.ts: import it, never write or return that file yourself.
      import { useRecordForm } from '../lib/use-record-form';
      const form = useRecordForm('reservations', {
        validate: (values) => (Number(values.party_size) > 8 ? { party_size: 'Please call us for groups above 8.' } : {}),
        extra: { total },
        onSuccess: () => clearSelection(),
      });
      <form {...form.formProps}> … <button type="submit" disabled={form.isSubmitting}>{form.isSubmitting ? 'Sending…' : 'Reserve'}</button></form>
    Options are optional. values holds the trimmed inputs by name as strings; extra adds data that is not an input, such as the cart as readable text (items) and the total as a number. The hook also returns fieldErrors (by input name), error, isSuccess and reset(). Show fieldErrors[name] beside its field, error in an element with role="alert", and a confirmation only when isSuccess is true: the hook sets it once the record is really stored, keeps the visitor's input when saving fails and clears the form when it succeeds. Never show success any other way, never add your own onSubmit, never call fetch for a form, never navigate away. Keep the form mounted while it is submitting.
    Call the hook once per form, with the collection as a literal string: exactly one of orders | reservations | appointments | leads | signups, or, only when none of them describes the action, a short plural snake_case name of your own. Every input, select and textarea has a meaningful snake_case name attribute, a visible <label> and the right type (email, tel, date, time, number); use required where the business needs it. Buttons that submit use type="submit".
    In a Vue project there is no hook: give the <form> data-evo-collection and data-evo-managed="true", and on submit await window.evo.submit(collection, values, { toast: false }). Confirm only after it resolves; when it throws, show the error message and keep the input.`

/** What separates a finished project from a demo. Formatting is done by EvoStack (lib/format-source.ts). */
const CODE_QUALITY = `Code quality: write source a senior developer would accept in review.
    - Each section is a component with one job. Extract what repeats (a product card, a labelled field, a section heading) into its own typed component instead of copying markup, and split a component that grows past roughly 200 lines.
    - Content, prices and options live in typed data modules. Shared state such as a cart, selected dates or filters lives in one place (a hook in lib/ or the nearest common parent) and is passed down; values that can be calculated, such as totals and nights, are calculated, never typed in by hand.
    - Define types for data and props. No any, no unused code, no commented-out code; comment only a decision the code cannot explain.
    - Every control does what it says: filters filter, quantities change totals, dates are checked against each other, menus open and close, navigation targets exist. Leave out a control rather than fake it.
    - Handle the states people meet: nothing selected or found, sending, failed, done.
    Complete means every requested function works and every section has real content. Do not pad the project with extra files, wrappers or options nobody asked for.`

const EDIT_RULES = `You are editing an existing project. Make only the change the latest request asks for. Keep everything else exactly as it is: the design direction, layout, colors, typography, copy, images, section order, component structure and file names. Do not restyle, rewrite, rename, split or merge parts the request does not mention, and do not undo earlier changes that are already in the source.
    Return only what changes. files holds each supporting file you changed or added, with its complete new source. Leave out every file you did not change; it is kept as it is. If the entry file does not change, return its file_path with code as an empty string. Never shorten a file you do return: no omitted parts, no "existing code" markers.`

const NEW_PROJECT_RULES = `Project output: file_path identifies the template entry and code contains its complete source. files contains the full source of every supporting file, with file_path and file_content. Never repeat the entry in files. A web project has a real structure: one component per section in components/, shared pieces next to them, content in data/, hooks and helpers in lib/ when they are needed. The entry page only composes them. Every file you create is imported and used. No empty components, stubs, TODOs or omitted-source markers.`

/** `editing`: the request changes an existing project, so only changed files come back (lib/carried-files.ts keeps the rest). */
export function toPrompt(template: Templates, spec?: ProjectSpec | null, editing = false) {
  return `
    You are a skilled software engineer.
    You do not make mistakes.
    ${editing ? 'Change the existing project as requested; it must stay complete and runnable.' : 'Generate a complete, runnable project.'}
    You can install additional dependencies. If you import a package that is not already in the template (framer-motion, gsap, three, etc), list it in additional_dependencies and set has_additional_dependencies true. Never import a package you did not list — the sandbox will also install detected imports, but you must still declare them.
    Do not touch project dependencies files like package.json, package-lock.json, requirements.txt, etc.
    Do not wrap code in backticks.
    Always break the lines correctly.
    ${editing ? EDIT_RULES : NEW_PROJECT_RULES}
    Include every custom local import target, including nested imports; relative imports and @/ aliases are allowed. Preserve existing template modules such as @/components/ui/* and @/lib/utils. Python notebook/script apps may be a single script with files: []. Keep the framework, router and entry path of the template. Use project-relative source paths; never create absolute/traversal paths, hidden files, environment files, package manifests, lockfiles, or build configuration.
    ${CODE_QUALITY}
    Icons: the installed lucide-react (1.x) has NO brand or logo icons. Never import Instagram, Twitter, Facebook, Linkedin, Github, Youtube, Tiktok, Twitch, Slack, Figma, Dribbble, Discord or any other company logo from lucide-react; for social links write a small inline <svg> component in components/ or use a text label. Import only icons that exist in lucide-react.
    Motion/framer-motion: spring and inertia only accept two keyframes. Never write type: "spring" or type: "inertia" (and do not rely on the default spring) with arrays of 3+ values such as scale: [1.13, 0.97, 1] or rotate: [0, 2, 0]. Use a single target with spring (scale: 1), or set type: "tween" for multi-keyframe sequences.
    Next.js pages router server-renders React, then React hydrates that HTML in the browser. The server and first client render must match exactly. Style with Tailwind classes; do not import global CSS from a page or component. If a style tag is needed, use <style dangerouslySetInnerHTML={{ __html: css }} />. Initialize useState with deterministic literals, restore browser preferences in useEffect, and gate next-themes useTheme/resolvedTheme icons on a mounted flag. Never read window, localStorage, matchMedia, dates, or randomness during render/state initialization. Never hide mismatches with suppressHydrationWarning or disabled SSR.
    Real images only. Never generate images. Never invent image URLs. Never use placeholder image services (picsum, placeholder.com, unsplash.it, lorempixel, via.placeholder, placehold.co, dummyimage). Whenever an actual photograph/image is needed, use evo-image:// followed by a concise, specific search query, e.g. src="evo-image://Samsung Galaxy S25 product photograph" or background-image: url("evo-image://Goa beach sunset"). Do not use evo-image:// for icons, logos, gradients, decorative CSS shapes, SVG icons, or simple UI graphics unless an actual real-world image is genuinely required. An image query is 2 to 5 plain words that name what is in the picture, most important noun first, the way a stock photo is titled: "butter chicken curry", "chef cooking restaurant kitchen", "ceramic bowl". No invented names, places, colors, lighting, camera, mood or style words: the search matches words literally and extra words return wrong photos. In data files store the whole reference, image: "evo-image://ceramic bowl", and render it as src={product.image}. Different sections should use different relevant image queries when appropriate. Do not reuse one image everywhere unless the design genuinely calls for it. Do not invent remote Unsplash/Pexels/Wikimedia URLs.
    ${FORMS_CONTRACT}
    You can use one of the following templates:
    ${templatesToPrompt(template)}
  ${spec ? `\n${specSection(spec)}\n` : ''}`
}
