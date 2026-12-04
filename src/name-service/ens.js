import { normalize as ensNormalize, namehash } from 'viem/ens'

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
  const getTextAbi = [{
    type: 'function',
    name: 'text',
    inputs: [{type: 'bytes32'}, {type: 'string'}],
    outputs: [{type: 'string'}],
    stateMutability: 'view',
  }];
  // Old resolvers may not implement text(): treat a failing call as "no
  // contentcontract TXT record" and fall through to direct addr() resolution
  // instead of failing the whole lookup
  try {
    result.erc6821ContentContractTxtCall.result = await chainClient.callContract({
      abi: getTextAbi,
      contractAddress: result.erc6821ContentContractTxtCall.contractAddress,
      functionName: 'text',
      args: [nameHash, "contentcontract"]
    }, signal)
    result.erc6821ContentContractTxt = result.erc6821ContentContractTxtCall.result.decodedResult
  }
  catch(err) {/** no text() support: resolutionType stays direct */}

  // contentcontract TXT case
  if(result.erc6821ContentContractTxt) {
    result.resolutionType = 'contentContractTxt'

    // Only a plain address is supported. EIP-3770 short-name-prefixed
    // addresses are intentionally rejected rather than switching chains.
    if(/^0x[0-9a-fA-F]{40}$/.test(result.erc6821ContentContractTxt) == false) {
      throw new Error("Invalid address in contentcontract TXT record")
    }
    result.resultAddress = result.erc6821ContentContractTxt;
  }
  // No contentcontract TXT
  else {
    result.resolutionType = 'direct'

    result.resolveNameCall = await ensResolveDomainNameWithResolver(nameHash, chainClient, result.fetchNameResolverCall.result.decodedResult, signal)
    result.resultAddress = result.resolveNameCall.result.decodedResult
  }

  return result
}

const ensResolveDomainName = async (domainName, chainClient, signal = undefined) => {
  let result = {
    resolver: 'ens',
    resolverChainId: chainClient.chain().id,
    resolvedName: null,
    // The call to get the domain resolver
    fetchNameResolverCall: null,
    // The call for domain resolution
    resolveNameCall: null,
    // The actual result of the resolution
    resultAddress: null,
  }

  // We normalize the domain name
  result.resolvedName = ensNormalize(domainName)

  // Get resolver for this domain name
  const nameHash = namehash(result.resolvedName)
  result.fetchNameResolverCall = await ensGetDomainNameResolver(nameHash, chainClient, signal)

  // Get address
  result.resolveNameCall = await ensResolveDomainNameWithResolver(nameHash, chainClient, result.fetchNameResolverCall.result.decodedResult)
  result.resultAddress = result.resolveNameCall.result.decodedResult

  return result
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

  const getResolverAbi = [{
    type: 'function',
    name: 'resolver',
    inputs: [{type: 'bytes32'}],
    outputs: [{type: 'address'}],
    stateMutability: 'view',
  }];

  result.result = await chainClient.callContract({
    abi: getResolverAbi,
    contractAddress: result.contractAddress,
    functionName: 'resolver',
    args: [domainNameHash]
  }, signal)

  // An unregistered name has resolver 0x0; calling text()/addr() on it would
  // hit an EOA and fail later with a cryptic ABI decode error
  if(result.result.decodedResult == null || result.result.decodedResult == "0x0000000000000000000000000000000000000000") {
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

  const getAddressAbi = [{
    type: 'function',
    name: 'addr',
    inputs: [{type: 'bytes32'}],
    outputs: [{type: 'address'}],
    stateMutability: 'view',
  }];

  result.result = await chainClient.callContract({
    abi: getAddressAbi,
    contractAddress: result.contractAddress,
    functionName: 'addr',
    args: [domainNameHash]
  }, signal)

  if(result.result.decodedResult == null || result.result.decodedResult == "0x0000000000000000000000000000000000000000") {
    throw new Error("Unable to resolve the argument as an ethereum .eth address")
  }
  
  return result;
}

export { ensResolveDomainName, ensResolveDomainNameInclErc6821 };