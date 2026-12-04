import * as viemChains from 'viem/chains'
import {default as chainListJsonFileChains} from './chainlist.js'


// Curated RPC endpoints from gethfs-cli (PROVIDER_URLS): known-good endpoints
// maintained by the gethfs uploader. They are tried first in fallback mode,
// ahead of the chainid.network/viem defaults.
const gethfsCuratedRpcs = new Map([
  [1, 'https://eth.api.pocket.network'],
  [11155111, 'https://sepolia.rpc.thirdweb.com'],
  [10, 'https://op.api.pocket.network'],
  [42161, 'https://arb1.arbitrum.io/rpc'],
  [56, 'https://bsc.publicnode.com'],
  [97, 'https://bsc-testnet.publicnode.com'],
  [43114, 'https://api.avax.network/ext/bc/C/rpc'],
  [43113, 'https://api.avax-test.network/ext/bc/C/rpc'],
  [100011, 'https://100011.rpc.thirdweb.com'],
])

// The chain list is expensive to build (hundreds of chains, each looked up in
// the viem inventory); build it once and hand out per-chain copies so callers
// can freely mutate e.g. rpcUrls without affecting other users of the list.
let cachedChainList = null

function getDefaultChainList() {
  if(cachedChainList == null) {
    cachedChainList = buildChainList()
  }
  return cachedChainList.map(chain => ({
    ...chain,
    rpcUrls: [...chain.rpcUrls],
    // Deep copy: a shallow copy would let callers mutate the nested contract
    // entries (e.g. contracts.ensRegistry.address) and poison the cache
    contracts: structuredClone(chain.contracts),
  }))
}

function buildChainList() {
  // Fetch the chain list from chainid.network
  let originalChainList = chainListJsonFileChains

  // Index the viem inventory by chain id once instead of scanning it per chain
  const viemChainsById = new Map()
  for(const viemChain of Object.values(viemChains)) {
    if(viemChain?.id !== undefined && viemChainsById.has(viemChain.id) == false) {
      viemChainsById.set(viemChain.id, viemChain)
    }
  }

  // Make a simplified chain list, use the embedded RPCs of chainid.network and Viem
  let chainList = []
  for(const originalChain of originalChainList) {
    // Fetch the RPCs and common contracts
    let defaultRpcs = []
    let contracts = {}

    // We use the embedded RPCs of chainid.network and Viem
    defaultRpcs = originalChain.rpc.filter(rpc =>
      // Not containing a var such as https://mainnet.infura.io/v3/${INFURA_API_KEY}
      /\$\{[A-Z_]+\}/.test(rpc) == false &&
      // Starting with http[s]:// only
      /^http[s]?:\/\//.test(rpc)
    )

    // If the chain is available in the viem.sh inventory, APPEND its endpoints
    // after the curated ones: the list in chainlist.js is probed and ordered by
    // this project (first endpoint verified with eth_blockNumber, CORS-enabled
    // providers preferred), so it must win over viem's defaults. viem endpoints
    // remain as extra fallback candidates.
    const viemChain = viemChainsById.get(originalChain.chainId) || null
    if(viemChain) {
      defaultRpcs = [...new Set([...defaultRpcs, ...viemChain.rpcUrls.default.http])]
      if(viemChain?.contracts?.ensRegistry) {
        contracts.ensRegistry = {
          address: viemChain.contracts.ensRegistry.address
        }
      }
    }

    // Final manual override: none. Per-chain endpoint lists are maintained in
    // chainlist.js; hardcoding them again here silently discarded the curated
    // entries (and reintroduced endpoints that had already been dropped there).

    // Promote the gethfs-cli endpoint (if any) to the front so it is tried
    // first
    const gethfsRpc = gethfsCuratedRpcs.get(originalChain.chainId)
    if(gethfsRpc !== undefined) {
      defaultRpcs = [gethfsRpc, ...defaultRpcs.filter(rpc => rpc !== gethfsRpc)]
    }

    let newChain = {
      id: originalChain.chainId,
      name: originalChain.name,
      shortName: originalChain.shortName,
      rpcUrls: defaultRpcs,
      contracts: contracts,
    }
    chainList.push(newChain)
  }

  return chainList
}


export { getDefaultChainList }