import mime from 'mime'

// Split a web3 URL path into its pathname and query parameters. The auto and
// manual parsers must agree on where the query starts, so the rule lives here
// instead of being duplicated in both.
const splitPathAndQuery = (path) => {
  const matchResult = path.match(/^(?<pathname>[^?]*)([?](?<searchParams>.*))?$/)
  if(matchResult == null) {
    throw new Error("Failed basic parsing of the path");
  }
  return {
    pathname: matchResult.groups.pathname,
    searchParams: new URLSearchParams(matchResult.groups.searchParams),
  }
}

// Mime type of the extension of the path's last segment ("/a/c.svg" ->
// "image/svg+xml", "/method/json" -> null). Only a real extension counts:
// mime.getType() strips everything up to the last dot OR slash, so a plain
// segment would otherwise be read as an extension and served with its type
// instead of the contract's.
const mimeTypeFromPath = (pathname) => {
  const lastDotIndex = pathname.lastIndexOf('.')
  if(lastDotIndex == -1) {
    return null
  }
  const extension = pathname.substring(lastDotIndex + 1)
  if(extension.length == 0 || extension.includes('/')) {
    return null
  }
  return mime.getType(extension)
}

export { splitPathAndQuery, mimeTypeFromPath }
