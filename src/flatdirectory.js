import { stringToHex, hexToBytes } from 'viem'
import mime from 'mime'
import { getCachedChunks, putCachedChunks, getCachedFileMeta, putCachedFileMeta, deleteCachedFileMeta, deleteCachedChunkPrefix } from './chunk-cache.js'
import { isAbiError } from './chains/client.js'

// Minimal ABI of EthStorage FlatDirectory-style chunked storage contracts.
// Files are stored in fixed-size chunks and can be read one chunk at a time,
// which is the only viable way to serve large files: a single merged read
// assembles everything in EVM memory, whose cost grows quadratically and
// quickly exceeds RPC eth_call gas limits.
const flatDirectoryChunkAbi = [
  // gethstorage/EthStorage batch variant
  {
    type: 'function', name: 'getChunkCountsBatch', stateMutability: 'view',
    inputs: [{name: 'names', type: 'bytes[]'}],
    outputs: [{name: '', type: 'uint256[]'}]
  },
  // IReadChunk single-file variant
  {
    type: 'function', name: 'countChunks', stateMutability: 'view',
    inputs: [{name: 'name', type: 'bytes'}],
    outputs: [{name: '', type: 'uint256'}]
  },
  {
    type: 'function', name: 'readChunk', stateMutability: 'view',
    inputs: [{name: 'name', type: 'bytes'}, {name: 'chunkId', type: 'uint256'}],
    outputs: [{name: '', type: 'bytes'}, {name: '', type: 'bool'}]
  },
  // The file size in bytes, plus the chunk count in ERC-5018
  // ("size(bytes) returns (uint256, uint256)"). Only the first word is decoded:
  // the chunk count is already known from the probe, and declaring a single
  // output also keeps the call working on contracts that return just the size.
  // Not every contract in this family implements it (a call to a missing
  // method hits FlatDirectory's fallback, which answers "incorrect path"), so
  // the result is validated and the first/last chunk estimate remains the
  // fallback.
  {
    type: 'function', name: 'size', stateMutability: 'view',
    inputs: [{name: 'name', type: 'bytes'}],
    outputs: [{name: '', type: 'uint256'}]
  },
]

// Per-file metadata (chunk count, first chunk, total size) shared across
// requests. Media players issue many requests for the same file (probes,
// retries); without this cache each one would re-run the whole probe
// sequence. An entry is dropped when a mid-stream chunk read fails, so an
// overwritten or deleted file is re-probed next time.
const fileMetaCache = new Map()
const FILE_META_CACHE_MAX_SIZE = 50
// In-memory metadata expires fast: an upload that overwrites a file while
// keeping the same chunk count leaves every cached field valid-looking, so a
// long TTL would keep serving the previous version's first chunk (which is
// never re-read) and its size. The TTL is measured from the record's WRITE
// time, which no read refreshes, and an aged-out record is re-probed against
// the chain before it is used -- the persistent copy is only a fallback for
// when that probe cannot reach any endpoint. Metadata is therefore at most
// 60s stale, and the cost of a miss is one probe.
const FILE_META_MEMORY_TTL_MS = 60 * 1000

// Stores (or refreshes) the metadata of one file in the memory cache, stamped
// with its write time, and mirrors it to the persistent IDB cache.
const rememberFileMeta = (fileKey, meta) => {
  if(fileMetaCache.size >= FILE_META_CACHE_MAX_SIZE) {
    fileMetaCache.delete(fileMetaCache.keys().next().value)
  }
  const entry = {...meta, created: Date.now()}
  fileMetaCache.set(fileKey, entry)
  putCachedFileMeta(fileKey, entry).catch(() => {})
  return entry
}

// NOTE: per-file RPC concurrency control was removed -- each reader keeps
// its full prefetch window (3 concurrent JSON-RPC batches) for maximum
// throughput. The shared loaded Map + persistent chunk-cache naturally
// deduplicate repeated reads for the same file.

// Contracts that do not implement the FlatDirectory read interface at all,
// per "chainId:contractAddress". Probing such a contract on every request
// would just burn failing RPC calls. Only probe-1 failures (revert or
// undecodable result for BOTH the batch and the single-file variant) mark a
// contract as unsupported; a supported contract simply missing a file (chunk
// count 0 / readChunk false) is never cached, since the file may appear later.
const unsupportedContractCache = new Set()
// Cap on the negative cache; beyond it the oldest entry is evicted (Sets
// iterate in insertion order) so a long-lived process cannot grow it without
// limit
const UNSUPPORTED_CONTRACT_CACHE_MAX_SIZE = 1000

// Number of chunks fetched per JSON-RPC batch request. One HTTP round trip
// serves the whole batch, and each eth_call keeps its own gas accounting
// (unlike a multicall contract, where a few 65KB chunks in one shared call
// would already exceed per-call gas caps). Readers start at the conservative
// size and adapt: batched reads grow the window by 2 after successes, and a
// response rejected as too large steps it down by one; only the third
// rejection at the same window size locks the cap below it (see
// shrinkBatchWindow), which tolerates a gateway that rejects one oversized
// body without throttling the file forever.
const CHUNK_BATCH_SIZE_START = 10
const CHUNK_BATCH_SIZE_MAX = 32
// How often a locked-down window may recover, and by how much: a gateway body
// limit can change (edge node, deployment), so a probe that fails three times
// must not cap the file for the rest of the session. Must stay well below
// SHARE_STATE_IDLE_MS, otherwise pruneShareState evicts the entry before the
// recovery check ever runs.
const BATCH_CAP_RECOVERY_MS = 4 * 60 * 1000
const BATCH_CAP_RECOVERY_STEP = 4

// Byte budget for a single batch response. Chunk payloads travel hex-encoded,
// so a chunk costs about two response bytes per payload byte plus a per-call
// JSON/ABI envelope. chains/client.js rejects any response above 10MB (and a
// gateway in front of the endpoint may cap lower still), so a window is never
// planned beyond ~60% of that limit: the remaining 40% absorbs chunk-size
// variance and envelope overhead, which keeps a window that passes the budget
// check clear of the client-side cap.
const BATCH_RESPONSE_BYTE_BUDGET = 6 * 1024 * 1024
// Upper-bound estimate of one chunk's contribution to a batch response:
// hex encoding doubles the payload, and the JSON-RPC/ABI envelope of a
// sub-response stays well under 256 bytes.
const estimateBatchChunkBytes = (chunkBytes) => chunkBytes * 2 + 256

// True when a batch failed because its response body was too large: an HTTP
// 413 from the gateway in front of the endpoint, or the client-side response
// size cap (isResponseTooLarge). The typed fields are checked first, since the
// message text alone is ambiguous (an RPC URL may itself contain ":413"), and
// the text fallback mirrors their all-endpoints rule: one endpoint rejecting a
// body size must not throttle a file the other endpoints serve fine.
const isBatchTooLargeError = (err) => {
  if(err == null) {
    return false
  }
  if(err.httpStatus === 413 || err.isResponseTooLarge === true) {
    return true
  }
  if(!Array.isArray(err.rpcUrlsErrors) || err.rpcUrlsErrors.length == 0) {
    return false
  }
  return err.rpcUrlsErrors.every(text => /HTTP code: 413\b/i.test(String(text)) || /response too large/i.test(String(text)))
}

// The declared file size is derived from the first and last chunk, which is an
// estimate: the uploader moves chunk boundaries by a few bytes so that no
// chunk payload starts with 0xEF (EIP-3541), so middle chunks are not exactly
// the first chunk's length. A body that ends a few bytes short of the real
// file makes FFmpeg report PIPELINE_ERROR_DECODE on the last packet, so the
// exact total (the sum of every chunk length) is preferred whenever it can be
// obtained cheaply -- see the priming step in fetchFlatDirectoryFile.
const TAIL_SIZE_TOLERANCE_BYTES = 32
// Upper bound on a plausible chunk payload, used to reject a contract's
// fallback answer to size() (an unrelated string decodes as an astronomically
// large integer). Real chunks are ~64 KB; the cap leaves room for generations
// that use larger ones.
const MAX_CHUNK_BYTES_UPPER_BOUND = 256 * 1024

// True when a batch was rejected by the endpoint's rate limiter (HTTP 429).
// Public gateways meter compute units, and a batch of eth_calls burns them
// fast, so this is a normal transient condition -- never a reason to fail a
// stream. Typed first, text as a fallback for errors re-wrapped upstream.
const isRateLimitError = (err) => {
  if(err == null) {
    return false
  }
  if(err.httpStatus === 429) {
    return true
  }
  if(Array.isArray(err.rpcUrlsErrors) && err.rpcUrlsErrors.length > 0) {
    return err.rpcUrlsErrors.every(text => /HTTP code: 429\b/i.test(String(text)))
  }
  return /HTTP code: 429\b/i.test(String(err.message || err))
}

// How long the endpoint asked us to wait, when it said so.
const rateLimitRetryAfterMs = (err) => {
  if(err != null && typeof err.retryAfterMs === 'number' && err.retryAfterMs > 0) {
    return err.retryAfterMs
  }
  return 0
}

const sleepMs = (ms) => new Promise(resolve => setTimeout(resolve, ms))

// Shared per-file state that survives across HTTP requests. A media player
// issues many requests for the same file; without sharing, every request
// resets the adaptive batch window, re-pulls chunks already in flight and
// re-probes the endpoint. Sharing the in-memory chunks, the adaptive window
// and the in-flight batches makes concurrent readers cooperate instead.
const fileShareState = new Map()
const SHARE_STATE_IDLE_MS = 5 * 60 * 1000
const pruneShareState = () => {
  const now = Date.now()
  for(const [k, st] of fileShareState) {
    if(now - st.lastActive > SHARE_STATE_IDLE_MS) {
      fileShareState.delete(k)
    }
  }
}
const getShareState = (fileKey, totalChunks) => {
  let st = fileShareState.get(fileKey)
  if(st == null || st.totalChunks !== totalChunks) {
    // A changed chunk count means the file was overwritten: all shared
    // chunk data is stale and must start over.
    st = {
      totalChunks,
      lastActive: 0,
      // Chunks prefetched by a batch but not yet consumed, chunkId -> bytes
      loaded: new Map(),
      // Real byte length of every chunk read so far, plus the contiguous
      // prefix of chunks whose lengths are known (chunk 0 comes from the size
      // probe, the rest from sequential reads). A seek needs these to find the
      // chunk that contains the requested byte: chunk sizes are NOT uniform
      // (the uploader moves a boundary by one byte when a payload would start
      // with 0xEF), so the mapping cannot be computed from the total size, but
      // it can be walked in memory once the lengths are known.
      lengths: new Map(),
      prefixChunks: 0,
      prefixBytes: 0,
      // Shared rate-limit cooldown, in epoch milliseconds. Set when the
      // endpoint answers 429, so every reader of this file (the foreground
      // batch, the two prefetch windows, retries and the other HTTP requests
      // of the same media element) waits instead of piling on. Without it a
      // single rate limit became a wall of 429s and, once the retries ran out,
      // an errored body stream (PIPELINE_ERROR_READ in the media demuxer).
      rateLimitedUntil: 0,
      // Adaptive batch window: starts at 10 and grows by 2 after every
      // successful batch, bounded by batchSizeCap. An oversized response steps
      // it down by one; three rejections at the same size lock the cap below
      // it (see shrinkBatchWindow).
      batchSize: CHUNK_BATCH_SIZE_START,
      batchSizeCap: CHUNK_BATCH_SIZE_MAX,
      // Rejections of an oversized body, per window size, used to tell a
      // transient 413 from this endpoint's actual body limit
      tooLargeCounts: new Map(),
      // When the cap was last locked, so it can recover later
      capLockedAt: null,
    }
    fileShareState.set(fileKey, st)
  }
  // A cap locked long ago may no longer match the endpoint (gateways change):
  // give the window one recovery step back so throughput can return.
  if(st.capLockedAt != null && (Date.now() - st.capLockedAt) > BATCH_CAP_RECOVERY_MS) {
    st.batchSizeCap = Math.min(CHUNK_BATCH_SIZE_MAX, st.batchSizeCap + BATCH_CAP_RECOVERY_STEP)
    st.capLockedAt = null
  }
  st.lastActive = Date.now()
  return st
}

/**
 * Chunk reader with batched RPC: fetching chunk N loads chunks N..N+31 with
 * a single JSON-RPC batch request, so sequential reads cost one HTTP round
 * trip per window instead of one per chunk. The next windows are prefetched
 * in the background, keeping three batch requests on the wire and
 * multiplying the sustained supply rate for stream consumers.
 * @param chunkBytesEstimate known per-chunk byte size of this file, used to
 *   keep a batch response under BATCH_RESPONSE_BYTE_BUDGET.
 * @param onChunkLength callback recording each chunk's real byte length in the
 *   shared per-file state (used to resolve a seek without re-reading).
 * @param signal aborts in-flight chunk reads when the caller stops waiting
 *   (response deadline, navigation away): without it an abandoned request
 *   would keep pulling chunks until the stream is garbage collected.
 * @returns {readChunk, shrinkBatchWindow}: the reader, plus the window
 *   rollback the caller applies when a chunk read reports an oversized
 *   response (the window is shared per file, not per reader).
 */
const makeChunkReader = (chainClient, contractAddress, keyHex, totalChunks, fileKey, cachePrefix, bypassChunkCache, chunkBytesEstimate, onChunkLength, signal) => {
  const st = getShareState(fileKey, totalChunks)
  const loaded = st.loaded
  // Widest window this file may ever use: the adaptive size is capped by the
  // response byte budget, so a large-chunk file never plans a batch that the
  // client (or gateway) is bound to reject. One chunk always remains allowed.
  const byteBudgetBatchSize = Math.max(1, Math.min(st.batchSizeCap, Math.floor(BATCH_RESPONSE_BYTE_BUDGET / estimateBatchChunkBytes(chunkBytesEstimate))))
  // The window lives in the shared per-file state, so an oversized rejection
  // on any reader must be reflected for everyone: lower it now and lock the
  // cap, otherwise a window grown earlier would be reused and keep failing.
  if(st.batchSize > byteBudgetBatchSize) {
    st.batchSize = byteBudgetBatchSize
    st.batchSizeCap = byteBudgetBatchSize
  }
  // Effective window, never above the budget.
  const currentBatchSize = () => Math.max(1, Math.min(st.batchSize, byteBudgetBatchSize))
  // Waits out the shared rate-limit cooldown before opening a new exchange.
  // Bounded (10s, in 1s slices) so a cooldown that keeps being extended by
  // other readers cannot stall this stream forever; the caller's own response
  // deadline is the outer limit.
  const waitForRateLimitCooldown = async () => {
    const giveUpAt = Date.now() + 10000
    while(true) {
      if(signal != null && signal.aborted) {
        return
      }
      const remainingMs = st.rateLimitedUntil - Date.now()
      if(remainingMs <= 0 || Date.now() >= giveUpAt) {
        return
      }
      await sleepMs(Math.min(remainingMs, 1000))
    }
  }
  // A response body that was too large makes this window known-bad: step it
  // down by one and serve the chunk alone, so a single transient 413 costs one
  // round trip instead of throttling the file. Only the third rejection of the
  // SAME window size is treated as this endpoint's body limit: the cap is then
  // locked below it (and released again after BATCH_CAP_RECOVERY_MS, see
  // getShareState) so the growth path cannot keep climbing into a size the
  // endpoint already refused. The count is per window size, not per
  // consecutive run: at a hard limit the window oscillates (10 fails, 9 fails,
  // 8 succeeds, grow to 10...), and a consecutive-run counter would never
  // reach three while the file kept paying for the failing batches.
  const shrinkBatchWindow = (failedWindow = currentBatchSize()) => {
    const rejectedWindow = Math.max(1, failedWindow)
    const rejections = (st.tooLargeCounts.get(rejectedWindow) || 0) + 1
    st.tooLargeCounts.set(rejectedWindow, rejections)
    if(rejections >= 3) {
      st.batchSizeCap = Math.min(st.batchSizeCap, Math.max(1, rejectedWindow - 1))
      st.batchSize = Math.min(st.batchSize, st.batchSizeCap)
      st.capLockedAt = Date.now()
      st.tooLargeCounts.clear()
    }
    else {
      st.batchSize = Math.max(1, Math.min(rejectedWindow - 1, st.batchSize))
    }
  }
  // Background batch prefetches: up to two windows fly behind the batch
  // the consumer is currently waiting on, so three batches are always on the
  // wire. This multiplies the sustained supply rate without larger
  // individual requests. (Planning is per-reader.)
  const inflightPrefetches = []
  const PREFETCH_WINDOW_COUNT = 2
  // Pulls a window of chunks from the persistent cache into the in-memory
  // prefetch map. Returns whether chunkId itself was found; neighboring hits
  // stay in `loaded` and are served by later pulls for free.
  const loadFromChunkCache = async (chunkId) => {
    if(bypassChunkCache) {
      return false
    }
    try {
      const cached = await getCachedChunks(cachePrefix, chunkId, Math.min(chunkId + CHUNK_BATCH_SIZE_MAX, totalChunks))
      for(const [id, bytes] of cached) {
        if(loaded.get(id) == null) {
          loaded.set(id, bytes)
        }
      }
      return loaded.get(chunkId) != null
    }
    catch(err) {/** cache failure must never break reads */}
    return false
  }
  const readSingleChunk = async (id) => {
    const chunk = (await chainClient.callContract({
      contractAddress, abi: flatDirectoryChunkAbi,
      functionName: 'readChunk', args: [keyHex, id],
    }, signal)).decodedResult
    if(chunk[1] !== true) {
      // File overwritten or deleted: drop everything cached for it -- probe
      // metadata (memory + IDB), the shared chunk window and the persistent
      // chunks. Keeping any of them would serve bytes of the previous
      // version mixed into the new one, and the stale first chunk would never
      // be re-read (it is never fetched from the chain).
      fileMetaCache.delete(fileKey)
      fileShareState.delete(fileKey)
      deleteCachedFileMeta(fileKey).catch(() => {})
      deleteCachedChunkPrefix(cachePrefix).catch(() => {})
      throw new Error("Failed to read chunk " + id + " of " + totalChunks)
    }
    const bytes = hexToBytes(chunk[0])
    putCachedChunks(cachePrefix, id, [bytes]).catch(() => {})
    onChunkLength(id, bytes.length)
    return bytes
  }
  const fetchBatch = async (startId, endId) => {
    const batchArgs = []
    for(let id = startId; id < endId; id++) {
      batchArgs.push({
        contractAddress, abi: flatDirectoryChunkAbi,
        functionName: 'readChunk', args: [keyHex, id],
      })
    }
    const results = await chainClient.callContractBatch(batchArgs, signal)
    const batchBytes = new Array(endId - startId).fill(null)
    for(let i = 0; i < results.length; i++) {
      const id = startId + i
      const r = results[i]
      if(r.error == null && r.decodedResult[1] === true) {
        batchBytes[i] = hexToBytes(r.decodedResult[0])
        loaded.set(id, batchBytes[i])
        onChunkLength(id, batchBytes[i].length)
      }
      else {
        // Single failed sub-call: direct read, which also surfaces a
        // genuinely missing chunk as an error with cache invalidation.
        batchBytes[i] = await readSingleChunk(id)
        loaded.set(id, batchBytes[i])
      }
    }
    putCachedChunks(cachePrefix, startId, batchBytes).catch(() => {})
  }
  const readChunk = async (chunkId) => {
    // The caller stopped waiting (deadline, navigation away, cancelled body):
    // no new exchange may be opened, and the RPC layer below would abort the
    // one already in flight anyway.
    if(signal != null && signal.aborted) {
      throw signal.reason ?? new Error("Request aborted")
    }
    const hit = loaded.get(chunkId)
    if(hit != null) {
      loaded.delete(chunkId)
      return hit
    }
    // Persistent cache: load a whole window so later pulls hit memory
    if(await loadFromChunkCache(chunkId)) {
      const cached = loaded.get(chunkId)
      loaded.delete(chunkId)
      return cached
    }
    if(chunkId + 1 >= totalChunks) {
      return readSingleChunk(chunkId)
    }
    // A prefetch window covering chunkId may already be in flight
    const coveringPrefetch = inflightPrefetches.find(p => chunkId >= p.startId && chunkId < p.endId)
    if(coveringPrefetch != null) {
      // Never rejects (failures are swallowed and served by a fresh batch below)
      await coveringPrefetch.promise
      const prefetched = loaded.get(chunkId)
      if(prefetched != null) {
        loaded.delete(chunkId)
        return prefetched
      }
    }
    // Batch window: the requested chunk plus the following ones, so
    // sequential reads amortize one HTTP round trip over the whole window.
    await waitForRateLimitCooldown()
    const endId = Math.min(chunkId + currentBatchSize(), totalChunks)
    try {
      const batchPromise = fetchBatch(chunkId, endId)
      // Keep two more windows in flight behind the main batch, so three
      // batches are always on the wire while the consumer drains the queue.
      // Prefetch is suspended during a rate-limit cooldown: those windows are
      // speculative, and firing them against an endpoint that just answered
      // 429 is what turned one rate limit into a burst.
      let nextStart = endId
      while(nextStart < totalChunks && inflightPrefetches.length < PREFETCH_WINDOW_COUNT
          && st.rateLimitedUntil <= Date.now()) {
        const prefetchStart = nextStart
        const prefetchEnd = Math.min(prefetchStart + currentBatchSize(), totalChunks)
        const prefetch = {
          startId: prefetchStart,
          endId: prefetchEnd,
          promise: null,
        }
        prefetch.promise = fetchBatch(prefetchStart, prefetchEnd)
          // A failed window is served by a fresh foreground batch when the
          // consumer reaches it; swallow the rejection so an un-awaited
          // window never surfaces as an unhandledrejection in the worker.
          .catch(() => {})
          .finally(() => {
            const i = inflightPrefetches.indexOf(prefetch)
            if(i !== -1) {
              inflightPrefetches.splice(i, 1)
            }
          })
        inflightPrefetches.push(prefetch)
        nextStart = prefetchEnd
      }
      await batchPromise
      // The endpoint accepted this batch size: grow the window for the next
      // batch (bounded by the cap and by the response byte budget)
      const grownBatchSize = Math.min(st.batchSize + 2, st.batchSizeCap, byteBudgetBatchSize)
      if(grownBatchSize > st.batchSize) {
        st.batchSize = grownBatchSize
      }
      const served = loaded.get(chunkId)
      if(served != null) {
        loaded.delete(chunkId)
        return served
      }
      // A concurrent reader drained the chunk from the shared map while the
      // batch was in flight: serve it directly rather than looping.
      return readSingleChunk(chunkId)
    }
    catch(err) {
      // A genuinely missing chunk must surface as-is, not as a batch failure
      if(err != null && typeof err.message == 'string' && err.message.startsWith("Failed to read chunk ")) {
        throw err
      }
      // The response was too large for this window: step it down, lock the cap
      // if it keeps happening at this size, and serve this chunk with a single
      // call so the consumer is not left waiting on another oversized attempt.
      if(isBatchTooLargeError(err)) {
        shrinkBatchWindow(endId - chunkId)
        return readSingleChunk(chunkId)
      }
      // Other failures (rate limits, network, endpoint errors) surface
      // as-is: the caller retries on the next endpoint or fails the request.
      throw err
    }
  }
  return { readChunk, shrinkBatchWindow }
}

// A probe call failure that depends on the endpoint (network error, HTTP
// error code, rate limit, JSON-RPC internal error...) rather than on the
// contract itself. These must never mark a contract as unsupported -- another
// RPC endpoint may serve it fine -- and are rethrown so callers can fail
// over. Only contract-level outcomes (revert, empty/undecodable result)
// count as "not a chunked-storage contract".
const isTransportError = (err) => {
  // Decided on the error object first: an ABI decode failure of a contract
  // that is not a FlatDirectory is a contract-level outcome, and viem names
  // it "AbiDecoding*" with a message ("Data size of 4 bytes is too small for
  // given parameters.") that mentions neither "abi" nor "decode" -- judged by
  // text alone it looked like an endpoint failure, so an unsupported contract
  // was re-probed (and reported through onFlatDirectoryProbeError) on every
  // single request.
  if(isAbiError(err)) return false
  const msg = String(err?.message || err)
  if(/revert/i.test(msg)) return false
  // Text fallback for errors that do not come from viem
  if(/zero data|decode|abi|no data returned/i.test(msg)) return false
  return true
}

// A contract-reported chunk count drives the Content-Length/Content-Range
// declarations and the read loop bounds: an absurd value (garbage return from
// a non-storage contract, or a malicious one) must be rejected instead of
// being used to derive the file size.
const MAX_TOTAL_CHUNKS = 1000000
// Byte-wise comparison of two chunk payloads, used to tell an unchanged file
// from an overwritten one when a probe re-reads a chunk.
const bytesEqual = (a, b) => {
  if(!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) {
    return false
  }
  if(a.length !== b.length) {
    return false
  }
  for(let i = 0; i < a.length; i++) {
    if(a[i] !== b[i]) {
      return false
    }
  }
  return true
}

const validateTotalChunks = (rawValue) => {
  const totalChunks = Number(rawValue)
  if(!Number.isSafeInteger(totalChunks) || totalChunks > MAX_TOTAL_CHUNKS) {
    throw new Error("Invalid chunk count returned by the contract: " + String(rawValue) + " (must be an integer up to " + MAX_TOTAL_CHUNKS + ")")
  }
  return totalChunks
}

/**
 * Probe a contract for FlatDirectory-style chunked storage and, if the file
 * at `pathname` exists, return an HTTP-like response streaming the file
 * chunk by chunk.
 * @param bypassChunkCache true to skip reading the persistent chunk cache
 *   (hard refresh); fetched chunks are still written to it.
 * @param byteStart set by media element Range requests: 0 answers the whole
 *   file as 206 (with Content-Range) so the element sees a sized resource;
 *   a positive in-range offset is served 206 from that exact byte; an
 *   out-of-range start falls back to the plain 200 full stream. Downloads
 *   always stay sequential from byte 0; no seek fetching.
 * @param signal aborts the probe calls and, once aborted, the chunk reads of
 *   the returned stream. Establishing the response is the bounded stage: the
 *   caller (Client.fetchUrl) clears its deadline as soon as it has the stream,
 *   so this signal never fires while a body is being consumed -- it stops the
 *   work of a request that was abandoned before that point.
 * @returns null when the contract is not a flat directory or has no such file
 */
export const fetchFlatDirectoryFile = async (chainClient, contractAddress, pathname, bypassChunkCache = false, byteStart = null, signal = undefined) => {
  pruneShareState()
  const contractCacheKey = chainClient.chain().id + ':' + contractAddress.toLowerCase()
  if(unsupportedContractCache.has(contractCacheKey)) {
    return null
  }

  // EthStorage upload keys usually have no leading slash; try both forms.
  const keyCandidates = [...new Set([pathname.replace(/^\//, ''), pathname])]
    .filter(key => key.length > 0)

  // Becomes true once any probe-1 call returns a decodable result
  let interfaceSupported = false

  for(const key of keyCandidates) {
    const keyHex = stringToHex(key)
    const fileKey = contractCacheKey + ':' + keyHex

    let totalChunks = 0
    let firstChunkBytes = null
    // Total file size in bytes, reported as Content-Length so media elements
    // can play progressively (Chrome stalls on a stream of unknown length)
    let totalSize = 0
    let cachedMeta = fileMetaCache.get(fileKey)
    // Layout we are about to replace by re-probing. When a file is overwritten
    // with the same chunk count, the probe below only refreshes the first and
    // last chunk; every cached middle chunk from this layout must be dropped
    // or it would be mixed into the new content.
    let previousMeta = cachedMeta
    // A record too old to trust: the file may have been overwritten in place
    // (same chunk count), which every field of the record would hide. It is
    // kept only as a fallback for when the probe cannot reach any endpoint.
    let staleCachedMeta = null
    // The TTL is measured from the record's write time, so an entry in hand is
    // at most FILE_META_MEMORY_TTL_MS old.
    if(cachedMeta != null && (Date.now() - (cachedMeta.created || 0)) > FILE_META_MEMORY_TTL_MS) {
      // Keep the expired in-memory record as an outage fallback (mirroring the
      // IDB path below) instead of discarding it with no stale option.
      staleCachedMeta = cachedMeta
      fileMetaCache.delete(fileKey)
      cachedMeta = null
    }
    if(cachedMeta == null && !bypassChunkCache) {
      // Memory cache lost (MV3 service worker restart, or long idle in a
      // long-lived worker) -- try the persistent IDB cache before burning
      // the 3-RPC probe chain that drags trigger on every Range request.
      try {
        cachedMeta = await getCachedFileMeta(fileKey)
      }
      catch(err) {/** IDB miss or error: fall through to RPC probe */}
      if(cachedMeta != null) {
        if((Date.now() - (cachedMeta.created || 0)) > FILE_META_MEMORY_TTL_MS) {
          previousMeta = cachedMeta
          staleCachedMeta = cachedMeta
          cachedMeta = null
        }
        else {
          fileMetaCache.set(fileKey, cachedMeta)
        }
      }
    }
    if(bypassChunkCache && cachedMeta != null) {
      // Hard refresh: the on-chain layout may have changed even though the
      // cached record is still fresh, so force a re-probe and invalidate the
      // cached middle chunks from the current layout.
      previousMeta = cachedMeta
      if(staleCachedMeta == null) staleCachedMeta = cachedMeta
      cachedMeta = null
    }
    if(cachedMeta == null) {
      try {
        // Probe 1: the file must exist and report at least one chunk. Try the
        // batch variant first, then the single-file variant.
        let rawTotalChunks
        try {
          const res = (await chainClient.callContract({
            contractAddress, abi: flatDirectoryChunkAbi,
            functionName: 'getChunkCountsBatch', args: [[keyHex]],
          }, signal)).decodedResult
          interfaceSupported = true
          rawTotalChunks = res[0]
        }
        catch(err) {
          // Endpoint-level failure: rethrow, do not poison the contract cache
          if(isTransportError(err)) throw err
          try {
            const res = (await chainClient.callContract({
              contractAddress, abi: flatDirectoryChunkAbi,
              functionName: 'countChunks', args: [keyHex],
            }, signal)).decodedResult
            interfaceSupported = true
            rawTotalChunks = res
          }
          catch(err2) {
            if(isTransportError(err2)) throw err2
            continue
          }
        }
        totalChunks = validateTotalChunks(rawTotalChunks)
        if(totalChunks <= 0) continue

        // Probe 2: the first chunk must decode as (bytes, bool); this prevents
        // false positives from contracts whose fallback echoes arbitrary bytes
        let firstChunk
        try {
          firstChunk = (await chainClient.callContract({
            contractAddress, abi: flatDirectoryChunkAbi,
            functionName: 'readChunk', args: [keyHex, 0],
          }, signal)).decodedResult
          if(firstChunk[1] !== true) continue
        }
        catch(err) {
          if(isTransportError(err)) throw err
          continue
        }
        firstChunkBytes = hexToBytes(firstChunk[0])

        // Probe 3: the file size, straight from the contract. `size(bytes)`
        // returns (totalBytes, chunkCount) and the contract keeps the total as
        // an accumulator: every chunk write subtracts the length it replaces,
        // and truncate/remove subtract what they drop. It is therefore exact,
        // while "first chunk length x count + last chunk length" is NOT -- chunk
        // lengths vary by a few bytes (the uploader moves boundaries to dodge
        // the 0xEF prefix EIP-3541 forbids), and a body that ends even one byte
        // early makes FFmpeg report PIPELINE_ERROR_DECODE on the last packet:
        // "plays fine, then errors right at the end".
        let contractSize = null
        try {
          const rawSize = (await chainClient.callContract({
            contractAddress, abi: flatDirectoryChunkAbi,
            functionName: 'size', args: [keyHex],
          }, signal)).decodedResult
          const candidate = Number(rawSize)
          // A contract without size() answers through its fallback (the
          // "incorrect path" string, which decodes as an absurd integer), so
          // the value has to be plausible before it is trusted.
          if(Number.isSafeInteger(candidate) && candidate > 0
              && candidate >= Math.max(totalChunks, firstChunkBytes.length)
              && candidate <= totalChunks * MAX_CHUNK_BYTES_UPPER_BOUND) {
            contractSize = candidate
          }
        }
        catch(err) {
          if(isTransportError(err)) throw err
        }
        let lastChunkBytes = null
        if(contractSize != null) {
          totalSize = contractSize
        }
        else if(totalChunks == 1) {
          totalSize = firstChunkBytes.length
        }
        else {
          // Fallback for contracts that do not implement size(): the last
          // chunk's length completes the estimate. The bytes are shared with
          // the reader so the tail chunk is not fetched twice.
          let lastChunk
          try {
            lastChunk = (await chainClient.callContract({
              contractAddress, abi: flatDirectoryChunkAbi,
              functionName: 'readChunk', args: [keyHex, totalChunks - 1],
            }, signal)).decodedResult
            if(lastChunk[1] !== true) continue
          }
          catch(err) {
            if(isTransportError(err)) throw err
            continue
          }
          lastChunkBytes = hexToBytes(lastChunk[0])
          totalSize = firstChunkBytes.length * (totalChunks - 1) + lastChunkBytes.length
        }
        // The size feeds Content-Length/Content-Range: never let it leave the
        // safe integer range
        if(!Number.isSafeInteger(totalSize)) {
          throw new Error("Invalid total file size derived from the contract chunk data (" + totalSize + ")")
        }

        // Is this a new layout, or just the periodic re-probe of the same one?
        // The metadata record lives 60s, so a file that is actively being
        // played is re-probed about every minute; dropping the persistent
        // chunk prefix on every probe (the previous behaviour) threw away
        // everything already downloaded, and the next seek had to fetch it
        // from the chain again. The probe is compared against the record it
        // replaces instead: a changed chunk count, size or first chunk means
        // an overwrite.
        let layoutChanged = previousMeta != null && (
          previousMeta.totalChunks !== totalChunks
          || Math.abs((previousMeta.totalSize || 0) - totalSize) > TAIL_SIZE_TOLERANCE_BYTES
          || !bytesEqual(previousMeta.firstChunkBytes, firstChunkBytes))
        // The uploader rewrites only the chunks whose content changed, so an
        // overwrite that keeps the size and leaves the first and last chunk
        // intact would go unnoticed above. Sample one cached middle chunk to
        // catch it: equal bytes keep the cache, different bytes drop it, and a
        // missing/failed sample leaves the decision to the checks above.
        if(previousMeta != null && !layoutChanged && totalChunks > 2) {
          try {
            const middleChunkId = Math.floor(totalChunks / 2)
            const cachedMiddle = await getCachedChunks(fileKey + ':' + totalChunks, middleChunkId, middleChunkId + 1)
            const cachedMiddleBytes = cachedMiddle.get(middleChunkId)
            if(cachedMiddleBytes != null) {
              const middleChunk = (await chainClient.callContract({
                contractAddress, abi: flatDirectoryChunkAbi,
                functionName: 'readChunk', args: [keyHex, middleChunkId],
              }, signal)).decodedResult
              if(middleChunk[1] === true && !bytesEqual(cachedMiddleBytes, hexToBytes(middleChunk[0]))) {
                layoutChanged = true
              }
            }
          }
          catch(err) {
            // A failed sample must not drop a usable cache: keep it, the
            // layout checks above already passed.
          }
        }
        if(layoutChanged) {
          fileShareState.delete(fileKey)
          deleteCachedChunkPrefix(fileKey + ':' + previousMeta.totalChunks).catch(() => {})
        }
        // Share the first and last chunk with the reader and the persistent
        // cache, so serving a playhead drag into them never re-fetches them.
        getShareState(fileKey, totalChunks).loaded.set(0, firstChunkBytes)
        putCachedChunks(fileKey + ':' + totalChunks, 0, [firstChunkBytes]).catch(() => {})
        if(lastChunkBytes != null) {
          getShareState(fileKey, totalChunks).loaded.set(totalChunks - 1, lastChunkBytes)
        }

        cachedMeta = rememberFileMeta(fileKey, { totalChunks, firstChunkBytes, totalSize })
      }
      catch(probeErr) {
        // An endpoint outage must not make an already-probed file unreadable:
        // serve the last known layout from the persistent cache. Only a real
        // transport failure (every endpoint failed, see RPCsError) qualifies;
        // a contract-level outcome still falls through to the normal flow.
        const isEndpointOutage = Array.isArray(probeErr?.rpcUrlsErrors) && probeErr.rpcUrlsErrors.length > 0 &&
          isTransportError(probeErr)
        if(staleCachedMeta == null || !isEndpointOutage) {
          throw probeErr
        }
        cachedMeta = staleCachedMeta
      }
    }
    if(cachedMeta == null) {
      // This key candidate has no file on this contract: try the next form
      continue
    }
    interfaceSupported = true
    totalChunks = cachedMeta.totalChunks
    firstChunkBytes = cachedMeta.firstChunkBytes
    totalSize = cachedMeta.totalSize

    // Same content type derivation as manual mode: text/html by default,
    // overridden by the mime type of the path extension. Content-Length is
    // always set: media elements stall without a known total size.
    const httpHeaders = {
      'Content-Type': 'text/html',
      'Content-Length': String(totalSize),
    }
    // Only a real extension of the last path segment counts: mime.getType()
    // strips everything up to the last dot OR slash, so a plain segment like
    // "/json" or "/png" would be read as an extension and served with that
    // type instead of text/html.
    const lastPathSegment = pathname.split('/').pop()
    const lastPathExtensionIndex = lastPathSegment.lastIndexOf('.')
    if(lastPathExtensionIndex != -1 && lastPathExtensionIndex < lastPathSegment.length - 1) {
      const mimeType = mime.getType(lastPathSegment.substring(lastPathExtensionIndex + 1))
      if(mimeType != null) {
        httpHeaders['Content-Type'] = mimeType
      }
    }

    // Pull-driven stream: chunks are fetched only as the consumer drains the
    // queue (32-chunk backpressure window), so a cancelled or slow consumer
    // stops the RPC reads instead of the stream racing through the file in
    // the background. This is a plain stream, not a type:"bytes" one:
    // nothing here uses BYOB readers, and Chrome service workers fail to
    // deliver respondWith() byte-stream bodies (200 with a 0-byte body),
    // which broke every binary subresource.
    // Serving start point for media element Range requests. Any in-range
    // byteStart (including 0, Chrome's "bytes=0-" probe) is answered with a
    // sized 206; out-of-range starts fall back to the plain 200 full stream
    // (see as206 below). No seek fetching ever happens: the stream below
    // always pulls chunks from 0 in file order, silently draining the bytes
    // before rangeStart into the shared caches, so the download direction
    // never changes (0 -> EOF) and a seek costs no extra RPC beyond the
    // regular sequential read.
    // Content-Range and Content-Length MUST match the byteStart that Chrome
    // actually requested -- it validates the Range response and drops the
    // whole request if the start offset does not line up. The body must
    // start emitting at the real rangeStart too; see drainedBytes below.
    // Known per-chunk byte size, used to keep a batch response under the
    // response byte budget. Chunks are near-uniform (totalSize / totalChunks);
    // the first chunk is a floor for single-chunk files.
    const chunkBytesEstimate = totalChunks > 0
      ? Math.max(firstChunkBytes != null ? firstChunkBytes.length : 0, Math.ceil(totalSize / totalChunks))
      : 0
    // Records a chunk's real length in the shared per-file state and extends
    // the contiguous known prefix. Every chunk that passes through this reader
    // is recorded, including the ones drained in front of a range start, so the
    // mapping only ever grows.
    const fileState = getShareState(fileKey, totalChunks)
    const noteChunkLength = (chunkId, byteLength) => {
      if(byteLength == null || fileState.lengths.has(chunkId)) {
        return
      }
      fileState.lengths.set(chunkId, byteLength)
      while(fileState.lengths.has(fileState.prefixChunks)) {
        fileState.prefixBytes += fileState.lengths.get(fileState.prefixChunks)
        fileState.prefixChunks++
      }
    }
    if(firstChunkBytes != null) {
      noteChunkLength(0, firstChunkBytes.length)
    }
    const { readChunk: readChunkBatched, shrinkBatchWindow } = makeChunkReader(chainClient, contractAddress, keyHex, totalChunks, fileKey, fileKey + ':' + totalChunks, bypassChunkCache, chunkBytesEstimate, noteChunkLength, signal)
    const rangeStart = (byteStart != null && byteStart > 0 && byteStart < totalSize) ? byteStart : 0
    // 206 ONLY for in-range starts. A start at or beyond the file size is an
    // unsatisfiable range: fall back to the plain 200 full stream (with its
    // exact Content-Length) instead of a 416. A 416 carrying the stale
    // Content-Length while delivering an empty body is a self-contradictory
    // response that Chrome's media stack treats as a protocol failure,
    // reloading the resource and wiping the buffer -- which then makes even
    // backward drags into already-buffered regions need the network path.
    // Downloads always stay sequential 0 -> EOF. The ReadableStream below
    // silently pulls the chunks before rangeStart into the shared caches
    // and only starts enqueueing bytes from rangeStart onward.
    const as206 = byteStart != null && byteStart < totalSize
    // A chunk-read failure (RPC rate limit, transport error) would error the
    // body stream, which Chrome's media stack surfaces as a network error --
    // visibly reloading the resource. Retry a bounded number of times with a
    // short backoff before giving up; re-entering the reader is cheap because
    // chunks already fetched by a concurrent reader are served from the
    // shared loaded map. Genuinely missing chunks ("Failed to read chunk")
    // are permanent and fail fast without retrying.
    const readChunkWithRetry = async (chunkId) => {
      let lastErr = null
      // A rate-limited endpoint gets more attempts than a plain transport
      // hiccup: 429 is temporary by definition, and giving up turns it into a
      // broken byte stream.
      let maxAttempts = 3
      let delayMs = 0
      for(let attempt = 0; attempt < maxAttempts; attempt++) {
        if(delayMs > 0) {
          await sleepMs(delayMs)
          delayMs = 0
        }
        try {
          return await readChunkBatched(chunkId)
        }
        catch(err) {
          if(err != null && typeof err.message == 'string' && err.message.startsWith("Failed to read chunk ")) {
            throw err
          }
          // An aborted request must not be retried: every further attempt is a
          // call the caller is no longer waiting for, and the retry loop would
          // re-issue up to maxAttempts of them.
          if(signal != null && signal.aborted) {
            throw err
          }
          // An oversized response is retryable, but only after the shared
          // window has been rolled back: retrying with the same window would
          // resend the very request that was just rejected.
          if(isBatchTooLargeError(err)) {
            shrinkBatchWindow()
          }
          if(isRateLimitError(err)) {
            maxAttempts = Math.max(maxAttempts, 6)
            // Exponential backoff with jitter, never shorter than what the
            // endpoint asked for. Capped so a dead endpoint fails the read in
            // ~10s instead of stalling the stream indefinitely. The same
            // interval is published to the shared state so concurrent readers
            // and prefetches hold back too.
            const backoffMs = Math.min(4000, 400 * Math.pow(2, attempt)) + Math.floor(Math.random() * 200)
            delayMs = Math.max(rateLimitRetryAfterMs(err), backoffMs)
            fileState.rateLimitedUntil = Math.max(fileState.rateLimitedUntil, Date.now() + delayMs)
          }
          else {
            delayMs = 500 * (attempt + 1)
          }
          lastErr = err
        }
      }
      throw lastErr
    }
    let canceled = false
    // Number of bytes this response advertises through Content-Length. The
    // total size is derived from the first and last chunk because middle
    // chunks may be grown or shrunk by a few bytes (the uploader moves a chunk
    // boundary when its payload would start with 0xEF), so the real byte count
    // can differ slightly from the declared one. A body that misses only those
    // few trailing bytes is padded, since a body disagreeing with its own
    // Content-Length is rejected by Chrome (ERR_CONTENT_LENGTH_MISMATCH).
    const declaredBodyLength = as206 ? totalSize - rangeStart : totalSize
    // Largest gap that is still explained by the per-chunk boundary moves
    // above. A bigger gap means the declared size no longer describes the
    // on-chain data (stale metadata, overwritten file): padding it would serve
    // fabricated zero bytes, so the response fails instead.
    const MAX_BODY_PADDING_BYTES = TAIL_SIZE_TOLERANCE_BYTES
    let servedBytes = 0
    // Real bytes read beyond the declared Content-Length (real > declared).
    // A small excess is explained by the per-chunk boundary moves (the size
    // estimate at probe time assumes middle chunks match the first one's
    // length); a larger one means the cached metadata is stale.
    let overflowBytes = 0
    // Stream advances strictly in file order, but it no longer has to START at
    // chunk 0: how much of the front is consumed (pulled but never enqueued)
    // before bytes are handed to Chrome is either zero for byteStart==0, or
    // exactly rangeStart bytes for a seek request.
    // Real byte count of the chunks drained so far. Chunks are NOT uniformly
    // sized: the uploader grows one by a byte when its payload would start
    // with 0xEF (EIP-3541), so dividing rangeStart by the first chunk's length
    // lands one byte short per moved boundary -- the body's first byte then
    // drifts from the Content-Range start, FFmpeg's demuxer feeds garbage
    // packets to the decoder (PIPELINE_ERROR_DECODE) and the video restarts.
    // The seek resolution below therefore walks the REAL accumulated lengths
    // when they are known, and only falls back to reading forward from the
    // first unknown chunk when they are not. Reading from chunk 0 every time
    // (the previous behaviour) made each seek re-read, and on a cold chunk
    // cache re-download, the whole prefix in front of the target.
    let startChunkId = 0
    let drainedBytes = 0
    if(rangeStart > 0) {
      if(fileState.prefixBytes > rangeStart) {
        // The whole prefix up to the target is known: find the containing
        // chunk by walking those lengths, with no reads at all. This is the
        // common case for a backward seek, and for a forward seek into data
        // that was already played through.
        let chunkId = 0
        while(chunkId < fileState.prefixChunks && drainedBytes + fileState.lengths.get(chunkId) <= rangeStart) {
          drainedBytes += fileState.lengths.get(chunkId)
          chunkId++
        }
        startChunkId = chunkId
      }
      else if(fileState.prefixChunks > 0) {
        // The prefix is known but ends before the requested byte: keep what was
        // already read and continue from the first unknown chunk. The chunks
        // before it are not re-requested.
        startChunkId = fileState.prefixChunks
        drainedBytes = fileState.prefixBytes
      }
    }
    let nextChunkId = startChunkId
    // Becomes true once the chunk containing rangeStart has been served.
    // Every later chunk is enqueued whole: the drain/cut logic below must
    // run only for the preamble and the very first served chunk (without
    // this gate the cut would be re-applied to every subsequent chunk, and
    // a short final chunk could be mistaken for preamble).
    let serving = false
    // Closes the size gap at the end of the body. Only the few bytes the
    // per-chunk boundary moves can explain are padded; a larger gap means the
    // declared length no longer matches the on-chain data, and served bytes
    // must not be fabricated.
    const padBodyToDeclaredLength = (controller) => {
      const missing = declaredBodyLength - servedBytes
      if(missing <= 0) {
        return
      }
      if(missing > MAX_BODY_PADDING_BYTES) {
        throw new Error("FlatDirectory file is " + missing + " bytes shorter than its declared Content-Length of " + declaredBodyLength + "; the cached metadata is stale")
      }
      controller.enqueue(new Uint8Array(missing))
      servedBytes = declaredBodyLength
    }
    const output = new ReadableStream({
      async pull(controller) {
        if(canceled) return
        try {
          // Consume the chunks before the requested range start within THIS
          // single pull call, without enqueueing. Returning from pull having
          // neither enqueued nor closed makes the ReadableStream stop
          // re-pulling (the internal [[pullAgain]] flag is never set), which
          // froze the whole stream and stopped all further chunk requests
          // after a seek -- so the preamble must be drained by an inner loop
          // that keeps pull making progress until it hands Chrome a byte or
          // closes. Chunk 0 comes from the probe, no RPC.
          while(nextChunkId < totalChunks) {
            let chunkBytes
            if(nextChunkId == 0 && firstChunkBytes != null) {
              chunkBytes = firstChunkBytes
            }
            else {
              chunkBytes = await readChunkWithRetry(nextChunkId)
            }
            if(canceled) return
            noteChunkLength(nextChunkId, chunkBytes.length)
            if(!serving) {
              // A chunk ending at or before rangeStart belongs to the
              // preamble: drained into the shared caches, never enqueued.
              if(drainedBytes + chunkBytes.length <= rangeStart) {
                drainedBytes += chunkBytes.length
                nextChunkId++
                continue
              }
              // rangeStart falls inside this chunk: cut it at the exact byte
              // offset so the body's first byte is Chrome's requested start.
              serving = true
              const offset = rangeStart - drainedBytes
              if(offset > 0) {
                chunkBytes = chunkBytes.subarray(offset)
              }
            }
            nextChunkId++
            if(chunkBytes.length > 0 && servedBytes < declaredBodyLength) {
              const room = declaredBodyLength - servedBytes
              if(chunkBytes.length > room) {
                // The declared Content-Length is already reached inside this
                // chunk: the remainder, and every later chunk, is tail data
                // beyond what the metadata advertised (real > declared).
                overflowBytes += chunkBytes.length - room
                chunkBytes = chunkBytes.subarray(0, room)
              }
              if(chunkBytes.length > 0) {
                servedBytes += chunkBytes.length
                controller.enqueue(chunkBytes)
              }
            }
            else if(chunkBytes.length > 0) {
              // Already at the declared length: this whole chunk is overflow.
              overflowBytes += chunkBytes.length
            }
            // If the declared length is fully served, any remaining chunks are
            // tail bytes beyond the advertised Content-Length. A pull that
            // neither enqueues nor closes freezes the stream (Chrome stops
            // re-pulling), so terminate here instead of silently stalling.
            // Measure the overflow by draining the unread chunks (they land in
            // the shared cache, so a corrected re-request is free), then either
            // close (within the per-chunk boundary-move tolerance) or fail
            // (stale metadata: the declared size no longer matches the chain).
            if(servedBytes >= declaredBodyLength) {
              while(nextChunkId < totalChunks) {
                if(canceled) return
                const tail = await readChunkWithRetry(nextChunkId)
                noteChunkLength(nextChunkId, tail.length)
                overflowBytes += tail.length
                nextChunkId++
              }
              if(overflowBytes > MAX_BODY_PADDING_BYTES) {
                throw new Error("FlatDirectory file is " + overflowBytes + " bytes longer than its declared Content-Length of " + declaredBodyLength + "; the cached metadata is stale")
              }
              padBodyToDeclaredLength(controller)
              controller.close()
              return
            }
            if(nextChunkId >= totalChunks) {
              // The last chunk was shorter than the estimate assumed: pad the
              // few bytes it can account for so the body still matches the
              // Content-Length header.
              padBodyToDeclaredLength(controller)
              controller.close()
            }
            return
          }
          // No chunk left to serve (empty file, or a range start inside the
          // declared size estimate's tail): same gap handling as above.
          padBodyToDeclaredLength(controller)
          controller.close()
        }
        catch(err) {
          if(!canceled) {
            controller.error(err)
          }
        }
      },
      cancel() {
        canceled = true
      }
    }, {highWaterMark: 32})

    // Media elements need the total size up front; every Range request gets
    // 206 with Content-Range matching the client's requested start.
    let httpCode = 200
    if(as206) {
      httpCode = 206
      httpHeaders['Content-Range'] = 'bytes ' + rangeStart + '-' + (totalSize - 1) + '/' + totalSize
      httpHeaders['Content-Length'] = String(totalSize - rangeStart)
    }
    return { httpCode, httpHeaders, output, chunkCount: totalChunks }
  }

  if(interfaceSupported == false) {
    if(unsupportedContractCache.size >= UNSUPPORTED_CONTRACT_CACHE_MAX_SIZE) {
      unsupportedContractCache.delete(unsupportedContractCache.values().next().value)
    }
    unsupportedContractCache.add(contractCacheKey)
  }

  return null
}
