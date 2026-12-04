import mime from 'mime';
import { parseAbiParameter } from 'viem';

import { getEligibleDomainNameResolver, resolveDomainName } from '../name-service/index.js'


async function parseAutoUrl(result, path, chainClient) {
  // If "/" is called, call the contract with empty calldata
  if(path === undefined || path == "") {
    result.contractCallMode = 'calldata'
    result.calldata = '0x'
    return
  }

  result.contractCallMode = 'method';

  // Separate path from search params
  let matchResult = path.match(/^(?<pathname>[^?]*)([?](?<searchParams>.*))?$/)
  if(matchResult == null) {
    throw new Error("Failed basic parsing of the path");
  }
  let pathname = matchResult.groups.pathname
  let pathnameParts = pathname.split('/')  
  let searchParams = new URLSearchParams(matchResult.groups.searchParams);

  if(pathname == '' || pathname == '/') {
    // No method segment ("/", "/?returns=..." or "web3://addr?query"): the
    // contract is called with empty calldata, and the query parameters
    // (?returns=, ERC-7087 mime overrides) still apply below.
    result.contractCallMode = 'calldata'
    result.calldata = '0x'
  }
  else {
    // Determine mime, if set
    let argValueParts = pathnameParts[pathnameParts.length - 1].split('.')
    if(argValueParts.length > 1) {
      let specifiedMimeType = mime.getType(argValueParts[argValueParts.length - 1])
      if(specifiedMimeType != null) {
        result.contractReturnProcessingOptions.mimeType = specifiedMimeType
      }
    }

    // Determine method name
    let methodName = pathnameParts[1];
    if(methodName == undefined || methodName.match(/^[a-zA-Z$_][a-zA-Z0-9$_]*$/) == null) {
      throw new Error("Invalid method name");
    }
    result.methodName = methodName;

    // Determine args
    pathnameParts = pathnameParts.slice(2)
    for(let i = 0; i < pathnameParts.length; i++) {
      let parsedArgument = await parseAutoUrlArgument(pathnameParts[i], chainClient)
      result.methodArgs.push({type: parsedArgument.type})
      result.methodArgValues.push(parsedArgument.value)
    }
  }

  // Handle the return definition
  // We take the last of "returns" or "returnTypes"
  let returnsParam = ""
  for (const [key, value] of searchParams.entries()) {
    if(key == "returns" || key == "returnTypes") {
      returnsParam = value
    }
  }
  if(returnsParam && returnsParam.length >= 2) {
    // When we have a return definition, we returns everything as JSON

    // First and last char must be "(" and ")"
    if(returnsParam.substr(0, 1) != "(" || returnsParam.substr(returnsParam.length - 1) != ")") {
      throw new Error("Invalid returns argument");
    }

    // Decode the return value recursively (tuples)
    let recReturnDecodeFn = function(recReturnDecodeFn, textToDecode, depth = 0) {
      // Guard against pathological nesting (e.g. returns=((((...))))): a URL
      // with thousands of parentheses would otherwise overflow the stack
      if(depth > 32) {
        throw new Error("returns argument is nested too deeply")
      }
      let result = []
  
      // Separate parts
      let parts = []
      if(textToDecode.length > 0) {
        let tupleDeepness = 0
        let lastCommaPos = -1
        for(let i = 0; i < textToDecode.length; i++) {
          if(textToDecode[i] == "(") {
            tupleDeepness++
          }
          else if(textToDecode[i] == ")") {
            tupleDeepness--
          }
          else if(textToDecode[i] == "," && tupleDeepness == 0) {
            parts.push(textToDecode.substr(lastCommaPos + 1, i - lastCommaPos - 1))
            lastCommaPos = i
          }
        }
        parts.push(textToDecode.substr(lastCommaPos + 1))
      }

      // Process parts
      for(let i = 0; i < parts.length; i++) {
        // Look for tuple
        let tupleMatch = parts[i].match(/^\((?<tupleComponents>.+)\)(?<arrayDef>[\[\]0-9]*)$/)
        if(tupleMatch) {
          let tupleComponents = recReturnDecodeFn(recReturnDecodeFn, tupleMatch.groups.tupleComponents, depth + 1)
          // The arrayDef pattern accepts any mix of "[", "]" and digits, so
          // the assembled type can still be invalid ABI ("tuple[]]"). The
          // human-readable parser knows no bare "tuple" type, so validate the
          // original parenthesized text instead: it covers both the components
          // and the array suffix. Without this an invalid "?returns=" only
          // failed later, as a viem error while decoding the contract return.
          try {
            parseAbiParameter(parts[i] + " xx") // " xx" is necessary (name of var)
          }
          catch(err) {
            throw new Error("Invalid returns argument: " + parts[i])
          }
          result.push({type: "tuple" + tupleMatch.groups.arrayDef, components: tupleComponents})
        }
        // Basic type
        else {
          // Check if type is valid. Will throw an error is type is invalid.
          parseAbiParameter(parts[i] + " xx") // " xx" is necessary (name of var)
          result.push({type: parts[i]})
        }
      }

      return result
    }
    let returnsParamTypes = recReturnDecodeFn(recReturnDecodeFn, returnsParam.substr(1, returnsParam.length - 2));

    if(returnsParamTypes.length == 0) {
      // ?returns=() => We returns the raw bytes json-encoded
      result.contractReturnProcessing = 'jsonEncodeRawBytes';
    }
    else {
      // ?returns=(aa,bb) => We json-encode the abi-decoded values
      result.contractReturnProcessing = 'jsonEncodeValues';
      result.contractReturnProcessingOptions.jsonEncodedValueTypes = returnsParamTypes
    }
  }

  // ERC-7087 : Handle the mime override
  // Only if ?returns= was not present
  if(result.contractReturnProcessing == 'decodeABIEncodedBytes') {
    // Several of these could be there, we use the last one
    let mimeFieldName = null;
    let mimeFieldValue = null;

    for (const [fieldName, fieldValue] of searchParams.entries()) {
      if(['mime.content', 'mime.type'/*, 'mime.dataurl'*/].indexOf(fieldName) != -1) {
        mimeFieldName = fieldName
        mimeFieldValue = fieldValue
      }
    }

    // Standard MIME
    if(mimeFieldName == "mime.content") {
      // Validate "type/subtype" with an optional single ",param=value" parameter;
      // tokens only allow word chars plus . + - so garbage cannot slip through.
      if(/^[\w.+-]+\/[\w.+-]+(,[\w.+-]+=[\w.+-]+)?$/.test(mimeFieldValue) == false) {
        throw new Error("Invalid MIME type: " + mimeFieldValue)
      }
      result.contractReturnProcessingOptions.mimeType = mimeFieldValue
    }
    // Filename extension
    else if(mimeFieldName == "mime.type") {
      if(/^[a-zA-Z0-9]+$/.test(mimeFieldValue) == false) {
        throw new Error("Invalid filename extension: " + mimeFieldValue)
      }
      let matchingMimeType = mime.getType(mimeFieldValue)
      if(matchingMimeType != null) {
        result.contractReturnProcessingOptions.mimeType = matchingMimeType
      }
    }
    // Dataurl support to be added later
    // // The result is a data url, we will extract the mime type from there
    // else if(mimeFieldName == "mime.dataurl") {
    //   result.methodReturnIsDataUrl = true
    // }
  }
}

async function parseAutoUrlArgument(argument, chainClient) {
  let result = {
    type: null,
    value: null
  }

  // Locate the <type>!<value> separator on the RAW (still percent-encoded)
  // string: decoding the whole argument first turns a percent-encoded "!"
  // (%21) inside the value into a second separator, so "hello%21world" was
  // read as the type "hello". Only the two halves get decoded, each on its own.
  const separatorIndex = argument.indexOf("!")

  // Type was provided
  if(separatorIndex != -1) {
    result.type = decodeURIComponent(argument.substr(0, separatorIndex))
    let argValueStr = decodeURIComponent(argument.substr(separatorIndex + 1))

    // If there is a number at the right of the type, extract it
    let typeWithoutSize = ""
    let typeSize = 0
    let matchResult = result.type.match(/^(?<typeWithoutSize>[^0-9]+)(?<typeSize>[1-9][0-9]*)$/)
    if(matchResult) {
      typeWithoutSize = matchResult.groups.typeWithoutSize
      typeSize = parseInt(matchResult.groups.typeSize)
    }
    else {
      typeWithoutSize = result.type
    }

    // int, uint, int<x> and uint<x>
    if(typeWithoutSize == "uint" || typeWithoutSize == "int") {
      // uint/int are aliases of uint256/int256
      if(typeSize == 0) {
        typeSize = 256
        result.type = typeWithoutSize + typeSize
      }
      // Type size must be from 8 to 256, by steps of 8
      if(typeSize < 8 || typeSize > 256 || typeSize % 8 != 0) {
        throw new Error("Invalid argument type: " + result.type);
      }

      // Arg value must be numbers only
      if(/^-?[0-9]+$/.test(argValueStr) == false) {
        throw new Error("Argument is not a number: " + argValueStr);
      }
      result.value = BigInt(argValueStr)
      if(typeWithoutSize == "uint" && result.value < 0) {
        throw new Error("Number is negative: " + argValueStr);
      }
    }
    // Bytes and bytes<X>
    else if(typeWithoutSize == "bytes") {
      if(/^0x([0-9a-fA-F][0-9a-fA-F])+$/.test(argValueStr) == false) {
        throw new Error("Argument is not a valid hex string: " + argValueStr)
      }
      // "bytes", no type size
      if(typeSize == 0) {
        result.value = argValueStr
      }
      // "bytesXX", with a type size
      else {
        if(typeSize > 32) {
          throw new Error("Invalid argument type: " + result.type);
        }
        if(argValueStr.substr(2).length != 2 * typeSize) {
          throw new Error("Argument has not the correct size: " + argValueStr);
        }
        result.value = argValueStr
      }
    }
    else if(typeWithoutSize == "address") {
      // ABI addresses carry no length suffix: "address20!..." is a user typo
      // that would end up as an invalid ABI type downstream
      if(typeSize != 0) {
        throw new Error("Invalid argument type: " + result.type);
      }
      // Hex address
      if(/^0x[0-9a-fA-F]{40}$/.test(argValueStr)) {
        result.value = argValueStr
      }
      // Domain name
      else {
        let domainNameResolver = getEligibleDomainNameResolver(argValueStr, chainClient.chain().id)
        if(domainNameResolver) {
          // Will throw an error if failure
          let nameResolution = await resolveDomainName(domainNameResolver, argValueStr, chainClient);
          result.value = nameResolution.resultAddress
        }
        else {
          throw new Error("Unrecognized domain name")
        }
      }
    }
    else if(typeWithoutSize == "string") {
      // Same for "string20!..." (only bytesXX and intXX/uintXX have a size)
      if(typeSize != 0) {
        throw new Error("Invalid argument type: " + result.type);
      }
      result.value = argValueStr
    }
    else if(typeWithoutSize == "bool") {
      if(typeSize != 0) {
        throw new Error("Invalid argument type: " + result.type);
      }
      if(argValueStr != "false" && argValueStr != "true") {
        throw new Error("Argument must be 'true' or 'false'")
      }
      result.value = argValueStr == "true"
    }
    else {
      throw new Error("Unknown type: " + result.type);
    }
  }
  // No type specified : we autodetect (same percent-decoding as the typed branch)
  else {
    let argValueStr = decodeURIComponent(argument)

    // Autodetect uint256
    if(/^[0-9]+$/.test(argValueStr)) {
      result.type = "uint256"
      result.value = BigInt(argValueStr)
    }
    // Autodetect addreess, bytes32, bytes
    else if(/^0x([0-9a-fA-F][0-9a-fA-F])+$/.test(argValueStr)) {
      result.value = argValueStr
      // Determine type
      if(argValueStr.length == 2 + 40) {
        result.type = "address"
      }
      else if(argValueStr.length == 2 + 64) {
        result.type = "bytes32"
      }
      else {
        result.type = "bytes"
      }
    }
    // Fallback autodetection: It must be a domain name
    else {
      let domainNameResolver = getEligibleDomainNameResolver(argValueStr, chainClient.chain().id)
      if(domainNameResolver) {
        result.type = "address"
        // Will throw an error if failure
        let nameResolution = await resolveDomainName(domainNameResolver, argValueStr, chainClient);
        result.value = nameResolution.resultAddress
      }
      else {
        throw new Error("Unrecognized domain name")
      }
    }
  }

  return result;
}

export { parseAutoUrl }
