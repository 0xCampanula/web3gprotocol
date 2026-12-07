import { normalize as ensNormalize } from 'viem/ens'
import { stringToHex, stringToBytes } from 'viem'
import { isContractLevelFailure } from '../chains/client.js'
import { parseContentContractRecord } from './content-contract-record.js'

const linagee = {
  address :"0x6023E55814DC00F094386d4eb7e17Ce49ab1A190",
  abi: [{
    "inputs": [ {"internalType": "bytes32","name": "_name","type": "bytes32"},
                {"internalType": "string","name": "_key","type": "string"}],
    "name": "getTextRecord",
    "outputs": [{"internalType": "string","name": "","type": "string"}],
    "stateMutability": "view",
    "type": "function"},
    {
      "inputs": [{ "internalType": "string", "name": "_domain", "type": "string"}],
      "name": "resolve",
      "outputs": [{ "internalType": "address", "name": "", "type": "address"}],
      "stateMutability": "view",
      "type": "function"
  }],
  domainAsBytes32(domainName){
    // og domains are stored in a bytes32
    //og names must be converted from a string into a bytes hex string without og on the end
    const nameWithoutTld = domainName.slice(0,-3);
    // Length must be checked in bytes: non-ASCII names take more than one
    // byte per UTF-16 code unit
    if(stringToBytes(nameWithoutTld).length > 32)
      throw new Error("Domain too long (32 bytes max for .og)");
    // stringToHex with size 32 already right-pads with zeros
    return stringToHex(nameWithoutTld, {size: 32});
  }
}


const linageeResolveDomainName = async (domainName, chainClient, signal = undefined) => {
  let result = {
    resolver: 'linagee',
    resolverChainId: chainClient.chain().id,
    resolvedName: null,
    // The call for domain resolution
    resolveNameCall: null,
    resultAddress: null,
  }

  // We normalize the domain name
  result.resolvedName = ensNormalize(domainName)

  result.resolveNameCall = {
    contractAddress: linagee.address,
    chainId: chainClient.chain().id,
    result: null,
  }
  result.resolveNameCall.result = await chainClient.callContract({ 
    contractAddress: result.resolveNameCall.contractAddress,
    abi: linagee.abi,
    functionName: "resolve",
    args: [result.resolvedName]
  }, signal);

  if(result.resolveNameCall.result.decodedResult == "0x0000000000000000000000000000000000000000") {
    throw new Error("Unable to resolve the argument as an ethereum .og address")
  }
  result.resultAddress = result.resolveNameCall.result.decodedResult;

  return result
}

const linageeResolveDomainNameInclErc6821 = async (domainName, chainClient, signal = undefined) => {
  let result = {
    resolver: 'linagee',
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
    // EIP-3770 short name carried by that record, when it had one
    erc6821ChainShortName: null,
    // Result of the resolution
    resultAddress: null,
    resultChainId: null,
  }

  // We normalize the domain name
  result.resolvedName = ensNormalize(domainName)

  // Fetch the contentcontract TXT value
  result.erc6821ContentContractTxtCall = {
    contractAddress: linagee.address,
    chainId: chainClient.chain().id,
    result: null
  }
  // Deployments that do not implement getTextRecord() would fail the whole
  // resolution: treat a failing call as "no contentcontract TXT record" and
  // fall through to direct resolve(), like ens.js does with text()
  try {
    result.erc6821ContentContractTxtCall.result = await chainClient.callContract({ 
      contractAddress: result.erc6821ContentContractTxtCall.contractAddress,
      abi: linagee.abi,
      functionName: "getTextRecord",
      args: [linagee.domainAsBytes32(result.resolvedName), 'contentcontract']
    }, signal);
    result.erc6821ContentContractTxt = result.erc6821ContentContractTxtCall.result.decodedResult
  }
  catch(err) {
    // Only "the contract has no such record / no such method" falls through to
    // direct resolution; a transport failure is rethrown instead of being
    // reported later as a resolution failure of resolve().
    if(!isContractLevelFailure(err, true)) {
      throw err
    }
  }

  // contentcontract TXT case
  if(result.erc6821ContentContractTxt) {
    result.resolutionType = 'contentContractTxt'

    // Plain address or EIP-3770 prefixed one, exactly as in ens.js
    const record = parseContentContractRecord(result.erc6821ContentContractTxt)
    result.resultAddress = record.address
    result.erc6821ChainShortName = record.chainShortName
  }
  // No contentcontract TXT
  else {
    result.resolutionType = 'direct'

    let nameResolution = await linageeResolveDomainName(domainName, chainClient, signal);
    result.resultAddress = nameResolution.resultAddress;
  }

  return result
}


export { linageeResolveDomainName, linageeResolveDomainNameInclErc6821 };