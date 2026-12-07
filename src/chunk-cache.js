// Persistent chunk cache for FlatDirectory-style chunked storage reads,
// backed by IndexedDB when available (Chrome service workers and pages).
//
// Layout: two object stores in one database.
// - "chunks": {k, bytes}  the chunk payload, keyed by a composite cache key
// - "meta":   {k, at, len} last-access time and byte length, indexed by "at"
//   so garbage collection can walk entries oldest-first without touching the
//   payloads.
//
// Eviction policy: entries older than the TTL are dropped; when the total
// size exceeds the hard limit, oldest-accessed entries are evicted until the
// total drops to the soft limit. GC runs at most once per interval, so
// bursts of writes do not scan the store repeatedly.
//
// Every operation is best-effort: any failure (missing indexedDB, quota
// errors, private mode) degrades to cache misses and never breaks reads.

const CHUNK_CACHE_DB_NAME = 'web3gprotocol-chunk-cache'
const CHUNK_CACHE_DB_VERSION = 4
const CHUNK_CACHE_STORE_DATA = 'chunks'
const CHUNK_CACHE_STORE_META = 'meta'
const CHUNK_CACHE_STORE_FILEMETA = 'filemeta'
const FILE_META_TTL_MS = 24 * 60 * 60 * 1000
const CHUNK_CACHE_MAX_BYTES = 512 * 1024 * 1024
const CHUNK_CACHE_EVICT_TO_BYTES = 384 * 1024 * 1024
const CHUNK_CACHE_TTL_MS = 60 * 60 * 1000
const CHUNK_CACHE_GC_INTERVAL_MS = 5 * 60 * 1000
// A cached chunk's LRU stamp is refreshed at most this often. A sequential read
// of a large file touches every one of its chunks, so refreshing on every hit
// turned the read path into one metadata write per chunk (~1700 IndexedDB
// writes plus WAL churn to play a 110MB file) without improving the eviction
// order: chunks of one file are read, and therefore stamped, in write order
// anyway. A minute of granularity is far finer than the one-hour TTL.
const CHUNK_CACHE_LRU_REFRESH_MS = 60 * 1000

// Stored byte length of a cache entry. Records written by an older version may
// lack `len`; subtracting undefined from the running total turned it into NaN,
// which silently disabled the size-based eviction for the whole GC pass.
const metaByteLength = (meta) => {
	const len = (meta != null) ? meta.len : undefined
	return (typeof len == 'number' && Number.isFinite(len) && len > 0) ? len : 0
}

let chunkCacheDb = null
let chunkCacheDbFailed = false
// In-flight open request: concurrent callers (several readers of one file)
// share a single connection instead of each opening their own handle.
let chunkCacheOpenPromise = null
let lastChunkCacheGcAt = 0

const openChunkCacheDb = () => {
	if(chunkCacheDb != null) {
		return Promise.resolve(chunkCacheDb)
	}
	if(chunkCacheDbFailed || typeof indexedDB == 'undefined') {
		return Promise.resolve(null)
	}
	if(chunkCacheOpenPromise != null) {
		return chunkCacheOpenPromise
	}
	const openPromise = new Promise((resolve) => {
		// Settles the shared promise and clears it, so a later call either
		// reuses the connection or retries the open
		const settle = (db) => {
			chunkCacheOpenPromise = null
			resolve(db)
		}
		let req
		try {
			req = indexedDB.open(CHUNK_CACHE_DB_NAME, CHUNK_CACHE_DB_VERSION)
		}
		catch(err) {
			chunkCacheDbFailed = true
			settle(null)
			return
		}
		req.onupgradeneeded = () => {
			const db = req.result
			if(!db.objectStoreNames.contains(CHUNK_CACHE_STORE_DATA)) {
				db.createObjectStore(CHUNK_CACHE_STORE_DATA, {keyPath: 'k'})
			}
			if(!db.objectStoreNames.contains(CHUNK_CACHE_STORE_META)) {
				const metaStore = db.createObjectStore(CHUNK_CACHE_STORE_META, {keyPath: 'k'})
				metaStore.createIndex('at', 'at')
			}
			// DB v3: the per-file size table store added in v2 was removed
			// again; drop it where it exists
			if(db.objectStoreNames.contains('sizetables')) {
				db.deleteObjectStore('sizetables')
			}
			// DB v4: file-level metadata store so that FlatDirectory probes
			// (3 RPC calls per file) survive MV3 service worker restarts.
			if(!db.objectStoreNames.contains(CHUNK_CACHE_STORE_FILEMETA)) {
				const fmStore = db.createObjectStore(CHUNK_CACHE_STORE_FILEMETA, {keyPath: 'k'})
				fmStore.createIndex('at', 'at')
			}
		}
		req.onsuccess = () => {
			const db = req.result
			chunkCacheDb = db
			// Another context (a newer version of the code, another tab)
			// upgraded or deleted the database: this handle cannot run
			// transactions any more. Close it and drop it, otherwise every
			// later cache operation fails silently for the rest of the session
			// and the cache is effectively dead.
			db.onversionchange = () => {
				try { db.close() } catch(err) {/** already closing */}
				if(chunkCacheDb === db) {
					chunkCacheDb = null
				}
			}
			// The browser closed the connection (storage eviction, shutdown)
			db.onclose = () => {
				if(chunkCacheDb === db) {
					chunkCacheDb = null
				}
			}
			settle(db)
		}
		req.onerror = () => {
			chunkCacheDbFailed = true
			settle(null)
		}
		req.onblocked = () => {
			chunkCacheDbFailed = true
			settle(null)
		}
	})
	chunkCacheOpenPromise = openPromise
	return openPromise
}

// Opens a readwrite transaction over the two chunk stores. Returns null when
// the connection cannot serve one (closed by a version change, storage
// evicted), which every caller treats as a cache miss.
const openChunkStores = (db) => {
	try {
		const tx = db.transaction([CHUNK_CACHE_STORE_DATA, CHUNK_CACHE_STORE_META], 'readwrite')
		return {
			tx,
			dataStore: tx.objectStore(CHUNK_CACHE_STORE_DATA),
			metaStore: tx.objectStore(CHUNK_CACHE_STORE_META),
		}
	}
	catch(err) {
		return null
	}
}

// Loads cached chunk bytes for ids in [fromId, toId) under the given key
// prefix. Returns a Map of chunkId -> Uint8Array for the entries found and
// still fresh; expired entries are deleted in the same transaction.
export const getCachedChunks = async (prefix, fromId, toId) => {
	const db = await openChunkCacheDb()
	const result = new Map()
	if(db == null) {
		return result
	}
	const stores = openChunkStores(db)
	if(stores == null) {
		return result
	}
	const {tx, dataStore, metaStore} = stores
	return new Promise((resolve) => {
		const now = Date.now()
		const doomedKeys = []
		let pending = toId - fromId
		const settle = () => {
			for(const k of doomedKeys) {
				try {
					dataStore.delete(k)
					metaStore.delete(k)
				}
				catch(err) {/** transaction already failing: resolve below */}
			}
		}
		if(pending <= 0) {
			resolve(result)
			return
		}
		const onDone = () => {
			if(--pending <= 0) {
				settle()
			}
		}
		for(let id = fromId; id < toId; id++) {
			const k = prefix + ':' + id
			const metaReq = metaStore.get(k)
			metaReq.onsuccess = () => {
				const meta = metaReq.result
				if(meta == null) {
					onDone()
					return
				}
				if(now - meta.at > CHUNK_CACHE_TTL_MS) {
					doomedKeys.push(k)
					onDone()
					return
				}
				const dataReq = dataStore.get(k)
				dataReq.onsuccess = () => {
					const rec = dataReq.result
					if(rec != null) {
						// Only re-stamp an entry whose LRU time has aged: rewriting it
						// on every hit is pure write amplification on a sequential
						// read, and the order it would record is the read order.
						if(now - (meta.at || 0) > CHUNK_CACHE_LRU_REFRESH_MS) {
							meta.at = now
							try {
								metaStore.put(meta)
							}
							catch(err) {/** LRU refresh is optional */}
						}
						result.set(id, rec.bytes)
					}
					onDone()
				}
				dataReq.onerror = onDone
			}
			metaReq.onerror = onDone
		}
		tx.oncomplete = () => resolve(result)
		tx.onerror = () => resolve(result)
		tx.onabort = () => resolve(result)
	})
}

// Stores chunk bytes for ids [startId, startId + bytesList.length) under the
// given key prefix, then opportunistically runs garbage collection.
export const putCachedChunks = async (prefix, startId, bytesList) => {
	const db = await openChunkCacheDb()
	if(db == null) {
		return
	}
	const stores = openChunkStores(db)
	if(stores == null) {
		return
	}
	const {tx, dataStore, metaStore} = stores
	await new Promise((resolve) => {
		const now = Date.now()
		for(let i = 0; i < bytesList.length; i++) {
			const bytes = bytesList[i]
			if(bytes == null) {
				continue
			}
			const k = prefix + ':' + (startId + i)
			try {
				dataStore.put({k, bytes})
				metaStore.put({k, at: now, len: bytes.length})
			}
			catch(err) {
				resolve()
				return
			}
		}
		tx.oncomplete = () => resolve()
		tx.onerror = () => resolve()
		tx.onabort = () => resolve()
	})
	maybeGcChunkCache(db)
}

// Expired-entry cleanup plus LRU eviction, throttled to once per interval.
const maybeGcChunkCache = (db) => {
	const now = Date.now()
	if(now - lastChunkCacheGcAt < CHUNK_CACHE_GC_INTERVAL_MS) {
		return
	}
	lastChunkCacheGcAt = now
	try {
		const tx = db.transaction([CHUNK_CACHE_STORE_DATA, CHUNK_CACHE_STORE_META], 'readwrite')
		const dataStore = tx.objectStore(CHUNK_CACHE_STORE_DATA)
		const metaStore = tx.objectStore(CHUNK_CACHE_STORE_META)
		let totalBytes = 0
		// Pass 1: walk oldest-first, drop expired entries, sum what remains.
		const req = metaStore.index('at').openCursor()
		req.onsuccess = () => {
			const cursor = req.result
			if(cursor == null) {
				// Pass 2: still over the hard limit -- evict oldest entries
				// (the same cursor order) down to the soft limit.
				if(totalBytes <= CHUNK_CACHE_MAX_BYTES) {
					return
				}
				const req2 = metaStore.index('at').openCursor()
				req2.onsuccess = () => {
					const cursor2 = req2.result
					if(cursor2 == null || totalBytes <= CHUNK_CACHE_EVICT_TO_BYTES) {
						return
					}
					const meta = cursor2.value
					totalBytes -= metaByteLength(meta)
					dataStore.delete(meta.k)
					cursor2.delete()
					cursor2.continue()
				}
				return
			}
			const meta = cursor.value
			if(now - meta.at > CHUNK_CACHE_TTL_MS) {
				dataStore.delete(meta.k)
				cursor.delete()
			}
			else {
				totalBytes += metaByteLength(meta)
			}
			cursor.continue()
		}
	}
	catch(err) {/** GC is optional */}
}

// Reads a single file metadata entry (totalChunks, firstChunkBytes, totalSize)
// from the persistent IDB cache. Returns null when not found or expired.
// The age is measured from the record's write time (`created`), which a read
// never refreshes: were it a last-access stamp, a record read regularly would
// never expire and an in-place overwritten file would keep its old first chunk
// and size forever. Records written before `created` existed only carry `at`,
// which is used as the fallback.
export const getCachedFileMeta = async (k) => {
	const db = await openChunkCacheDb()
	if(db == null) return null
	return new Promise((resolve) => {
		const now = Date.now()
		let tx
		try {
			tx = db.transaction(CHUNK_CACHE_STORE_FILEMETA, 'readwrite')
		}
		catch(err) { resolve(null); return }
		const store = tx.objectStore(CHUNK_CACHE_STORE_FILEMETA)
		const req = store.get(k)
		req.onsuccess = () => {
			const rec = req.result
			if(rec == null) { resolve(null); return }
			const createdAt = rec.created != null ? rec.created : rec.at
			if(now - createdAt > FILE_META_TTL_MS) {
				try { store.delete(k) } catch(err) {}
				resolve(null)
				return
			}
			resolve({
				totalChunks: rec.totalChunks,
				firstChunkBytes: rec.firstChunkBytes,
				totalSize: rec.totalSize,
				created: createdAt,
			})
		}
		req.onerror = () => resolve(null)
	})
}

// Writes a single file metadata entry into the persistent IDB cache.
export const putCachedFileMeta = async (k, meta) => {
	const db = await openChunkCacheDb()
	if(db == null) return
	try {
		const tx = db.transaction(CHUNK_CACHE_STORE_FILEMETA, 'readwrite')
		const store = tx.objectStore(CHUNK_CACHE_STORE_FILEMETA)
		const now = Date.now()
		store.put({
			k,
			totalChunks: meta.totalChunks,
			firstChunkBytes: meta.firstChunkBytes,
			totalSize: meta.totalSize,
			// Write time: the record expires from here and no read moves it
			created: meta.created != null ? meta.created : now,
			// Kept for the store layout/index; not used to judge freshness
			at: now,
		})
	}
	catch(err) {/** IDB write is best-effort */}
}

// Deletes a single file metadata entry (called when readChunk fails mid-stream).
export const deleteCachedFileMeta = async (k) => {
	const db = await openChunkCacheDb()
	if(db == null) return
	try {
		const tx = db.transaction(CHUNK_CACHE_STORE_FILEMETA, 'readwrite')
		tx.objectStore(CHUNK_CACHE_STORE_FILEMETA).delete(k)
	}
	catch(err) {/** best-effort */}
}

// Deletes every cached chunk (payload and LRU metadata) stored under a key
// prefix. Called when a file's chunk layout changed under us (in-place
// overwrite): keeping the old bytes would serve two versions of one file.
export const deleteCachedChunkPrefix = async (prefix) => {
	const db = await openChunkCacheDb()
	if(db == null) return
	const stores = openChunkStores(db)
	if(stores == null) {
		return
	}
	// Chunk keys are prefix + ':' + chunkId, so the range
	// [prefix + ':', prefix + ';') covers exactly this file's chunks
	// (':' immediately precedes ';' in the key ordering)
	try {
		const range = IDBKeyRange.bound(prefix + ':', prefix + ';')
		stores.dataStore.delete(range)
		stores.metaStore.delete(range)
	}
	catch(err) {/** best-effort: the caller only wants the data gone */}
}

