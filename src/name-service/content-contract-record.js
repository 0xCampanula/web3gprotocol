// ERC-6821 contentcontract TXT record parser.
//
// The record is either a plain 20-byte address (the contract lives on the chain
// the name was resolved on) or an EIP-3770 short-name-prefixed address
// ("sep:0x..."), which MOVES the request to the named chain.
//
// The short name is returned unresolved on purpose: the chain list belongs to
// the Client (and to whoever configured it), so only that layer can tell
// whether the name is known and reachable. Resolving it here would either
// hard-code a second chain list or silently accept names the client cannot use.

const plainAddressRegex = /^0x[0-9a-fA-F]{40}$/
// EIP-3770: <shortName>:<address>. The registry uses lowercase alphanumerics,
// "-" and "_" in short names ("eth", "sep", "metis-andromeda"), and the record
// is untrusted input, so nothing else is accepted.
const prefixedAddressRegex = /^([A-Za-z0-9][A-Za-z0-9_-]*):(0x[0-9a-fA-F]{40})$/

/**
 * @returns {{address: string, chainShortName: string|null}}
 * @throws when the record is neither a plain address nor an EIP-3770 address
 */
const parseContentContractRecord = (record) => {
  const text = String(record).trim()
  if(plainAddressRegex.test(text)) {
    return {address: text, chainShortName: null}
  }
  const prefixed = prefixedAddressRegex.exec(text)
  if(prefixed != null) {
    return {address: prefixed[2], chainShortName: prefixed[1]}
  }
  throw new Error("Invalid address in contentcontract TXT record: " + text)
}

export { parseContentContractRecord }
