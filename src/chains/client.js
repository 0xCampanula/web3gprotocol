import fetch from 'cross-fetch'
import { encodeFunctionData, decodeFunctionResult } from 'viem'

// Marks an error as "the response body was larger than what this client
// accepts". The flag is carried over to the aggregated RPCsError so a batch
// caller can retrench its request window instead of failing an entire file
// because of one oversized response.
const tooLargeError = (message) => {
  const err = new Error(message)
  err.isResponseTooLarge = true
  return err
}

/**
 * True when `err` is (or wraps) an ABI encoding/decoding failure. viem names
 * those errors "AbiDecoding*"/"AbiEncoding*" and its data-size error text
 * ("Data size of 4 bytes is too small for given parameters.") mentions neither
 * "abi" nor "decode", so a message-only test misses them. Such a failure is a
 * contract-level outcome (the call answered, but with data this interface
 * cannot decode), never an endpoint-level one.
 */
const isAbiError = (err) => {
  const matches = (candidate) => {
    if(candidate == null) {
      return false
    }
    const name = candidate.name
    if(typeof name == 'string' && name.startsWith('Abi')) {
      return true
    }
    return typeof candidate.message == 'string' && /data size of \d+ bytes is too small/i.test(candidate.message)
  }
  if(matches(err)) {
    return true
  }
  // viem wraps the root cause in a chain of errors; walk it when available
  if(typeof err?.walk == 'function') {
    let found = false
    try {
      err.walk((candidate) => {
        if(matches(candidate)) {
          found = true
          return candidate
        }
        return undefined
      })
    }
    catch(walkErr) {/** walking is diagnostic only: keep the outer verdict */}
    return found
  }
  return false
}

/**
 * True when an aggregated RPC failure shows that the CONTRACT (not the
 * transport) refused the call: it reverted, has no such method, or answered
 * with data this interface cannot decode.
 *
 * The two callers need opposite strictness, and the difference matters when
 * endpoints disagree (one rate-limited, the others reverted):
 * - mode detection passes `false`: ONE endpoint that reached the contract
 *   already characterises it ("this contract has no resolveMode()"), so the
 *   request must degrade to auto mode instead of failing.
 * - name resolution passes `true`: concluding "this name has no contentcontract
 *   record" while another endpoint merely timed out would hide an outage and
 *   report a wrong answer, so every endpoint has to have said it.
 *
 * Judged on the error object first: an ABI decode failure of a contract that
 * is not a FlatDirectory/ENS resolver is a contract-level outcome, and viem's
 * data-size message mentions neither "abi" nor "decode", so a text-only test
 * classified it backwards and re-probed the contract on every request.
 */
const isContractLevelFailure = (err, requireAllEndpoints = false) => {
	if(isAbiError(err)) {
		return true
	}
	const errorTexts = (Array.isArray(err?.rpcUrlsErrors) && err.rpcUrlsErrors.length > 0)
		? err.rpcUrlsErrors.map(text => String(text))
		: [String(err?.message || err)]
	const contractLevelRegex = /revert|no data returned|zero data|decode|abi|not supported|does not exist/i
	const verdicts = errorTexts.map(text => contractLevelRegex.test(text))
	return requireAllEndpoints ? verdicts.every(Boolean) : verdicts.some(Boolean)
}

/**
 * Handle the instances of Chain clients
 */
class ChainClientProvider {
  #chainList = []
  #chainClients = {}
  #opts = {}

  constructor(chainList, opts) {
    this.#chainList = chainList
    this.#opts = {...{
      // Enum, possibilities are
      // - fallback: One is tried after the other
      // - parallel : All RPCs are called in parralel, the first to answer is used
      multipleRpcMode: 'fallback'
    }, ...opts}
  }

  getChainClient(chainId) {
    if(this.#chainClients['' + chainId] === undefined) {
      const chain = Object.values(this.#chainList).find(chain => chain.id == chainId)
      if(chain == undefined) {
        throw new Error("Chain not found for id " + chainId)
      }

      this.#chainClients['' + chainId] = new ChainClient(chain, {
        multipleRpcMode: this.#opts.multipleRpcMode
      })
    }

    return this.#chainClients['' + chainId]
  }
}

/**
 * A chain client for RPC calls, handling fallback.
 */
class ChainClient {
  #chain = null
  #opts = {}
  #rpcCallCounters = {}

  constructor(chain, opts) {
    this.#chain = chain
    this.#opts = {...{
      // Enum, possibilities are
      // - fallback: One is tried after the other
      // - parallel : All RPCs are called in parralel, the first to answer is used
      multipleRpcMode: 'fallback'
    }, ...opts}
  }

  /**
   * Call a contract, with fallback support.
   * In case of success or failure, it will return which RPC was called, 
   * and for each, the error if any.
   */
  async callContract(args, signal = undefined) {
    const calldata = encodeFunctionData({
      abi: args.abi,
      functionName: args.functionName,
      args: args.args,
    })

    const callResult = await this.call({
      to: args.contractAddress,
      data: calldata
    }, signal)

    const decodedResult = decodeFunctionResult({abi: args.abi, functionName: args.functionName, data: callResult.data})

    return {
      calldata,
      callResult,
      decodedResult,
    }
  }

  /**
   * Make a eth_call, using fallback or parralel mode.
   * Args are from the eth_call json call:
   * https://ethereum.org/en/developers/docs/apis/json-rpc/
   * Return the call result as well as the RPC used and the errors
   * from failed RPCs.
   * @param signal optional AbortSignal (e.g. the caller's response deadline):
   *   aborting it aborts the in-flight endpoint request instead of letting it
   *   keep running against the remaining endpoints.
   */
  async call(args, signal = undefined) {
     // Copy RPC URLs, so an external mutation of chain.rpcUrls cannot
     // affect the iteration in progress
    let rpcUrls = [...this.#chain.rpcUrls]
    let rpcUrlUsedIndex;
    let rpcUrlsErrors = [];
    // Same failures as rpcUrlsErrors, kept as error objects: the aggregated
    // error needs their typed markers (httpStatus, isResponseTooLarge), which
    // the textual form loses.
    let rpcErrorObjects = [];
    let output = null;

    // No endpoint to try: fail with an explicit message instead of a
    // "undefined" error detail
    if(rpcUrls.length == 0) {
      throw new Error("No RPC configured for chain " + this.#chain.id)
    }

    // Fallback mode: One after the other
    if(this.#opts.multipleRpcMode == 'fallback') {
      for(rpcUrlUsedIndex = 0; rpcUrlUsedIndex < rpcUrls.length; rpcUrlUsedIndex++) {
        // A response deadline (or cancellation) fired: do not burn RPCs
        // against the remaining endpoints once the caller has stopped waiting.
        if(signal != null && signal.aborted) {
          throw signal.reason ?? new Error("Request aborted")
        }
        let rpcUrl = rpcUrls[rpcUrlUsedIndex]

        try {
          output = await this.#rpcCall(rpcUrl, args, signal)
          break;
        }
        catch(err) {
          // We log the error
          rpcUrlsErrors.push(err.toString())
          rpcErrorObjects.push(err)
          // Aborted by the caller: stop trying further endpoints
          if(signal != null && signal.aborted) {
            throw signal.reason ?? new Error("Request aborted")
          }
          // Then We try the next RPC
        }
      }

      // All RPCs calls failed? 
      if(rpcUrlUsedIndex == rpcUrls.length) {
        // Throw an error with the individual RPC errors
        throw new RPCsError("All RPC providers failed the request. " + this.#describeRpcErrors(rpcUrls, rpcUrlsErrors), rpcUrls, rpcUrlsErrors, rpcErrorObjects)
      }
    }
    // Parralel mode: The first to answer is used
    else if(this.#opts.multipleRpcMode == 'parallel') {
      let promises = []

      for(let i = 0; i < rpcUrls.length; i++) {
        promises.push(new Promise((resolve, reject) => {
          (async () => {
            let rpcIndex = i
            let rpcUrl = rpcUrls[rpcIndex]

            try {
              let output = await this.#rpcCall(rpcUrl, args, signal)
              return resolve({rpcUrlUsedIndex: rpcIndex, output: output});
            }
            catch(err) {
              // Same element type as fallback mode: error strings
              rpcUrlsErrors[rpcIndex] = err.toString()
              rpcErrorObjects[rpcIndex] = err
              return reject(err)
            }
          })()
        }))
      }

      let result
      try {
        // Use the result of the first successful RPC call
        result = await Promise.any(promises)
      }
      catch(err) {
        if(signal != null && signal.aborted) {
          throw signal.reason ?? new Error("Request aborted")
        }
        throw new RPCsError("All RPC providers failed the request. " + this.#describeRpcErrors(rpcUrls, rpcUrlsErrors), rpcUrls, rpcUrlsErrors, rpcErrorObjects)
      }
      output = result.output
      rpcUrlUsedIndex = result.rpcUrlUsedIndex
    }
    
    return {data: output, rpcUrls, rpcUrlUsedIndex, rpcUrlsErrors}
  }

  /**
   * Call several contract methods in one JSON-RPC batch request (one HTTP
   * round trip for N eth_calls). Unlike a multicall contract, each sub-call
   * keeps its own gas accounting, so batching works for large return data.
   * Returns an array aligned with batchArgs of {decodedResult} or {error}.
   * Throws only on transport-level failure (all RPCs down, malformed batch
   * response); callers are expected to fall back to individual calls then.
   */
  async callContractBatch(batchArgs, signal = undefined) {
    const calls = batchArgs.map(args => ({
      to: args.contractAddress,
      data: encodeFunctionData({abi: args.abi, functionName: args.functionName, args: args.args}),
    }))
    const rawResults = await this.callBatch(calls, signal)
    return rawResults.map((raw, i) => {
      if(raw.error != null) {
        return {error: raw.error}
      }
      try {
        return {decodedResult: decodeFunctionResult({abi: batchArgs[i].abi, functionName: batchArgs[i].functionName, data: raw.result})}
      }
      catch(err) {
        return {error: err}
      }
    })
  }

  /**
   * Batched eth_call with fallback over the configured RPC URLs.
   * Returns an array aligned with `calls` of {result} or {error: Error}.
   * Throws RPCsError when every endpoint fails at transport level.
   */
  async callBatch(calls, signal = undefined) {
    // Copy RPC URLs, so an external mutation of chain.rpcUrls cannot
    // affect the iteration in progress
    const rpcUrls = [...this.#chain.rpcUrls]
    const rpcUrlsErrors = []
    const rpcErrorObjects = []
    if(rpcUrls.length == 0) {
      throw new Error("No RPC configured for chain " + this.#chain.id)
    }
    for(let rpcUrlUsedIndex = 0; rpcUrlUsedIndex < rpcUrls.length; rpcUrlUsedIndex++) {
      // Same rule as call(): once the caller has stopped waiting (response
      // deadline, cancellation), the remaining endpoints must not be burned --
      // each of them may hold the request for its full timeout, so a batch
      // issued against N endpoints after the deadline would keep the worker
      // busy (and their rate limits consumed) for N x 30s.
      if(signal != null && signal.aborted) {
        throw signal.reason ?? new Error("Request aborted")
      }
      try {
        return await this.#rpcBatchCall(rpcUrls[rpcUrlUsedIndex], calls, signal)
      }
      catch(err) {
        rpcUrlsErrors.push(err.toString())
        rpcErrorObjects.push(err)
        // Aborted by the caller: stop trying further endpoints
        if(signal != null && signal.aborted) {
          throw signal.reason ?? new Error("Request aborted")
        }
      }
    }
    throw new RPCsError("All RPC providers failed the request. " + this.#describeRpcErrors(rpcUrls, rpcUrlsErrors), rpcUrls, rpcUrlsErrors, rpcErrorObjects)
  }

  /**
   * Human readable list of the failed calls, so the error carries every
   * endpoint failure instead of only the first one (or "undefined" when the
   * list is empty).
   */
  #describeRpcErrors(rpcUrls, rpcUrlsErrors) {
    let parts = []
    for(let i = 0; i < rpcUrlsErrors.length; i++) {
      if(rpcUrlsErrors[i] == null) {
        continue
      }
      parts.push((rpcUrls[i] !== undefined ? rpcUrls[i] : "unknown RPC") + ": " + rpcUrlsErrors[i])
    }
    return (parts.length > 0 ? parts.join("; ") : "no error details available")
  }

  async #rpcBatchCall(rpcUrl, calls, signal = undefined) {
    const postData = calls.map(callArgs => {
      if(this.#rpcCallCounters[rpcUrl] === undefined) {
        this.#rpcCallCounters[rpcUrl] = 0;
      }
      this.#rpcCallCounters[rpcUrl]++;
      return {
        jsonrpc: "2.0",
        id: this.#rpcCallCounters[rpcUrl],
        method: "eth_call",
        params: [callArgs, "latest"]
      };
    })

    const json = await this.#rpcPost(rpcUrl, postData, signal)
    if(!Array.isArray(json) || json.length != postData.length) {
      throw new Error("RPC returned a malformed batch response");
    }
    // Sub-responses may arrive out of order; realign by request id.
    const byId = new Map(json.map(r => [r.id, r]));
    return postData.map(req => {
      const r = byId.get(req.id);
      if(r == null) {
        throw new Error("RPC batch response is missing a sub-response");
      }
      if(r.error) {
        return {error: new Error("RPC error" + (r.error.code !== undefined ? " " + r.error.code : "") + ": " + (r.error.message || JSON.stringify(r.error)))};
      }
      if(r.result === undefined) {
        return {error: new Error("No data returned")};
      }
      return {result: r.result};
    })
  }

  async #rpcPost(rpcUrl, postData, signal = undefined) {
    // A hung RPC endpoint must not stall the whole request: abort after a
    // timeout so fallback/parallel modes can proceed with other endpoints.
    const RPC_CALL_TIMEOUT_MS = 30000;
    // A compromised or buggy endpoint must not exhaust memory with a huge
    // response body; cap the accepted size (batched calls stay well below).
    const MAX_RPC_RESPONSE_BYTES = 10 * 1024 * 1024;
    const abortController = new AbortController();
    const timeoutId = setTimeout(() => abortController.abort(), RPC_CALL_TIMEOUT_MS);
    // The caller's signal (the response deadline of Client.fetchUrl) must stop
    // this exchange too, otherwise an abandoned request keeps burning the
    // remaining endpoints. Merged with the local timeout: whichever fires
    // first aborts the fetch and the body read below.
    const requestSignal = (signal != null && typeof AbortSignal.any === 'function')
      ? AbortSignal.any([abortController.signal, signal])
      : abortController.signal

    // The timeout (and the abort signal) must cover the whole exchange, body
    // reading included: an endpoint that sends the headers and then stalls
    // the body would otherwise hang forever. The timer is therefore cleared
    // only once the body has been read.
    try {
      const response = await fetch(rpcUrl, {
        method: 'POST',
        // text/plain keeps the request a CORS "simple request": no OPTIONS
        // preflight round trip before every call. JSON-RPC servers parse the
        // body and do not care about this header.
        headers: {
          'Content-Type': 'text/plain'
        },
        body: JSON.stringify(postData),
        signal: requestSignal
      })

      if(response.status != 200) {
        // Carry the HTTP status on the error: callers must be able to tell a
        // body-limit rejection (413) from anything else. Matching on the
        // message text alone is unreliable (an RPC URL may itself contain
        // ":413", and other errors may quote it).
        const httpErr = new Error("RPC returned an error HTTP code: " + response.status)
        httpErr.httpStatus = response.status
        // Rate limiters (429) usually say how long to wait before retrying, as
        // seconds or as an HTTP date. Kept in milliseconds so the retry loop
        // below can honour it instead of guessing a delay.
        const retryAfter = response.headers.get('retry-after')
        if(retryAfter != null) {
          const retryAfterSeconds = Number(retryAfter)
          if(Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0) {
            httpErr.retryAfterMs = Math.round(retryAfterSeconds * 1000)
          }
          else {
            const retryAfterDate = Date.parse(retryAfter)
            if(Number.isFinite(retryAfterDate)) {
              httpErr.retryAfterMs = Math.max(0, retryAfterDate - Date.now())
            }
          }
        }
        throw httpErr
      }

      // Read the body with a size cap
      const contentLength = response.headers.get('content-length');
      if(contentLength && parseInt(contentLength) > MAX_RPC_RESPONSE_BYTES) {
        throw tooLargeError("RPC response too large: content-length " + contentLength + " exceeds the limit of " + MAX_RPC_RESPONSE_BYTES + " bytes")
      }
      let bodyText;
      if(response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const bodyChunks = [];
        let totalBytes = 0;
        while(true) {
          const {done, value} = await reader.read();
          if(done) break;
          totalBytes += value.length;
          if(totalBytes > MAX_RPC_RESPONSE_BYTES) {
            await reader.cancel();
            throw tooLargeError("RPC response too large: exceeds the limit of " + MAX_RPC_RESPONSE_BYTES + " bytes")
          }
          bodyChunks.push(value);
        }
        const mergedBody = new Uint8Array(totalBytes);
        let mergeOffset = 0;
        for(const bodyChunk of bodyChunks) {
          mergedBody.set(bodyChunk, mergeOffset);
          mergeOffset += bodyChunk.length;
        }
        bodyText = new TextDecoder().decode(mergedBody);
      }
      else {
        bodyText = await response.text();
        if(bodyText.length > MAX_RPC_RESPONSE_BYTES) {
          throw tooLargeError("RPC response too large: exceeds the limit of " + MAX_RPC_RESPONSE_BYTES + " bytes")
        }
      }

      return JSON.parse(bodyText);
    }
    catch(err) {
      // A stalled body read surfaces as an AbortError from the reader: report
      // it as the same timeout error as a stalled header phase
      if(err && err.name === 'AbortError') {
        // Aborted by the caller (response deadline): keep its reason instead
        // of misreporting it as an endpoint timeout
        if(signal != null && signal.aborted) {
          throw (signal.reason instanceof Error ? signal.reason : err);
        }
        throw new Error("RPC request timed out after " + RPC_CALL_TIMEOUT_MS + "ms");
      }
      throw err;
    }
    finally {
      clearTimeout(timeoutId);
    }
  }

  async #rpcCall(rpcUrl, args, signal = undefined) {
    if(this.#rpcCallCounters[rpcUrl] === undefined) {
      this.#rpcCallCounters[rpcUrl] = 0;
    }
    this.#rpcCallCounters[rpcUrl]++;

    const postData = {
      jsonrpc: "2.0",
      id: this.#rpcCallCounters[rpcUrl],
      method: "eth_call",
      params:[
        args,
        "latest"
      ]
    }

    const json = await this.#rpcPost(rpcUrl, postData, signal)

    // A contract revert (or any JSON-RPC error) carries its reason in
    // json.error; surface it instead of masking it as a missing result.
    if(json.error) {
      throw new Error("RPC error" + (json.error.code !== undefined ? " " + json.error.code : "") + ": " + (json.error.message || JSON.stringify(json.error)));
    }

    if(json.result === undefined) {
      throw new Error("No data returned");
    }

    // Note: an empty result ("0x") is a valid response (e.g. calls returning
    // nothing, calls to EOAs) and is returned as-is.
    return json.result;
  }

  chain() {
    return this.#chain
  }
}

class RPCsError extends Error {
  constructor(message = "", rpcUrls, rpcUrlsErrors, rpcErrorObjects = []) {
    super(message);
    this.rpcUrls = rpcUrls;
    this.rpcUrlsErrors = rpcUrlsErrors;
    // Typed markers of the individual failures, so batch callers can retrench
    // instead of parsing the aggregated message: a 413 (or a locally rejected
    // oversized body) on every endpoint means the request itself is too big.
    const errs = rpcErrorObjects.filter(err => err != null)
    if(errs.length > 0 && errs.every(err => err.httpStatus === 413)) {
      this.httpStatus = 413
    }
    if(errs.length > 0 && errs.every(err => err.isResponseTooLarge === true)) {
      this.isResponseTooLarge = true
    }
    // Every endpoint rate-limited: a transient condition the chunk reader backs
    // off on. Typed here (like the 413 marker) so callers do not have to parse
    // "HTTP code: 429" out of the aggregated message.
    if(errs.length > 0 && errs.every(err => err.httpStatus === 429)) {
      this.httpStatus = 429
      let retryAfterMs = 0
      for(const err of errs) {
        if(typeof err.retryAfterMs === 'number' && err.retryAfterMs > retryAfterMs) {
          retryAfterMs = err.retryAfterMs
        }
      }
      if(retryAfterMs > 0) {
        this.retryAfterMs = retryAfterMs
      }
    }
  }
}

export { ChainClientProvider, isAbiError, isContractLevelFailure }