// Tiny IndexedDB store for reference images. localStorage is unsuitable here
// (5MB quota — one 4K reference can blow it); IndexedDB works on file:// in
// Chrome so the double-click-to-run constraint holds. Every call fails silently
// back to in-memory-only behavior (private mode, unsupported browsers).

export interface StoredReference {
  id: string
  name: string
  mimeType: string
  base64: string
}

const DB_NAME = 'nbr-refs'
const STORE = 'refs'

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) {
        request.result.createObjectStore(STORE)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function loadStoredReferences(slot: string): Promise<StoredReference[]> {
  try {
    const db = await openDb()
    return await new Promise<StoredReference[]>((resolve) => {
      const request = db.transaction(STORE, 'readonly').objectStore(STORE).get(slot)
      request.onsuccess = () => {
        const value = request.result
        resolve(Array.isArray(value) ? value.filter(isStoredReference) : [])
      }
      request.onerror = () => resolve([])
    })
  } catch {
    return []
  }
}

// The cloud sync layer listens here so reference photos follow the other
// settings. Writes made by the sync layer itself pass notify = false.
let changeListener: ((slot: string, refs: StoredReference[]) => void) | null = null

export function onStoredReferencesChange(listener: (slot: string, refs: StoredReference[]) => void): void {
  changeListener = listener
}

// Slots whose subject was deleted while this page was open: a write that was
// still waiting for one of them must not bring its photos back
const forgotten = new Set<string>()

// Empties a slot for good (its subject was deleted). `write: false` when
// another tab already emptied it and this one only has to stop writing to it.
export function forgetStoredReferences(slot: string, write = true): void {
  forgotten.add(slot)
  if (write) void saveStoredReferences(slot, [])
}

// … unless the subject is there again (brought back by a settings file, say)
export function rememberStoredReferences(slot: string): void {
  forgotten.delete(slot)
}

export async function saveStoredReferences(slot: string, refs: StoredReference[], notify = true): Promise<void> {
  if (forgotten.has(slot) && refs.length > 0) return
  if (notify) changeListener?.(slot, refs)
  try {
    const db = await openDb()
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE, 'readwrite')
      tx.objectStore(STORE).put(refs, slot)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    })
  } catch {
    // storage unavailable — references just won't survive a reload
  }
}

function isStoredReference(value: unknown): value is StoredReference {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as StoredReference).base64 === 'string' &&
    typeof (value as StoredReference).mimeType === 'string'
  )
}
