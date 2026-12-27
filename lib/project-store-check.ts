import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { build } from 'esbuild'

/** Saving and reopening projects in the browser, with the IndexedDB calls replaced by a map that can refuse. */
async function check() {
  const db = { records: new Map<string, string>(), activeId: null as string | null, migrated: false, refuse: false, broken: false, writes: [] as string[][] }
  const local = new Map<string, string>()
  const page = globalThis as unknown as Record<string, unknown>
  page.__evoDb = db
  page.localStorage = { getItem: (key: string) => local.get(key) ?? null, setItem() { throw new Error('localStorage is never written') } }
  const bundle = await build({
    entryPoints: ['lib/projects.ts'], absWorkingDir: process.cwd(), platform: 'node', format: 'cjs', bundle: true, packages: 'external', write: false,
    plugins: [{ name: 'db', setup(b) {
      b.onResolve({ filter: /\/project-db$/ }, () => ({ path: 'db', namespace: 'db' }))
      b.onLoad({ filter: /.*/, namespace: 'db' }, () => ({ contents: `const db=globalThis.__evoDb
export async function readProjects(){if(db.broken)throw new Error('no storage');return {records:[...db.records.values()],activeId:db.activeId,migrated:db.migrated}}
export async function writeProjects(c){if(db.refuse)throw new Error('quota');db.writes.push((c.put??[]).map(p=>p[0]));for(const [id,json] of c.put??[])db.records.set(id,json);for(const id of c.remove??[])db.records.delete(id);if(c.activeId)db.activeId=c.activeId;if(c.migrated)db.migrated=true}` }))
    } }],
  })
  type Projects = typeof import('./projects')
  /** A new page: the same storage, no memory. */
  const openPage = (): Projects => {
    const loaded = { exports: {} as Projects }
    new Function('require', 'module', 'exports', 'window', bundle.outputFiles[0].text)(createRequire(resolve('package.json')), loaded, loaded.exports, page)
    return loaded.exports
  }
  const settle = () => new Promise((done) => setTimeout(done, 5))
  const warn = console.warn, info = console.info
  console.warn = console.info = () => {}
  try {
    let app = openPage()
    const old = Object.fromEntries(['a', 'b'].map((id, i) => [id, { ...app.createProject(), id, name: id, updatedAt: i, versions: [{ id: `v-${id}`, createdAt: 1, label: 'Saved edit' }] }]))
    const before = JSON.stringify({ version: 1, activeId: 'a', projects: old })
    local.set(app.PROJECTS_KEY, before)

    // Import: refused once, then complete, and the old copy is left alone.
    db.refuse = true
    assert.deepEqual(Object.keys((await app.loadStore()).projects), ['a', 'b'], 'Projects open even when they cannot be moved yet')
    assert.equal(db.migrated, false)
    db.refuse = false
    app = openPage()
    let store = await app.loadStore()
    assert.equal(store.activeId, 'a')
    assert.equal(store.projects.b.versions[0].id, 'v-b')
    assert.equal(db.records.size, 2)
    assert.equal(local.get(app.PROJECTS_KEY), before, 'The original saved projects are never changed')

    // Only what changed is written; it is there on the next page.
    db.writes = []
    const created = app.createProject()
    store = app.upsertProject(store, created)
    store = app.saveWorkspace(store, created.id, { ...app.blankWorkspace(), chatInput: 'kept' })
    app.persistStore(store)
    await settle()
    assert.deepEqual(db.writes, [[created.id], [created.id]])
    app = openPage()
    store = await app.loadStore()
    assert.equal(store.activeId, created.id)
    assert.equal(store.projects[created.id].chatInput, 'kept')

    // A refused save is reported, and included in the next one.
    const outcomes: boolean[] = []
    app.watchSaves((error) => outcomes.push(!error))
    db.refuse = true
    store = app.saveWorkspace(store, created.id, { ...app.blankWorkspace(), chatInput: 'refused first' })
    await settle()
    db.refuse = false
    store = app.setActiveId(store, 'b')
    await settle()
    assert.deepEqual(outcomes, [false, true])
    assert.match(db.records.get(created.id)!, /refused first/)

    // A project made in another tab is not overwritten, and a deleted one does not come back from the old copy.
    db.records.set('other-tab', JSON.stringify({ ...created, id: 'other-tab' }))
    store = app.deleteProject(store, 'a').store
    await settle()
    app = openPage()
    assert.deepEqual(Object.keys((await app.loadStore()).projects).sort(), ['b', created.id, 'other-tab'].sort())

    db.broken = true
    app = openPage()
    assert.deepEqual(Object.keys((await app.loadStore()).projects), ['a', 'b'], 'Without the database the original copy still opens')
    console.log('project-store-check ok: import without loss, one record per project, reopen, refused saves, other tabs and deletion')
  } finally {
    console.warn = warn
    console.info = info
  }
}

check().catch((error) => { console.error(error); process.exit(1) })
