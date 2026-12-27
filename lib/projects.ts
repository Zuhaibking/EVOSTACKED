import { Message } from './messages'
import { FragmentSchema, fragmentCodeText, sameFragmentSource } from './schema'
import { VariantId, Verdict } from './tournament'
import { Candidate } from './tournament-client'
import { ExecutionResult } from './types'
import { DeepPartial } from 'ai'
import { readProjects, writeProjects } from './project-db'
import type { ProjectSpec } from './platform/types'

/** Where projects lived before lib/project-db.ts. Read once to import them, and never changed or deleted. */
export const PROJECTS_KEY = 'evostack.projects.v1'
const LEGACY_RUN_KEY = 'evostack:run:v1'
const SAVE_DEBOUNCE_MS = 280
const PROJECT_ID = /^[A-Za-z0-9_-]{1,128}$/

/** Reuse the project identity for its saved-workspace URL. */
export function projectPath(id: string): string {
  if (!PROJECT_ID.test(id)) throw new Error('Invalid project ID')
  return `/app/${encodeURIComponent(id)}`
}

export function projectIdFromPath(pathname: string): string | null {
  const match = /^\/app\/([^/]+)\/?$/.exec(pathname)
  if (!match) return null
  try {
    const id = decodeURIComponent(match[1])
    return PROJECT_ID.test(id) ? id : null
  } catch {
    return null
  }
}

/** Backend provisioned for this project (isolated DB + API + Control Center). */
export type ProjectPlatform = {
  provisioned: boolean
  provisionedAt: string | null
  appName?: string
}

export type ProjectWorkspace = {
  messages: Message[]
  /** Structured discovery output; null when discovery was skipped or never ran. */
  spec: ProjectSpec | null
  /** Generation-ready brief derived from the spec (sent to the tournament + provisioner). */
  brief: string | null
  platform: ProjectPlatform | null
  fragment?: DeepPartial<FragmentSchema>
  result?: ExecutionResult
  selectedCandidate?: VariantId
  hasTournament: boolean
  currentTab: 'code' | 'fragment'
  chatInput: string
  tournament: {
    runID?: string
    candidates?: Record<VariantId, Candidate>
    verdict?: Verdict
    phase: 'idle' | 'generating' | 'judging' | 'done'
  }
}

export type ProjectVersion = {
  id: string
  createdAt: number
  label: string
  fragment?: DeepPartial<FragmentSchema>
  result?: ExecutionResult
}

export type ProjectRecord = {
  id: string
  name: string
  purpose: string
  createdAt: number
  updatedAt: number
  versions: ProjectVersion[]
} & ProjectWorkspace

export type ProjectStore = {
  version: 1
  activeId: string
  projects: Record<string, ProjectRecord>
}

/** Recheck saved sandboxes while keeping the workspace source authoritative. */
export function prepareProjectForOpen(project: ProjectRecord): ProjectRecord {
  const savedCandidates = project.tournament.candidates
  if (!savedCandidates) return project
  const source = fragmentCodeText(project.fragment?.code)
  const selectedCandidate = project.selectedCandidate ?? (
    source.trim() ? Object.values(savedCandidates).find((candidate) => sameFragmentSource(candidate.fragment, project.fragment))?.id : undefined
  )
  const candidates = Object.fromEntries(Object.entries(savedCandidates).map(([id, candidate]) => {
    let next = id === selectedCandidate && project.fragment
      ? { ...candidate, fragment: project.fragment, result: project.result ?? candidate.result }
      : candidate
    if (next.result || next.sandboxStatus === 'starting' || next.sandboxOffline) {
      next = { ...next, sandboxStatus: undefined, sandboxError: undefined, sandboxOffline: undefined }
    }
    return [id, next]
  })) as Record<VariantId, Candidate>
  return { ...project, selectedCandidate, tournament: { ...project.tournament, candidates } }
}

/**
 * True when a saved run has designs whose finished source never reached this browser (it closed first, or
 * the save was refused). The server still has them, so they are fetched again instead of shown as failed.
 */
export function needsRunRestore(project: ProjectRecord): boolean {
  const { runID, candidates } = project.tournament
  return Boolean(project.hasTournament && runID && candidates &&
    Object.values(candidates).some((c) => c.status !== 'done' && c.error !== 'canceled'))
}

export function blankWorkspace(): ProjectWorkspace {
  return {
    messages: [],
    spec: null,
    brief: null,
    platform: null,
    fragment: undefined,
    result: undefined,
    selectedCandidate: undefined,
    hasTournament: false,
    currentTab: 'code',
    chatInput: '',
    tournament: { phase: 'idle' },
  }
}

export function deriveProjectMeta(messages: Message[]): {
  name: string
  purpose: string
} {
  const text = messages
    .find((m) => m.role === 'user')
    ?.content.find((c) => c.type === 'text')?.text
    ?.trim()
  if (!text) return { name: 'Untitled', purpose: '' }
  return { name: text.slice(0, 48), purpose: text.slice(0, 160) }
}

function newId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

export function createProject(
  workspace: ProjectWorkspace = blankWorkspace(),
): ProjectRecord {
  const t = Date.now()
  const meta = deriveProjectMeta(workspace.messages)
  return {
    id: newId(),
    name: meta.name,
    versions: [],
    purpose: meta.purpose,
    createdAt: t,
    updatedAt: t,
    ...workspace,
  }
}

function emptyStore(): ProjectStore {
  const project = createProject()
  return { version: 1, activeId: project.id, projects: { [project.id]: project } }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** Lenient on purpose: a spec from an older discovery build must not drop the project. */
function sanitizeSpec(raw: unknown): ProjectSpec | null {
  if (!isRecord(raw) || typeof raw.name !== 'string' || typeof raw.projectType !== 'string') return null
  return raw as unknown as ProjectSpec
}

function sanitizePlatform(raw: unknown): ProjectPlatform | null {
  if (!isRecord(raw)) return null
  return {
    provisioned: raw.provisioned === true,
    provisionedAt: typeof raw.provisionedAt === 'string' ? raw.provisionedAt : null,
    ...(typeof raw.appName === 'string' && raw.appName ? { appName: raw.appName.slice(0, 120) } : {}),
  }
}

function sanitizeProject(raw: unknown): ProjectRecord | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id) return null
  const ws = blankWorkspace()
  const messages = Array.isArray(raw.messages) ? (raw.messages as Message[]) : []
  const meta = deriveProjectMeta(messages)
  const tab = raw.currentTab === 'fragment' ? 'fragment' : 'code'
  const phase =
    raw.tournament && isRecord(raw.tournament) && typeof raw.tournament.phase === 'string'
      ? (raw.tournament.phase as ProjectWorkspace['tournament']['phase'])
      : 'idle'
  return {
    id: raw.id,
    name: typeof raw.name === 'string' && raw.name ? raw.name : meta.name,
    purpose: typeof raw.purpose === 'string' ? raw.purpose : meta.purpose,
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
    messages,
    spec: sanitizeSpec(raw.spec),
    brief: typeof raw.brief === 'string' && raw.brief.trim() ? raw.brief.slice(0, 20_000) : null,
    platform: sanitizePlatform(raw.platform),
    fragment: (raw.fragment as ProjectRecord['fragment']) ?? ws.fragment,
    result: (raw.result as ProjectRecord['result']) ?? ws.result,
    selectedCandidate: raw.selectedCandidate as VariantId | undefined,
    hasTournament: Boolean(raw.hasTournament),
    currentTab: tab,
    chatInput: typeof raw.chatInput === 'string' ? raw.chatInput : '',
    tournament:
      raw.tournament && isRecord(raw.tournament)
        ? {
            candidates: raw.tournament.candidates as ProjectWorkspace['tournament']['candidates'],
            verdict: raw.tournament.verdict as Verdict | undefined,
            runID: typeof raw.tournament.runID === 'string' && PROJECT_ID.test(raw.tournament.runID) ? raw.tournament.runID : undefined,
            phase,
          }
        : ws.tournament,
    versions: sanitizeVersions(raw.versions),
  }
}

function sanitizeVersions(raw: unknown): ProjectVersion[] {
  if (!Array.isArray(raw)) return []
  const out: ProjectVersion[] = []
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id) continue
    out.push({
      id: item.id,
      createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
      label: typeof item.label === 'string' ? item.label : 'Version',
      fragment: item.fragment as ProjectVersion['fragment'],
      result: item.result as ProjectVersion['result'],
    })
  }
  return out.slice(0, 40)
}

function sanitizeStore(raw: unknown): ProjectStore | null {
  if (!isRecord(raw) || !isRecord(raw.projects)) return null
  const projects: Record<string, ProjectRecord> = {}
  for (const [id, value] of Object.entries(raw.projects)) {
    const p = sanitizeProject(value)
    if (p) projects[p.id] = p
    else if (id) console.warn('[projects] skipped corrupt project', id)
  }
  if (Object.keys(projects).length === 0) return null
  const activeId =
    typeof raw.activeId === 'string' && projects[raw.activeId]
      ? raw.activeId
      : mostRecentId(projects)
  return { version: 1, activeId, projects }
}

function mostRecentId(projects: Record<string, ProjectRecord>) {
  return Object.values(projects).sort((a, b) => b.updatedAt - a.updatedAt)[0].id
}

function readRaw(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch (e) {
    console.warn('[projects] localStorage.getItem failed', e)
    return null
  }
}

function migrateLegacy(): ProjectStore | null {
  const raw = readRaw(LEGACY_RUN_KEY)
  if (!raw) return null
  try {
    const snap = JSON.parse(raw)
    if (!isRecord(snap)) return null
    const project = createProject({
      ...blankWorkspace(),
      messages: Array.isArray(snap.messages) ? snap.messages : [],
      fragment: snap.fragment as ProjectRecord['fragment'],
      result: snap.result as ProjectRecord['result'],
      selectedCandidate: snap.selectedCandidate as VariantId | undefined,
      hasTournament: Boolean(snap.hasTournament),
      tournament: isRecord(snap.tournament)
        ? {
            candidates: snap.tournament.candidates as ProjectWorkspace['tournament']['candidates'],
            verdict: snap.tournament.verdict as Verdict | undefined,
            runID: typeof snap.tournament.runID === 'string' && PROJECT_ID.test(snap.tournament.runID) ? snap.tournament.runID : undefined,
            phase:
              snap.tournament.phase === 'idle' ||
              snap.tournament.phase === 'generating' ||
              snap.tournament.phase === 'judging' ||
              snap.tournament.phase === 'done'
                ? snap.tournament.phase
                : 'done',
          }
        : { phase: 'idle' },
    })
    return { version: 1, activeId: project.id, projects: { [project.id]: project } }
  } catch (e) {
    console.warn('[projects] legacy migrate failed', e)
    return null
  }
}

function readLocalStorage(): ProjectStore | null {
  const raw = readRaw(PROJECTS_KEY)
  if (raw) {
    try {
      const parsed = sanitizeStore(JSON.parse(raw))
      if (parsed) return parsed
      console.warn('[projects] store failed validation')
    } catch (e) {
      console.warn('[projects] store JSON parse failed', e)
    }
  }
  return migrateLegacy()
}

/** The records already in browser storage, by reference, so a save writes only the projects that changed. */
let stored = new Map<string, ProjectRecord>()
let storedActiveId = ''
let loading: Promise<ProjectStore> | null = null
let onSave: ((error: unknown | null) => void) | undefined

/** Called after every save: null when it was stored, the reason when it was not. */
export function watchSaves(listener: typeof onSave) {
  onSave = listener
  return () => { if (onSave === listener) onSave = undefined }
}

export function loadStore(): Promise<ProjectStore> {
  if (typeof window === 'undefined') return Promise.resolve(emptyStore())
  loading ??= readStore().finally(() => { loading = null })
  return loading
}

async function readStore(): Promise<ProjectStore> {
  let saved
  try {
    saved = await readProjects()
  } catch (e) {
    console.warn('[projects] browser storage could not be read', e)
    onSave?.(e)
    return readLocalStorage() ?? emptyStore()
  }
  const projects: Record<string, ProjectRecord> = {}
  for (const json of saved.records) {
    try {
      const project = sanitizeProject(JSON.parse(json))
      if (project) projects[project.id] = project
    } catch (e) {
      console.warn('[projects] skipped an unreadable project', e)
    }
  }
  stored = new Map(Object.entries(projects))
  storedActiveId = saved.activeId ?? ''
  let activeId = saved.activeId
  if (!saved.migrated) {
    const old = readLocalStorage()
    const imported = Object.values(old?.projects ?? {}).filter((project) => !projects[project.id])
    for (const project of imported) projects[project.id] = project
    activeId ??= old?.activeId ?? null
    try {
      await writeProjects({ put: imported.map((project) => [project.id, JSON.stringify(project)]), migrated: true })
      for (const project of imported) stored.set(project.id, project)
      if (imported.length) console.info(`[projects] moved ${imported.length} saved projects to larger browser storage`)
    } catch (e) {
      console.warn('[projects] saved projects could not be moved', e) // tried again next time
      onSave?.(e)
    }
  }
  if (!Object.keys(projects).length) {
    const store = emptyStore()
    persistStore(store)
    return store
  }
  return { version: 1, activeId: activeId && projects[activeId] ? activeId : mostRecentId(projects), projects }
}

/** Saves the projects that changed since the last save. The outcome goes to watchSaves(). */
export function persistStore(store: ProjectStore) {
  if (typeof window === 'undefined') return
  const changed = Object.values(store.projects).filter((project) => stored.get(project.id) !== project)
  const removed = [...stored.keys()].filter((id) => !store.projects[id])
  if (!changed.length && !removed.length && storedActiveId === store.activeId) return
  for (const project of changed) stored.set(project.id, project)
  for (const id of removed) stored.delete(id)
  storedActiveId = store.activeId
  writeProjects({ put: changed.map((project) => [project.id, JSON.stringify(project)]), remove: removed, activeId: store.activeId })
    .then(() => onSave?.(null), (e) => {
      console.warn('[projects] save failed', e)
      // Not stored after all: the next save has to include these again.
      for (const project of changed) if (stored.get(project.id) === project) stored.delete(project.id)
      storedActiveId = ''
      onSave?.(e)
    })
}

export function listProjects(store: ProjectStore): ProjectRecord[] {
  return Object.values(store.projects).sort((a, b) => b.updatedAt - a.updatedAt)
}

/** Missing routed IDs must stay missing instead of opening the active project. */
export function getProjectById(store: ProjectStore, id: string): ProjectRecord | undefined {
  return Object.hasOwn(store.projects, id) ? store.projects[id] : undefined
}

export function getActive(store: ProjectStore): ProjectRecord {
  return store.projects[store.activeId] ?? store.projects[mostRecentId(store.projects)]
}

export function upsertProject(
  store: ProjectStore,
  project: ProjectRecord,
  makeActive = true,
): ProjectStore {
  const next: ProjectStore = {
    ...store,
    activeId: makeActive ? project.id : store.activeId,
    projects: { ...store.projects, [project.id]: project },
  }
  persistStore(next)
  return next
}

export function saveWorkspace(
  store: ProjectStore,
  id: string,
  workspace: ProjectWorkspace,
): ProjectStore {
  const prev = store.projects[id]
  if (!prev) return store
  const meta = deriveProjectMeta(workspace.messages)
  const nextProject: ProjectRecord = {
    ...prev,
    ...workspace,
    name: workspace.spec?.name?.trim().slice(0, 48) || meta.name,
    purpose: meta.purpose,
    updatedAt: Date.now(),
  }
  return upsertProject(store, nextProject, store.activeId === id)
}

export function pushVersion(
  store: ProjectStore,
  id: string,
  version: ProjectVersion,
  workspace?: ProjectWorkspace,
): ProjectStore {
  const prev = store.projects[id]
  if (!prev) return store
  const nextProject: ProjectRecord = {
    ...prev,
    ...(workspace ?? {}),
    versions: [version, ...prev.versions].slice(0, 40),
    updatedAt: Date.now(),
  }
  return upsertProject(store, nextProject, store.activeId === id)
}

export function setActiveId(store: ProjectStore, id: string): ProjectStore {
  if (!store.projects[id]) return store
  const next = { ...store, activeId: id }
  persistStore(next)
  return next
}

export function deleteProject(
  store: ProjectStore,
  id: string,
): { store: ProjectStore; opened: ProjectRecord } {
  const projects = { ...store.projects }
  delete projects[id]
  if (Object.keys(projects).length === 0) {
    const fresh = createProject()
    const next = { version: 1 as const, activeId: fresh.id, projects: { [fresh.id]: fresh } }
    persistStore(next)
    return { store: next, opened: fresh }
  }
  const activeId =
    store.activeId === id ? mostRecentId(projects) : store.activeId in projects
      ? store.activeId
      : mostRecentId(projects)
  const next = { version: 1 as const, activeId, projects }
  persistStore(next)
  return { store: next, opened: next.projects[activeId] }
}

export function createDebouncedSaver(fn: () => void, ms = SAVE_DEBOUNCE_MS) {
  let t: ReturnType<typeof setTimeout> | undefined
  const schedule = () => {
    if (t) clearTimeout(t)
    t = setTimeout(fn, ms)
  }
  const flush = () => {
    if (t) clearTimeout(t)
    t = undefined
    fn()
  }
  const cancel = () => {
    if (t) clearTimeout(t)
    t = undefined
  }
  return { schedule, flush, cancel }
}
