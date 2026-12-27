/**
 * Browser storage for projects: one IndexedDB record per project.
 *
 * Projects used to share one localStorage value, which the browser caps at about 5 MB in total. A project
 * with three designs is around 0.4 MB, so after a dozen projects the finished designs of every new one were
 * refused, while the small "generation started" save still fitted. Reopening it then showed failed designs.
 */
const DB_NAME = 'evostack'
const PROJECTS = 'projects'
const META = 'meta'

export type StoredProjects = { records: string[]; activeId: string | null; migrated: boolean }

let opening: Promise<IDBDatabase> | null = null

function open(): Promise<IDBDatabase> {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore(PROJECTS)
      request.result.createObjectStore(META)
    }
    request.onsuccess = () => {
      const db = request.result
      const forget = () => { opening = null }
      db.onclose = forget
      db.onversionchange = () => { db.close(); forget() }
      resolve(db)
    }
    request.onerror = () => reject(request.error ?? new Error('Browser storage could not be opened.'))
  })
  opening.catch(() => { opening = null })
  return opening
}

function finished(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('Browser storage rejected the save.'))
  })
}

export async function readProjects(): Promise<StoredProjects> {
  const tx = (await open()).transaction([PROJECTS, META])
  const records = tx.objectStore(PROJECTS).getAll()
  const activeId = tx.objectStore(META).get('activeId')
  const migrated = tx.objectStore(META).get('migrated')
  await finished(tx)
  return { records: records.result as string[], activeId: activeId.result ?? null, migrated: migrated.result === true }
}

/** All or nothing: a rejected save leaves the previous records in place. */
export async function writeProjects(change: { put?: [id: string, json: string][]; remove?: string[]; activeId?: string; migrated?: true }): Promise<void> {
  const tx = (await open()).transaction([PROJECTS, META], 'readwrite')
  const done = finished(tx)
  for (const [id, json] of change.put ?? []) tx.objectStore(PROJECTS).put(json, id)
  for (const id of change.remove ?? []) tx.objectStore(PROJECTS).delete(id)
  if (change.activeId) tx.objectStore(META).put(change.activeId, 'activeId')
  if (change.migrated) tx.objectStore(META).put(true, 'migrated')
  tx.commit?.() // do not wait for this page: it may be closing
  return done
}
