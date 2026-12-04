import { ensResolveDomainName, ensResolveDomainNameInclErc6821 } from './ens.js'
import { linageeResolveDomainName, linageeResolveDomainNameInclErc6821 } from './linagee.js'

// For a given domain and chain, return a eligible resolver (ens, ...)
const getEligibleDomainNameResolver = (domainName, chainId) => {
  let result = null;

  if(typeof domainName != 'string') {
    return result;
  }
  // Domain names are case-insensitive; normalize before suffix matching so
  // e.g. "NAME.ETH" is resolvable (ensNormalize handles the rest afterwards).
  const normalizedDomainName = domainName.toLowerCase();

  if(normalizedDomainName.endsWith('.eth') && [1, 11155111].includes(chainId)) {
    result = "ens";
  }
  else if(normalizedDomainName.endsWith('.og') && [1].includes(chainId)) {
    result = "linagee";
  }

  return result;
}

// Attempt resolution of the domain name
// Must return an exception if failure
const resolveDomainName = async (domainNameResolver, domainName, chainClient, signal = undefined) => {
  let result = null;

  // ENS
  if(domainNameResolver == "ens") {
    result = ensResolveDomainName(domainName, chainClient, signal)
  }
  else if(domainNameResolver == "linagee") {
    result = linageeResolveDomainName(domainName, chainClient, signal)
  }
  else {
    throw new Error("Unknown resolver");
  }

  return result;
}

// Follow ERC-6821 for plain-address contentcontract TXT records. EIP-3770
// short-name-prefixed addresses are not supported.
const resolveDomainNameInclErc6821 = async (domainNameResolver, domainName, chainClient, signal = undefined) => {
  let result = null

  // ENS
  if(domainNameResolver == "ens") {
     result = ensResolveDomainNameInclErc6821(domainName, chainClient, signal)
  }
  // Linagee
  else if(domainNameResolver == "linagee") {
    result = linageeResolveDomainNameInclErc6821(domainName, chainClient, signal)
  }
  else {
    throw new Error("Unknown resolver");
  }

  return result;
}


export { getEligibleDomainNameResolver, resolveDomainName, resolveDomainNameInclErc6821 };