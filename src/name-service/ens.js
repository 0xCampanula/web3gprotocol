import { normalize as ensNormalize, namehash } from 'viem/ens'
import { isContractLevelFailure } from '../chains/client.js'
import { parseContentContractRecord } from './content-contract-record.js'

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"

// Minimal ENS ABIs, hoisted: they are constant, and every resolution used to
// rebuild the same arrays per call.
const ensTextAbi = [{type: 'function', name: 'text', inputs: [{type: 'bytes32'}, {type: 'string'}], outputs: [{type: 'string'}], stateMutability: 'view'}]
const ensResolverAbi = [{type: 'function', name: 'resolver', inputs: [{type: 'bytes32'}], outputs: [{type: 'address'}], stateMutability: 'view'}]
const ensAddrAbi = [{type: 'function', name: 'addr', inputs: [{type: 'bytes32'}], outputs: [{type: 'address'}], stateMutability: 'view'}]

const ensResolveDomainNameInclErc6821 = async (domainName, chainClient, signal = undefined) => {
  let result = {
    resolver: 'ens',
    resolverChainId: chainClient.chain().id,
    // The name about ot be resolved
    resolvedName: null,
    // The optional call to get the domain resolver (ENS does that)
    fetchNameResolverCall: null,
    // The call for the TXT record for the ERC-6821 record
    erc6821ContentContractTxtCall: null,
    // The optional call for domain resolution (unused if ERC-6821 resolution is successful)
    resolveNameCall: null,
    // Enum, possibilities are
    // - direct: Direct domain name to address translation
    // - contentContractTxt: ERC-6821 resolution via the contentcontract TXT record
    resolutionType: null,
    // If resolutionType is erc6821, contains the content of the TXT record
    erc6821ContentContractTxt: null,
    // EIP-3770 short name carried by that record, when it had one. The chain id
    // it stands for is resolved by the Client, which owns the chain list.
    erc6821ChainShortName: null,
    // Result of the resolution
    resultAddress: null,
    resultChainId: null,
  }

  // We normalize the domain name
  result.resolvedName = ensNormalize(domainName)

  // Get resolver for this domain name
  const nameHash = namehash(result.resolvedName)
  result.fetchNameResolverCall = await ensGetDomainNameResolver(nameHash, chainClient, signal)

  // Get ENS text
  result.erc6821ContentContractTxtCall = {
    contractAddress: result.fetchNameResolverCall.result.decodedResult,
    chainId: chainClient.chain().id,
    result: null
  }
  // Old resolvers may not implement text(): treat a failing call as "no
  // contentcontract TXT record" and fall through to direct addr() resolution
  // instead of failing the whole lookup
  try {
    result.erc6821ContentContractTxtCall.result = await chainClient.callContract({
      abi: ensTextAbi,
      contractAddress: result.erc6821ContentContractTxtCall.contractAddress,
      functionName: 'text',
      args: [nameHash, "contentcontract"]
    }, signal)
    result.erc6821ContentContractTxt = result.erc6821ContentContractTxtCall.result.decodedResult
  }
  catch(err) {
    // Only "the resolver has no such record / no such method" falls through to
    // direct resolution; a transport failure is rethrown instead of being
    // reported later as a resolution failure of the addr() call.
    if(!isContractLevelFailure(err, true)) {
      throw err
    }
  }

  // contentcontract TXT case
  if(result.erc6821ContentContractTxt) {
    result.resolutionType = 'contentContractTxt'

    // A plain address keeps the chain of the URL; an EIP-3770 prefixed one
    // moves the request to the chain it names (ERC-6821), which parseUrl()
    // applies by looking the short name up in its own chain list.
    const record = parseContentContractRecord(result.erc6821ContentContractTxt)
    result.resultAddress = record.address
    result.erc6821ChainShortName = record.chainShortName
  }
  // No contentcontract TXT
  else {
    result.resolutionType = 'direct'

    result.resolveNameCall = await ensResolveDomainNameWithResolver(nameHash, chainClient, result.fetchNameResolverCall.result.decodedResult, signal)
    result.resultAddress = result.resolveNameCall.result.decodedResult
  }

  return result
}

// Address-only resolution (no ERC-6821 TXT lookup), used for the address
// arguments of auto-mode calls: a contentcontract record may point at another
// chain, which an argument must not follow.
const ensResolveDomainName = async (domainName, chainClient, signal = undefined) => {
  const resolvedName = ensNormalize(domainName)
  const nameHash = namehash(resolvedName)
  const fetchNameResolverCall = await ensGetDomainNameResolver(nameHash, chainClient, signal)
  const resolveNameCall = await ensResolveDomainNameWithResolver(nameHash, chainClient, fetchNameResolverCall.result.decodedResult, signal)

  return {
    resolver: 'ens',
    resolverChainId: chainClient.chain().id,
    resolvedName,
    fetchNameResolverCall,
    resolveNameCall,
    resultAddress: resolveNameCall.result.decodedResult,
  }
}

const ensGetDomainNameResolver = async(domainNameHash, chainClient, signal = undefined) => {
  // A custom chain list may lack the ENS registry entry for this chain
  if(chainClient.chain().contracts?.ensRegistry?.address == null) {
    throw new Error("No ENS registry is configured for chain " + chainClient.chain().id)
  }

  let result = {
    contractAddress: chainClient.chain().contracts.ensRegistry.address,
    chainId: chainClient.chain().id,
    result: null
  }

  result.result = await chainClient.callContract({
    abi: ensResolverAbi,
    contractAddress: result.contractAddress,
    functionName: 'resolver',
    args: [domainNameHash]
  }, signal)

  // An unregistered name has resolver 0x0; calling text()/addr() on it would
  // hit an EOA and fail later with a cryptic ABI decode error
  if(result.result.decodedResult == null || result.result.decodedResult == ZERO_ADDRESS) {
    throw new Error("Domain name has no resolver (not registered?)")
  }

  return result;
}

const ensResolveDomainNameWithResolver = async (domainNameHash, chainClient, resolverAddress, signal = undefined) => {
  let result = {
      contractAddress: resolverAddress,
      chainId: chainClient.chain().id,
      result: null
    }

  result.result = await chainClient.callContract({
    abi: ensAddrAbi,
    contractAddress: result.contractAddress,
    functionName: 'addr',
    args: [domainNameHash]
  }, signal)

  if(result.result.decodedResult == null || result.result.decodedResult == ZERO_ADDRESS) {
    throw new Error("Unable to resolve the argument as an ethereum .eth address")
  }
  
  return result;
}

export { ensResolveDomainName, ensResolveDomainNameInclErc6821 };