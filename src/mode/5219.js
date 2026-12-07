import { decodeAbiParameters, hexToBytes } from 'viem'

// RFC 7230 header field-name token: any VCHAR except the delimiters, i.e.
// letters, digits and !#$%&'*+-.^_`|~
const httpHeaderNameRegex = /^[!#$%&'*+\-.^_`|~0-9a-zA-Z]+$/
// Headers the library computes itself (framing) or that are strictly
// hop-by-hop for this single exchange: a contract must not be able to set
// them and desync/frame the response.
const ignoredContractResponseHeaders = new Set([
  'content-length', 'transfer-encoding', 'connection', 'keep-alive',
  'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade',
])

// Copy a contract-provided header into the response headers, dropping
// anything that is not a valid HTTP header (name not a token, CR/LF in the
// value: header injection / response splitting) and the hop-by-hop plus
// library-computed ones.
const addContractResponseHeader = (httpHeaders, headerName, headerValue) => {
  if(typeof headerName != 'string' || httpHeaderNameRegex.test(headerName) == false) {
    return
  }
  if(typeof headerValue != 'string' || /[\r\n]/.test(headerValue)) {
    return
  }
  if(ignoredContractResponseHeaders.has(headerName.toLowerCase())) {
    return
  }
  httpHeaders[headerName] = headerValue
}

/**
 * ERC-5219 mode, as introduced via ERC-6944
 * https://eips.ethereum.org/EIPS/eip-5219
 * https://eips.ethereum.org/EIPS/eip-6944
 */

function parseResourceRequestUrl(result, path) {
  // ERC-5219 call a specific request method
  result.contractCallMode = 'method';
  result.methodName = 'request';
  result.methodArgs = [{type: 'string[]'}, {type: 'tuple[]', components: [{type: "string"}, {type: "string"}]}]
  result.contractReturnProcessing = 'decodeErc5219Request'

  if(path === undefined || path == "") {
    path = "/";
  }

  // Separate path from search params
  let matchResult = path.match(/^(?<pathname>[^?]*)?([?](?<searchParams>.*))?$/)
  if(matchResult == null) {
    throw new Error("Failed basic parsing of the path");
  }
  let pathname = matchResult.groups.pathname !== undefined ? matchResult.groups.pathname : ""
  let pathnameParts = pathname.split('/')  
  let searchParams = new URLSearchParams(matchResult.groups.searchParams);


  // Determine args
  pathnameParts = pathnameParts.slice(1).filter(x => x != '').map(x => decodeURIComponent(x))
  result.methodArgValues.push(pathnameParts)
  // Whether the URL path ended with "/" -- filtering the empty segments above
  // drops that information from methodArgValues, but a relative chunk URL must
  // resolve against the page directory ("/dir/" + "c.js" = "/dir/c.js").
  result.pathnameTrailingSlash = pathname.length > 1 && pathname.endsWith('/')

  // Determine params
  let paramValues = []
  for (const [fieldName, fieldValue] of searchParams.entries()) {
    paramValues.push([fieldName, fieldValue]);
  }
  result.methodArgValues.push(paramValues)
}

// Rebuild the page path from a parsed 5219 URL ([[pathname parts], [params]]),
// so a relative web3-next-chunk URL can be resolved against the page that
// returned it.
const chunkPathFromParsedUrl = (parsedUrl) => {
  const pathnameParts = Array.isArray(parsedUrl?.methodArgValues?.[0]) ? parsedUrl.methodArgValues[0] : []
  const paramEntries = Array.isArray(parsedUrl?.methodArgValues?.[1]) ? parsedUrl.methodArgValues[1] : []
  // The parts were percent-decoded when the URL was parsed, so they must be
  // re-encoded before this path is used as a URL base: a decoded "%23"/"%3F"
  // would otherwise be taken as a fragment/query delimiter by the resolver,
  // and a relative next-chunk URL would jump to the root path.
  let path = '/' + pathnameParts.map(part => encodeURIComponent(String(part))).join('/')
  // Keep a trailing slash: without it a relative next-chunk URL of a page at
  // "/dir/" would resolve one directory up ("/chunk.js" instead of
  // "/dir/chunk.js").
  if(parsedUrl?.pathnameTrailingSlash === true && pathnameParts.length > 0) {
    path += '/'
  }
  if(paramEntries.length > 0) {
    path += '?' + new URLSearchParams(paramEntries.map(([name, value]) => [String(name), String(value)])).toString()
  }
  return path
}

// Resolve a web3-next-chunk URL against the page that returned it.
// Absolute URLs are returned untouched; "//host/x" is protocol-relative;
// "/x" is root-relative and "x", "../x" are relative to the current page
// path, exactly like a link in an HTTP document.
const resolveChunkUrl = (chunkOrigin, currentPath, nextChunkUrl) => {
  if(/^[a-zA-Z][a-zA-Z0-9+.\-]*:/.test(nextChunkUrl)) {
    return nextChunkUrl
  }
  if(nextChunkUrl.startsWith('//')) {
    return 'web3:' + nextChunkUrl
  }
  const resolved = new URL(nextChunkUrl, 'http://resolve.invalid' + currentPath)
  return chunkOrigin + resolved.pathname + resolved.search + resolved.hash
}

// For a given contract return, extract the http code, headers and body.
// `signal` is the caller's abort signal: the web3-next-chunk chain keeps
// issuing RPC calls while the body is being consumed, and must stop as soon as
// the request is abandoned (deadline fired, navigation away).
function processResourceRequestContractReturn(client, fetchedUrl, contractReturn, signal = undefined) {
  // Do the ABI decoding with the ERC5219 interface, get the vars
  // Official interface second argumetn is "string", we do "bytes" to additionally support binary data
  // Being discussed
  const returnABI = [{type: 'uint16'}, {type: 'bytes'}, {type: 'tuple[]', components: [{type: "string"}, {type: "string"}]}];
  const decodedContractReturn = decodeAbiParameters(returnABI, contractReturn)

  fetchedUrl.httpCode = decodedContractReturn[0]
  // Contracts can return arbitrary uint16; an out-of-range status crashes
  // downstream Response constructors, so validate it here with a clear error.
  if(fetchedUrl.httpCode < 200 || fetchedUrl.httpCode > 599) {
    throw new Error("Invalid HTTP status code returned by contract: " + fetchedUrl.httpCode)
  }
  for(let i = 0; i < decodedContractReturn[2].length; i++) {
    addContractResponseHeader(fetchedUrl.httpHeaders, decodedContractReturn[2][i][0], decodedContractReturn[2][i][1]);
  }
  // Convert it into a Uint8Array byte buffer
  let outputBytes = hexToBytes(decodedContractReturn[1])
  // Set when the consumer cancels the body: the chunk chain must stop
  // fetching instead of walking the whole web3-next-chunk list in the
  // background.
  let stopped = false

  // Experimental support for chunking -- needs to be finalized and put on an ERC
  // Follow the web3-next-chunk header chain with guards against malicious or
  // buggy contracts: cap the number of chunks and detect URL loops.
  const MAX_CHUNKS = 256;
  const visitedChunkUrls = new Set();
  // HTTP header names are case-insensitive; the contract may emit any casing
  const firstChunkHeaderEntry = Object.entries(fetchedUrl.httpHeaders)
    .find(([headerName]) => headerName.toLowerCase() == "web3-next-chunk");
  let nextChunkUrl = firstChunkHeaderEntry ? firstChunkHeaderEntry[1] : undefined;
  let chunkCount = 0;
  // Relative chunk URLs resolve against the chunk that returned them
  const chunkOrigin = "web3://" + fetchedUrl.parsedUrl.contractAddress + "." + fetchedUrl.parsedUrl.chainId;
  let currentChunkPath = chunkPathFromParsedUrl(fetchedUrl.parsedUrl);

  // Prepare the readable stream (plain stream; see index.js for why no
  // type:"bytes" is used).
  // The chain is pull-driven: start() only enqueues the body already in hand,
  // and every following chunk is fetched from pull(), so the chain runs at the
  // pace of the consumer's queue instead of racing through up to MAX_CHUNKS
  // chunks (each an RPC round trip) the moment the response is created, and a
  // cancelled stream issues no further RPC at all.
  fetchedUrl.output = new ReadableStream({
    start(controller) {
      if(stopped) {
        return;
      }
      if(outputBytes.length > 0)
        controller.enqueue(outputBytes);
      // Nothing to follow: this response is complete
      if(nextChunkUrl === undefined || nextChunkUrl == "") {
        controller.close();
      }
    },
    async pull(controller) {
      // The consumer went away (tab closed, navigation, media element seek)
      if(stopped) {
        return;
      }
      if(nextChunkUrl === undefined || nextChunkUrl == "") {
        controller.close();
        return;
      }
      try {
        // One chunk per pull, so the queue (backpressure) decides the pace.
        // A pull must always end in enqueue / close / error: an empty middle
        // chunk with a web3-next-chunk header used to do neither, which froze
        // the chain (Chrome never re-pulls after a no-op pull). So empty
        // chunks are skipped by fetching the next one within the same pull.
        while(true) {
          nextChunkUrl = resolveChunkUrl(chunkOrigin, currentChunkPath, nextChunkUrl);

          if(visitedChunkUrls.has(nextChunkUrl)) {
            throw new Error("web3-next-chunk loop detected at URL: " + nextChunkUrl)
          }
          if(chunkCount >= MAX_CHUNKS) {
            throw new Error("Too many chunks: web3-next-chunk chain exceeds the limit of " + MAX_CHUNKS)
          }
          visitedChunkUrls.add(nextChunkUrl);
          chunkCount++;

          // Fetch the next chunk
          let parsedNextChunkUrl = await client.parseUrl(nextChunkUrl, signal)
          let nextChunkContractReturn = await client.fetchContractReturn(parsedNextChunkUrl, signal)
          if(stopped) {
            return;
          }
          let nextChunkDecodedContractReturn = decodeAbiParameters(returnABI, nextChunkContractReturn.data)

          // A relative next-chunk URL in this chunk resolves against this chunk
          currentChunkPath = chunkPathFromParsedUrl(parsedNextChunkUrl);

          // Loop headers, find next chunk (header names are case-insensitive)
          let nextChunkHeader = nextChunkDecodedContractReturn[2].find(header => header[0].toLowerCase() == "web3-next-chunk");
          nextChunkUrl = nextChunkHeader ? nextChunkHeader[1] : "";

          // Send the chunk to the stream
          let nextChunkBytes = hexToBytes(nextChunkDecodedContractReturn[1])
          const chainEnded = nextChunkUrl == ""
          if(nextChunkBytes.length > 0) {
            controller.enqueue(nextChunkBytes);
          }
          // The chain ended with this chunk: close now rather than waiting for
          // the next pull. Otherwise, if this chunk was empty, fetch the next
          // one in this same pull so the chain cannot stall.
          if(chainEnded) {
            controller.close();
            return;
          }
          if(nextChunkBytes.length > 0) {
            return;
          }
        }
      }
      catch(err) {
        if(!stopped) {
          controller.error(err);
        }
      }
    },
    cancel() {
      stopped = true;
    }
  });
}

export { parseResourceRequestUrl, processResourceRequestContractReturn }
