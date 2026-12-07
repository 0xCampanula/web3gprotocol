import { decodeAbiParameters, hexToBytes, hexToString, stringToBytes, encodeFunctionData } from 'viem';

import { parseManualUrl }  from './mode/manual.js';
import { parseAutoUrl } from './mode/auto.js';
import { parseResourceRequestUrl, processResourceRequestContractReturn } from './mode/5219.js';
import { getEligibleDomainNameResolver, resolveDomainNameInclErc6821 } from './name-service/index.js';
import { ChainClientProvider, isContractLevelFailure } from './chains/client.js'
import { fetchFlatDirectoryFile } from './flatdirectory.js'


// Shared by parseUrl() and the FlatDirectory probe. The final numeric
// hostname label is the chain ID, avoiding the 65535 limit and browser port
// validation of the legacy ":chainId" form: web3://name.11155111/path
// A "?" or "#" right after the hostname starts the query/fragment, not the
// hostname itself (web3://name.eth?x=1 must not swallow "?x=1" as host).
const urlMainPartsRegex = /^(?<protocol>[^:]+):\/\/(?!\.)(?<hostname>[^:\/?#]+?)(?<!\.)(?:\.(?<chainId>[1-9][0-9]*))?(?<path>[\/?#].*)?$/

// Length limits applied before a hostname reaches ensNormalize/namehash or a
// path becomes a storage key: a DNS name cannot exceed 255 bytes, and no URL
// path exceeds 64KB. Without them a pathological .eth name or path is walked
// label by label inside viem, which is pure waste. The path limit is generous
// on purpose: auto-mode arguments ("string!<value>") and manual-mode calldata
// travel inside the path.
const MAX_HOSTNAME_BYTES = 255
const MAX_PATH_BYTES = 64 * 1024
// Byte length of a UTF-8 string (TextEncoder exists in browsers, workers and
// Node 18+, unlike Buffer)
const utf8ByteLength = (text) => new TextEncoder().encode(text).length

// Make a one-shot byte ReadableStream from a Uint8Array. Plain stream (no
// type:"bytes"): nothing uses BYOB readers, and Chrome service workers fail
// to deliver respondWith() byte-stream bodies.
const bytesToReadableStream = (outputBytes) => new ReadableStream({
  start(controller) {
    if(outputBytes.length > 0)
      controller.enqueue(outputBytes);
    controller.close();
  }
})

class Client {
  #chainList = []
  #chainClientProvider = null
  #opts = {}
  // resolveMode() determination results per "chainId:contractAddress"
  #resolveModeCache = new Map()

  constructor(chainList, opts) {
    this.#chainList = chainList
    this.#opts = {...{
      // Enum, possibilities are
      // - fallback: One is tried after the other
      // - parallel : All RPCs are called in parralel, the first to answer is used
      multipleRpcMode: 'fallback',
      // Optional callback (err, url) invoked when a FlatDirectory probe fails
      // with an unexpected error, so genuine RPC failures are not silently
      // masked as "not a flat directory"
      onFlatDirectoryProbeError: null,
      // Deadline for establishing a response (see fetchUrl). Each endpoint
      // burns up to 30s and the fallback walks them serially, so without this
      // a dead chain has no upper bound. The budget covers the whole stage
      // (mode detection, FlatDirectory probe, main call), which legitimately
      // issues several serial calls, so it is sized well above one endpoint
      // timeout. 0 or null disables it.
      responseDeadlineMs: 120000,
    }, ...opts}

    // Manual enum check...
    if(this.#opts.multipleRpcMode != 'fallback' && this.#opts.multipleRpcMode != 'parallel') {
      throw new Error("Bad value for multipleRpcMode option. Valid values: fallback, parallel")
    }

    this.#chainClientProvider = new ChainClientProvider(chainList, {
      multipleRpcMode: this.#opts.multipleRpcMode
    })
  }

  /**
   * Fetch a web3:// URL
   * @param {object} [options]
   * @param {boolean} [options.bypassChunkCache] true to skip reading the
   *   persistent chunk cache (hard refresh); fetched chunks are still
   *   written to it.
   * @param {number} [options.byteStart] media element Range start: 0 serves
   *   the whole file as 206; a positive offset is served from that byte
   *   when its chunk is already downloaded or cached (206), else the
   *   response is the plain full stream. Downloads always stay sequential.
   * @param {number} [options.responseDeadlineMs] override the deadline for
   *   establishing the response (default: the responseDeadlineMs option; 0 or
   *   null disables the deadline)
   */
  async fetchUrl(url, options = {}) {
    // Establishing the response (parseUrl, the FlatDirectory probe and the
    // main contract call) has no intrinsic bound: every endpoint may use its
    // full 30s RPC timeout and the fallback walks the endpoints serially, so a
    // dead chain could hold the request for minutes. Race the whole stage
    // against a deadline. The body stream returned by that stage is
    // deliberately not covered: a large file must stay readable for as long as
    // its consumer needs.
    const requestedDeadlineMs = options.responseDeadlineMs !== undefined
      ? options.responseDeadlineMs : this.#opts.responseDeadlineMs
    const deadlineMs = (Number.isFinite(requestedDeadlineMs) && requestedDeadlineMs > 0)
      ? requestedDeadlineMs : null
    // Aborted when the deadline fires, so the abandoned stage stops issuing
    // RPC calls instead of burning the remaining endpoints' rate limits after
    // the caller already gave up.
    const abortController = new AbortController()
    const stagePromise = this.#fetchUrlStage(url, options, abortController.signal)
    if(deadlineMs == null) {
      return stagePromise
    }
    // The stage rejects on its own once aborted; swallow it so the abandoned
    // request cannot surface as an unhandled rejection in the worker.
    stagePromise.catch(() => {})
    let deadlineTimer = null
    const deadlinePromise = new Promise((resolve, reject) => {
      deadlineTimer = setTimeout(() => {
        const err = new Error("web3 request timed out after " + deadlineMs + "ms while establishing the response")
        try { abortController.abort(err) }
        catch(abortErr) {/** abort must never mask the timeout itself */}
        reject(err)
      }, deadlineMs)
    })
    try {
      return await Promise.race([stagePromise, deadlinePromise])
    }
    finally {
      clearTimeout(deadlineTimer)
    }
  }

  async #fetchUrlStage(url, options, signal) {
    // Media element Range start; anything not a non-negative integer means
    // "no range requested"
    const byteStart = (options.byteStart != null && Number.isInteger(options.byteStart) && options.byteStart >= 0)
      ? options.byteStart : null

    let parsedUrl;
    try {
      parsedUrl = await this.parseUrl(url, signal)
    }
    catch(err) {
      // Standard parsing fails for paths that are not valid auto-mode method
      // names (e.g. "/firefly.mp4"); probe for a FlatDirectory-style chunked
      // storage contract before giving up. The probe outcome matters:
      // - null = it ran against the chain and conclusively found nothing
      // - undefined = it was skipped (root path, unparseable URL)
      // - rejection = endpoint-level failure (network, rate limit...)
      let probeConclusive = false
      let flatDirectoryResult
      // A URL/argument parsing error (e.g. a path longer than 64KB) is about
      // the URL itself, not a missing chunked-storage file: probing the chain
      // would only burn RPCs, so skip it and rethrow the parse error directly.
      if(err?.isParseError !== true) {
        flatDirectoryResult = await this.#fetchFlatDirectoryUrl(url, null, options.bypassChunkCache === true, byteStart, signal)
          .then((result) => { probeConclusive = (result === null); return result })
          .catch((probeErr) => this.#handleFlatDirectoryProbeError(probeErr, url))
      }
      if(flatDirectoryResult) {
        return flatDirectoryResult;
      }
      // A conclusive "no chunked-storage file" outcome is identical on every
      // RPC endpoint: mark the error so callers do not retry other endpoints
      // (that would only burn their rate limits), and hint at the chain that
      // was actually queried. A URL/argument parsing error is about the URL
      // itself, not about a missing file: leave it untouched (and retriable).
      if(probeConclusive && err?.isParseError !== true) {
        err.nonRetriable = true
        const queriedChainId = urlMainPartsRegex.exec(url)?.groups?.chainId ?? "1"
        err.message = err.message + " (no such file on chain " + queriedChainId +
          " for this contract; if the file lives on another chain, add \".<chainId>\" to the web3 URL hostname)"
      }
      throw err;
    }

    // In manual mode the whole file would be assembled and returned in a
    // single merged call, which is physically impossible for large files;
    // prefer a chunked read when the contract is a FlatDirectory-style storage.
    if(parsedUrl.mode == "manual") {
      const flatDirectoryResult = await this.#fetchFlatDirectoryUrl(url, parsedUrl, options.bypassChunkCache === true, byteStart, signal)
        .catch((err) => this.#handleFlatDirectoryProbeError(err, url))
      if(flatDirectoryResult) {
        return flatDirectoryResult;
      }
    }

    let contractReturn = await this.fetchContractReturn(parsedUrl, signal)
    let result = await this.processContractReturn(parsedUrl, contractReturn, signal)

    return result;
  }

  // A FlatDirectory probe failure normally just means "the contract is not
  // chunked storage" and is silent by design; surface unexpected errors via
  // the optional callback before falling back to the regular flow.
  #handleFlatDirectoryProbeError(err, url) {
    if(typeof this.#opts.onFlatDirectoryProbeError == 'function') {
      this.#opts.onFlatDirectoryProbeError(err, url)
    }
    return null
  }

  // EIP-3770 short name -> chain id, looked up in the chain list this client
  // was built with. A custom list may add chains (and the extension rewrites
  // the list on every config change), so the name must resolve against that
  // list and not against a bundled copy. Comparison is case-insensitive: short
  // names are lowercase in the registry, but a TXT record is untrusted input.
  #chainIdForShortName(shortName) {
    const wantedShortName = String(shortName).toLowerCase()
    for(const chain of Object.values(this.#chainList)) {
      if(chain != null && String(chain.shortName || '').toLowerCase() === wantedShortName) {
        return chain.id
      }
    }
    return null
  }

  /**
   * Probe the contract pointed to by `url` for FlatDirectory-style chunked
   * storage and stream the file at the URL path chunk by chunk.
   * Returns null when the contract/path is not servable this way.
   */
  async #fetchFlatDirectoryUrl(url, alreadyParsedUrl = null, bypassChunkCache = false, byteStart = null, signal = undefined) {
    const urlMainParts = urlMainPartsRegex.exec(url)
    if(urlMainParts == null) {
      // undefined = "probe skipped" (as opposed to null = "probe ran and
      // conclusively found nothing servable")
      return undefined;
    }
    // Drop the search params and the URL fragment: neither is part of the
    // storage key
    const pathname = decodeURIComponent((urlMainParts.groups.path || '/').split(/[?#]/)[0])
    // Root path: leave it to the normal flow (serves the default file)
    if(pathname.length <= 1) {
      return undefined;
    }

    // Resolve the contract via the root path so that domain names, chain id
    // and mode detection reuse the standard logic; when the caller already
    // parsed the URL, its contractAddress/chainId are identical and reused.
    let baseParsedUrl = alreadyParsedUrl;
    if(baseParsedUrl == null) {
      const rootUrl = urlMainParts.groups.protocol + '://' + urlMainParts.groups.hostname +
        (urlMainParts.groups.chainId ? '.' + urlMainParts.groups.chainId : '') + '/'
      baseParsedUrl = await this.parseUrl(rootUrl, signal)
    }
    const chainClient = this.#chainClientProvider.getChainClient(baseParsedUrl.chainId)

    const result = await fetchFlatDirectoryFile(chainClient, baseParsedUrl.contractAddress, pathname, bypassChunkCache, byteStart, signal)
    if(result == null) {
      return null;
    }

    return {
      url: url,
      parsedUrl: baseParsedUrl,
      httpCode: result.httpCode,
      httpHeaders: result.httpHeaders,
      output: result.output,
      // Number of on-chain chunks the file is streamed from
      flatDirectoryChunked: result.chunkCount,
    }
  }

  /**
   * Step 1 : Parse the URL and determine how we are going to call the main contract.
   */
  async parseUrl(url, signal = undefined) {
    let result = {
      nameResolution: {
        // Enum, possibilities are
        // - ens
        // - linagee (for .og domains)
        resolver: null,
        // The chain where the resolution will take place
        resolverChainId: null,
        // The name about ot be resolved
        resolvedName: null,
        // Struct: The optional call to get the domain resolver (ENS does that).
        fetchNameResolverCall: null,
        // Struct: The call for the TXT record for the ERC-6821 record
        erc6821ContentContractTxtCall: null,
        // Struct: The optional call for domain resolution (unused if ERC-6821 resolution is successful)
        resolveNameCall: null,
        // Enum, possibilities are
        // - direct: Direct domain name to address translation
        // - contentContractTxt: ERC-6821 Cross-chain resolution via the contentcontract TXT record
        resolutionType: 'direct',
        // If resolutionType is erc6821, contains the content of the TXT record
        erc6821ContentContractTxt: null,
        // EIP-3770 short name carried by that record (null for a plain
        // address), resolved to resultChainId by parseUrl()
        erc6821ChainShortName: null,
        // Result of the resolution
        resultAddress: null,
        resultChainId: null,
      },

      contractAddress: null,
      chainId: null,
      
      // Web3 resolve mode: 'auto', 'manual' or 'resourceRequest'
      mode: null,
      // The calldata sent to the contract to determine the resolve mode
      modeDeterminationCalldata: null,
      // The data returned by the contract to determine the resolve mode
      modeDeterminationReturn: null,
      
      // How do we call the smartcontract
      // 'calldata' : We send the specified calldata
      // 'method': We use the specified method parameters
      contractCallMode: null,
      // For contractCallMode: method
      methodName: null,
      methodArgs: [],
      methodArgValues: [],
      // For contractCallMode: calldata, or method (derived)
      calldata: null,
      
      // Enum, possibilities are:
      // - decodeABIEncodedBytes: Will return the first value of the result
      // - jsonEncodeRawBytes: Will JSON-encode the raw bytes of the returned data
      // - jsonEncodeValues: Will JSON-encode the entries of the result, and return it as a single string
      // - decodeErc5219Request: Will parse the result following the ERC-5219 spec
      // - dataUrl: Will parse the result as a data URL
      contractReturnProcessing: 'decodeABIEncodedBytes',
      contractReturnProcessingOptions: {
        // If contractReturnProcessing == 'decodeABIEncodedBytes', specify the mime type to use on the 
        // Content-Type HTTP header
        mimeType: null,
        // If contractReturnProcessing == 'jsonEncodeValues', specify the ABI definition to use to decode
        // the returned data
        jsonEncodedValueTypes: [],
      },
    }

    let matchResult = url.match(urlMainPartsRegex)
    if(matchResult == null) {
      throw new Error("Failed basic parsing of the URL");
    }
    let urlMainParts = matchResult.groups

    // Check protocol name
    if(["web3", "w3"].includes(urlMainParts.protocol) == false) {
      throw new Error("Bad protocol name");
    }

    // A URL fragment is client-side only: strip it before the path is split
    // into a mime extension / method arguments (auto), raw calldata (manual)
    // or a FlatDirectory storage key, none of which may contain it.
    let urlPath = urlMainParts.path
    if(urlPath !== undefined) {
      const fragmentIndex = urlPath.indexOf('#')
      if(fragmentIndex != -1) {
        urlPath = urlPath.substring(0, fragmentIndex)
      }
    }

    // Reject absurd lengths before the hostname is handed to name resolution
    // (ensNormalize/namehash walk the name label by label) and before the path
    // becomes a storage key. Marked as parse errors: the URL itself is at
    // fault, so fetchUrl() must not report it as a missing on-chain file.
    if(utf8ByteLength(urlMainParts.hostname) > MAX_HOSTNAME_BYTES) {
      const err = new Error("URL too long: hostname exceeds " + MAX_HOSTNAME_BYTES + " bytes")
      err.isParseError = true
      throw err
    }
    if(urlPath !== undefined && utf8ByteLength(urlPath) > MAX_PATH_BYTES) {
      const err = new Error("URL too long: path exceeds " + MAX_PATH_BYTES + " bytes")
      err.isParseError = true
      throw err
    }


    // Web3 network : if provided in the URL, use it, or mainnet by default
    result.chainId = 1
    // Was the network id specified?
    if(urlMainParts.chainId !== undefined) {
      const parsedChainId = Number(urlMainParts.chainId)
      // Beyond 2^53 the chain id silently loses precision and would resolve
      // to a wrong (or no) chain
      if(!Number.isSafeInteger(parsedChainId)) {
        throw new Error("Invalid chain id: " + urlMainParts.chainId);
      }
      result.chainId = parsedChainId;
    }
    // Prepare the chain client
    let chainClient = this.#chainClientProvider.getChainClient(result.chainId)

    // Contract address / Domain name
    // Is the hostname an ethereum address? 
    if(/^0x[0-9a-fA-F]{40}$/.test(urlMainParts.hostname)) {
      result.contractAddress = urlMainParts.hostname;
    } 
    // Hostname is not an ethereum address, try name resolution
    else {
      let domainNameResolver = getEligibleDomainNameResolver(urlMainParts.hostname, chainClient.chain().id);
      if(domainNameResolver) {
        // Do the name resolution
        let resolutionInfos = null
        try {
          resolutionInfos = await resolveDomainNameInclErc6821(domainNameResolver, urlMainParts.hostname, chainClient, signal)
        }
        catch(err) {
          throw new Error('Failed to resolve domain name ' + urlMainParts.hostname + ' : ' + err);
        }

        // ERC-6821 lets the contentcontract record carry an EIP-3770 short-name
        // prefix ("sep:0x..."), which MOVES the request to that chain. The
        // prefix is resolved here rather than inside the resolver, because the
        // chain list belongs to this client: a short name it does not know is a
        // name it cannot serve, and that must fail with a message saying so
        // instead of silently staying on the chain of the URL.
        if(resolutionInfos.erc6821ChainShortName != null) {
          const recordChainId = this.#chainIdForShortName(resolutionInfos.erc6821ChainShortName)
          if(recordChainId == null) {
            throw new Error('Failed to resolve domain name ' + urlMainParts.hostname +
              ' : its contentcontract TXT record points to the unknown EIP-3770 short name "' +
              resolutionInfos.erc6821ChainShortName + '"')
          }
          resolutionInfos.resultChainId = recordChainId
        }

        // Store infos about the name resolution
        result.nameResolution = {...result.nameResolution, ...resolutionInfos}

        // Set contractAddress address
        result.contractAddress = resolutionInfos.resultAddress
        // We got an address on another chain? Update the chainId and the chainClient
        if(resolutionInfos.resultChainId) {
          result.chainId = resolutionInfos.resultChainId

          chainClient = this.#chainClientProvider.getChainClient(result.chainId)
        }
      }
      // Domain name not supported in this chain
      else {
        throw new Error('Unresolvable domain name : ' + urlMainParts.hostname + ' : no supported resolvers found in this chain');
      }
    }


    // Determining the web3 mode
    // 3 modes :
    // - Auto : we parse the path and arguments and send them
    // - Manual : we forward all the path & arguments as calldata
    // - ResourceRequest : we parse the path and arguments and send them

    // Default is auto
    result.mode = "auto"

    // Detect if the contract is another mode
    let resolveModeAbi = [{
      inputs: [],
      name: 'resolveMode',
      outputs: [{type: 'bytes32'}],
      stateMutability: 'view',
      type: 'function',
    }];
    result.modeDeterminationCalldata = encodeFunctionData({
      abi: resolveModeAbi,
      functionName: 'resolveMode',
      args: [],
    })
    // The resolveMode of a contract is effectively static; cache successful
    // determinations so that repeated parses of the same contract (e.g. each
    // chunk of an ERC-5219 web3-next-chunk chain) do not re-issue the call.
    // Failures are not cached: they may come from a transient RPC outage.
    const resolveModeCacheKey = result.chainId + ':' + result.contractAddress.toLowerCase()
    if(this.#resolveModeCache.has(resolveModeCacheKey)) {
      result.modeDeterminationReturn = this.#resolveModeCache.get(resolveModeCacheKey)
    }
    else {
      try {
        let rawOutput = await chainClient.call({
          to: result.contractAddress,
          data: result.modeDeterminationCalldata,
        }, signal)
        if(rawOutput.data !== undefined) {
          result.modeDeterminationReturn = rawOutput.data;
        }
      }
      catch(err) {
        // Two very different failures end up here:
        // - endpoint-level (network, HTTP error code, timeout, rate limit):
        //   the mode is unknown, not "auto"; silently parsing a 5219/manual
        //   contract as auto would send it a bogus calldata, so surface it
        // - contract-level (no resolveMode() method, revert, undecodable
        //   return): the contract simply is an auto-mode one, default to auto
        if(!isContractLevelFailure(err)) {
          throw err
        }
      }
      if(result.modeDeterminationReturn !== null) {
        // Bound the cache: evict the oldest entry beyond the cap (a long-lived
        // client such as an extension service worker would otherwise grow it
        // without limit)
        if(this.#resolveModeCache.size >= 1000) {
          this.#resolveModeCache.delete(this.#resolveModeCache.keys().next().value)
        }
        this.#resolveModeCache.set(resolveModeCacheKey, result.modeDeterminationReturn)
      }
    }

    let resolveModeAsString = ''
    if(result.modeDeterminationReturn) {
      // The resolveMode return is a bytes32; only decode the first 32 bytes so
      // that any garbage beyond it cannot pollute the mode string.
      resolveModeAsString = hexToString('0x' + result.modeDeterminationReturn.substr(2, 64)).replace(/\0/g, '');
    }
    if(['', 'auto', 'manual', '5219'].indexOf(resolveModeAsString) === -1) {
      throw new Error("web3 resolveMode '" + resolveModeAsString + "' is not supported")
    }
    if(resolveModeAsString == "manual") {
      result.mode = 'manual';
    }
    if(resolveModeAsString == "5219") {
      result.mode = 'resourceRequest';
    }


    // Parse the URL per the selected mode. Everything thrown here is a
    // URL/argument parsing error (not a chain read failure): mark it so that
    // fetchUrl() does not attribute it to a missing on-chain file.
    try {
      if(result.mode == 'manual') {
        parseManualUrl(result, urlPath)
      }
      else if(result.mode == 'auto') {
        await parseAutoUrl(result, urlPath, chainClient)
      }
      else if(result.mode == 'resourceRequest') {
        parseResourceRequestUrl(result, urlPath)
      }

      // If contract call mode is method, prepare calldata. Kept inside this
      // try: an argument that the parser accepted but viem rejects (e.g. an
      // invalid ABI type) is still a user input error, not a chain failure.
      if (result.contractCallMode == 'method') {
        let abi = [
          {
            inputs: result.methodArgs,
            name: result.methodName,
            stateMutability: 'view',
            type: 'function',
          },
        ];
        result.calldata = encodeFunctionData({
          abi: abi,
          args: result.methodArgValues,
          functionName: result.methodName,
        })
      }
    }
    catch(err) {
      if(err != null && typeof err == 'object') {
        err.isParseError = true
      }
      throw err
    }


    return result
  }

  /**
   * Step 2: Make the call to the main contract.
   */
  async fetchContractReturn(parsedUrl, signal = undefined) {

    // Prepare the chain client
    let chainClient = this.#chainClientProvider.getChainClient(parsedUrl.chainId)

    // Do the contract call ("data" is the canonical eth_call field; "input"
    // is only a geth alias that stricter endpoints may ignore)
    let callOutput = await chainClient.call({
      to: parsedUrl.contractAddress,
      data: parsedUrl.calldata
    }, signal)

    return callOutput;
  }

  /**
   * Execute a parsed web3:// URL from parseUrl().
   * Returns an http code, http headers, and a Uint8Array body.
   * @param signal aborts the work started while building the response (an
   *   ERC-5219 web3-next-chunk chain keeps fetching during streaming, and must
   *   stop when the caller has given the request up).
   */
  async processContractReturn(parsedUrl, contractReturn, signal = undefined) {
    // Contract return processing
    let fetchedUrl = {
      httpCode: 200,
      httpHeaders: {},
      output: null, // Readable stream 
      // The result of processing of step 1 parseUrl()
      parsedUrl: parsedUrl,
      // The result of processing of step 2 fetchContractReturn()
      fetchedContractReturn: contractReturn,
    }

    if(parsedUrl.contractReturnProcessing == 'decodeABIEncodedBytes') {
      // Do the ABI decoding, receive the bytes in hex string format
      let decodedContractReturn = decodeAbiParameters([{ type: 'bytes' }], contractReturn.data)
      // Convert it into a Uint8Array byte buffer
      let outputBytes = hexToBytes(decodedContractReturn[0])
      fetchedUrl.output = bytesToReadableStream(outputBytes)

      if(parsedUrl.contractReturnProcessingOptions.mimeType) {
        fetchedUrl.httpHeaders['Content-Type'] = parsedUrl.contractReturnProcessingOptions.mimeType
      }
    }
    else if(parsedUrl.contractReturnProcessing == 'jsonEncodeRawBytes') {
      // JSON-encode the contract return in hex string format inside an array
      let jsonData = JSON.stringify([contractReturn.data])
      // Convert it into a Uint8Array byte buffer
      let outputBytes = stringToBytes(jsonData)
      fetchedUrl.output = bytesToReadableStream(outputBytes)

      fetchedUrl.httpHeaders['Content-Type'] = 'application/json'
    }
    else if(parsedUrl.contractReturnProcessing == 'jsonEncodeValues') {
      // Do the ABI decoding, get the vars
      let decodedContractReturn = decodeAbiParameters(parsedUrl.contractReturnProcessingOptions.jsonEncodedValueTypes, contractReturn.data)
      // JSON-encode them
      // (If we have some bigInts, convert them into hex string)
      let jsonEncodedValues = JSON.stringify(decodedContractReturn, 
        (key, value) => typeof value === "bigint" ? "0x" + value.toString(16) : value)
      // Convert it into a Uint8Array byte buffer
      let outputBytes = stringToBytes(jsonEncodedValues)
      fetchedUrl.output = bytesToReadableStream(outputBytes)

      fetchedUrl.httpHeaders['Content-Type'] = 'application/json'
    }
    else if(parsedUrl.contractReturnProcessing == 'decodeErc5219Request') {
      processResourceRequestContractReturn(this, fetchedUrl, contractReturn.data, signal)
    } 

    return fetchedUrl;
  }


}

export { Client };
