# web3gprotocol

Parse and execute [ERC-6860 / ERC-4804 ``web3://`` protocol](https://eips.ethereum.org/EIPS/eip-6860) URLs. Used by [EVM Browser](https://github.com/nand2/evm-browser) to browse ``web3://`` on-chain websites.

## Usage

```js
import { Client } from 'web3gprotocol';
import { getDefaultChainList } from 'web3gprotocol/chains';

// Get a prepared chain list that you can optionally alter, or provide your own
let chainList = getDefaultChainList()

// Configure a client with these chains definitions
let web3Client = new Client(chainList)

let fetchedWeb3Url = await web3Client.fetchUrl("web3://0xA5aFC9fE76a28fB12C60954Ed6e2e5f8ceF64Ff2/resourceName")
// Returns:
// fetchedWeb3Url.httpCode == 200
// fetchedWeb3Url.httpHeaders == {}
// fetchedWeb3Url.output == ReadableStream returning bytes [ 63, 63, 63 ]

```

Fetch a ``web3://`` URL, get an HTTP status code, HTTP response headers and a ReadableStream.

``getDefaultChainList()`` is provided as a quick way to launch (mix of RPC URLs provided by the [Viem.sh](https://viem.sh/) library and the [chainid.network](https://chainid.network/chains.json) website), but be aware this could sometimes get out of date.

Apps using web3protocol : [web3curl](https://github.com/web3-protocol/web3curl-js), a simple CURL-like app; [EVM Browser](https://github.com/nand2/evm-browser), a ``web3://`` electron-based web browser.

## Supported standards

### Implemented features

- [ERC-6860](https://eips.ethereum.org/EIPS/eip-6860) : the base web3:// protocol with auto and manual mode, basic ENS support. This updates [ERC-4804](https://eips.ethereum.org/EIPS/eip-4804) with clarifications, small fixes and changes.
- [ERC-6821](https://eips.ethereum.org/EIPS/eip-6821) (draft) : ENS resolution : support for the ``contentcontract`` TXT field to point to a contract in another chain, including an [EIP-3770](https://eips.ethereum.org/EIPS/eip-3770) short-name prefix (``sep:0x...``) that moves the request to the named chain.
- [ERC-6944](https://eips.ethereum.org/EIPS/eip-6944) (draft) / [ERC-5219](https://eips.ethereum.org/EIPS/eip-5219) : New mode offloading some parsing processing on the browser side
- [ERC-7617](https://eips.ethereum.org/EIPS/eip-7617) (draft) : ``web3-next-chunk`` chunk chain, followed with loop and length guards
- [ERC-5018](https://eips.ethereum.org/EIPS/eip-5018) style chunked storage : reading large files chunk by chunk from FlatDirectory-style contracts (``readChunk`` / ``countChunks`` / ``size``, plus the gethStorage batch variants), batched per JSON-RPC request, with an IndexedDB chunk cache and HTTP ``Range`` (206) support for media
- Not standard : Linagee .og domain names

### Notes on this package

This build is a fork of [nand2/web3protocol-js](https://github.com/nand2/web3protocol-js) maintained for [chrome-web3g](https://github.com/0xCampanula/chrome-web3). Compared to the upstream engine it adds:

- chunked reads of large on-chain files (the whole file is streamed; a single merged ``eth_call`` cannot carry a file of realistic size), with an adaptive batch window that backs off on HTTP 413/429 and a persistent chunk cache;
- exact file sizes from the contract's ``size()``, so a streamed body does not end a few bytes short of the real file;
- ``Range`` requests answered with a sized 206 (``byteStart`` option);
- EIP-3770 chain switching for ``contentcontract`` records, and a clear error instead of a silent wrong-chain request when the short name is not in the chain list;
- a response deadline (``responseDeadlineMs``) that also aborts the RPC calls it started.

### Partially implemented features

- [ERC-7087](https://github.com/ethereum/ERCs/pull/98) (pending) : Auto mode : Add new features for auto mode.

## Options

The client takes the following options:

```js
let web3Client = new Client(chainList, {
  multipleRpcMode: "fallback"
})
```

- multipleRpcMode (``fallback`` or ``parallel``) : If a chain have multiple RPC configured, by default the ``fallback`` mode is used (first one is used, then if failure, the second one, and so on). In the ``parallel`` mode, a call is sent simultaneously to all RPCs, and the first one answering is used.
- responseDeadlineMs (default ``120000``, ``0``/``null`` disables) : upper bound for establishing the response (URL parsing, mode detection, chunk probe, main call). The body stream is not covered by it: a large file stays readable for as long as its consumer needs it.

``fetchUrl()`` also takes per-call options:

```js
await web3Client.fetchUrl(url, {
  bypassChunkCache: true,   // skip the persistent chunk cache (hard refresh); fetched chunks are still written to it
  byteStart: 0,             // media element Range start: answers a sized 206 from that byte
  responseDeadlineMs: 0     // override the deadline for this call
})
```

If you want to edit the chain list from getDefaultChainList(), to, for example, edit the RPCs of a chain, edit the chain list before giving it to the client : 

```js
let chainList = getDefaultChainList()
chainList.find(chain => chain.id == <chainId>).rpcUrls = ['https://<yourRPC>', 'https://<yourSecondRPC>', ...];
let web3Client = new Client(chainList)
```

## Testing

Web3:// test files are located in [their own git repository](https://github.com/web3-protocol/web3protocol-tests) and are imported as a git submodule. After cloning, please run ``git submodule init`` and then ``git submodule update``.

Testing is then launched with ``yarn test``
