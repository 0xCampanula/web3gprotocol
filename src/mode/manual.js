import { stringToHex } from 'viem';
import { splitPathAndQuery, mimeTypeFromPath } from './common.js';

function parseManualUrl(result, path) {
  // Path must be at least "/"
  if(path === undefined || path == "") {
    path = "/";
  }

  // Mime type : by default HTML, but the extension of path can override
  result.contractReturnProcessingOptions.mimeType = 'text/html';
  const {pathname} = splitPathAndQuery(path)
  const specifiedMimeType = mimeTypeFromPath(pathname)
  if(specifiedMimeType != null) {
    result.contractReturnProcessingOptions.mimeType = specifiedMimeType
  }

  // We are sending the path as calldata
  let callData = stringToHex(path)

  result.contractCallMode = 'calldata'
  result.calldata = callData
}

export { parseManualUrl }
