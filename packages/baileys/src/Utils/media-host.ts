import { URL } from 'url'

// A server-offered host must not point the upload, with its auth, at this machine
// or the local network, and neither may a redirect from one. Custom hosts are the
// caller's own choice and may. Only literal addresses and localhost names are
// recognized: a public name that resolves to a private address is not caught here.
const parseIpv4 = (host: string): [number, number, number, number] | undefined => {
	const parts = host.split('.')
	if (parts.length !== 4 || parts.some(part => !/^\d+$/.test(part))) {
		return undefined
	}

	const octets = parts.map(Number)
	return octets.every(octet => octet <= 255) ? (octets as [number, number, number, number]) : undefined
}

const isPrivateIpv4 = ([a, b, c]: [number, number, number, number]): boolean =>
	a === 0 ||
	a === 10 ||
	a === 127 ||
	(a === 100 && b >= 64 && b <= 127) ||
	(a === 169 && b === 254) ||
	(a === 172 && b >= 16 && b <= 31) ||
	(a === 192 && b === 0 && c === 0) ||
	(a === 192 && b === 0 && c === 2) ||
	(a === 192 && b === 168) ||
	(a === 198 && (b === 18 || b === 19)) ||
	(a === 198 && b === 51 && c === 100) ||
	(a === 203 && b === 0 && c === 113) ||
	a >= 224

const parseIpv6 = (host: string): number[] | undefined => {
	let rest = host
	const embedded = rest.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/)
	if (embedded) {
		const octets = parseIpv4(embedded[2]!)
		if (!octets) {
			return undefined
		}

		rest = `${embedded[1]}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`
	}

	const halves = rest.split('::')
	if (halves.length > 2) {
		return undefined
	}

	const parseHalf = (half: string): number[] | undefined => {
		if (!half) {
			return []
		}

		const groups = half.split(':')
		return groups.every(group => /^[0-9a-f]{1,4}$/.test(group)) ? groups.map(group => parseInt(group, 16)) : undefined
	}

	const head = parseHalf(halves[0]!)
	const tail = halves.length === 2 ? parseHalf(halves[1]!) : []
	if (!head || !tail || head.length + tail.length > 8 || (halves.length === 1 && head.length !== 8)) {
		return undefined
	}

	return [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail]
}

const isPrivateIpv6 = (groups: number[]): boolean => {
	const [a, b, c, d, e, f, g, h] = groups as [number, number, number, number, number, number, number, number]
	if (groups.every(group => group === 0)) {
		return true
	}

	// IPv4-mapped, SIIT and well-known NAT64 addresses carry the IPv4 address
	// in the last 32 bits, and 6to4 carries it in the second and third groups
	if (
		(a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && (f === 0xffff || f === 0)) ||
		(a === 0 && b === 0 && c === 0 && d === 0 && e === 0xffff && f === 0) ||
		(a === 0x0064 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0)
	) {
		return isPrivateIpv4([g >> 8, g & 0xff, h >> 8, h & 0xff])
	}

	if (a === 0x2002) {
		return isPrivateIpv4([b >> 8, b & 0xff, c >> 8, c & 0xff])
	}

	return (
		(a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0 && g === 0 && h === 1) ||
		(a & 0xfe00) === 0xfc00 ||
		(a & 0xffc0) === 0xfe80 ||
		(a & 0xff00) === 0xff00 ||
		(a === 0x0100 && b === 0 && c === 0 && d === 0) ||
		(a === 0x2001 && b === 0x0db8) ||
		(a === 0x2001 && (b & 0xfff0) === 0x0010) ||
		(a === 0x2001 && (b & 0xfff0) === 0x0020) ||
		(a === 0x0064 && b === 0xff9b && c === 0x0001) ||
		(a === 0x2001 && b === 0x0002) ||
		(a & 0xffc0) === 0xfec0 ||
		(a === 0x2001 && b === 0x0000) ||
		(a === 0x3fff && (b & 0xf000) === 0)
	)
}

export const isPrivateUploadHostname = (hostname: string): boolean => {
	let host = hostname.trim().toLowerCase()
	if (host.startsWith('[')) {
		const end = host.indexOf(']')
		host = (end > 0 ? host.slice(1, end) : host).replace(/%.*$/, '')
	} else {
		// the root dot sits before the port in 'localhost.:8443', so the port
		// comes off first; stripping dots first would leave 'localhost.:8443'
		// looking like a public name
		if ((host.match(/:/g) ?? []).length === 1) {
			host = host.slice(0, host.indexOf(':'))
		}

		// index scan, not a trailing-dot regex: a redirect Location of
		// nothing but dots made that replace quadratic
		let hostEnd = host.length
		while (hostEnd > 0 && host[hostEnd - 1] === '.') {
			hostEnd--
		}

		host = host.slice(0, hostEnd)
	}

	// the /etc/hosts IPv6 aliases resolve to loopback or link-local
	// addresses just as 'localhost' does
	const localNames = [
		'localhost',
		'ip6-localhost',
		'ip6-loopback',
		'ip6-localnet',
		'ip6-mcastprefix',
		'ip6-allnodes',
		'ip6-allrouters',
		'ip6-allhosts'
	]
	if (localNames.some(name => host === name || host.endsWith(`.${name}`))) {
		return true
	}

	const ipv4 = parseIpv4(host)
	if (ipv4) {
		return isPrivateIpv4(ipv4)
	}

	const ipv6 = host.includes(':') ? parseIpv6(host) : undefined
	return !!ipv6 && isPrivateIpv6(ipv6)
}

export const normalizeUploadHostname = (hostname: unknown): string | undefined => {
	if (typeof hostname !== 'string') {
		return undefined
	}

	// the result is the dedup key, the custom-host suppression key and the URL
	// authority at once, so equivalent spellings must canonicalize here:
	// case, one root dot and the explicit https default port name the same
	// host, and an IPv6 literal names the same host expanded or compressed
	if (hostname.length > 4096) {
		return undefined
	}

	// a non-ASCII host is refused before lowercasing can fold the Kelvin
	// sign to an ASCII 'k' and canonicalize it past the IDNA rejection
	if (/[^\x00-\x7f]/.test(hostname)) {
		return undefined
	}

	const normalized = hostname.trim().toLowerCase()
	if (!normalized || normalized.length > 320 || /[\s/@?#]/.test(normalized)) {
		return undefined
	}

	if (normalized.startsWith('[')) {
		// only the bracketed form may take URL's rewriting (compression,
		// embedded dotted-quad to hex groups); a zone id, a leading-zero or
		// empty port, or anything after the bracket is not a host we accept.
		// One root dot after the bracket or port is the same host, as before
		const bracketCandidate = normalized.replace(/\.$/, '')
		const bracketed = bracketCandidate.match(/^\[[^\]]+\](?::(\d+))?$/)
		if (
			!bracketed ||
			bracketCandidate.includes('%') ||
			(bracketed[1] && (bracketed[1] === '0' || bracketed[1] !== String(Number(bracketed[1]))))
		) {
			return undefined
		}

		try {
			return new URL(`https://${bracketCandidate}`).host
		} catch {
			return undefined
		}
	}

	// a root dot after the port ('example.com:8443.') names the same host too;
	// strip it before looking for the port, or the dots before the port in
	// 'example.com..:8443.' would escape the repeated-dot rejection below
	const withoutPortDot = /:\d+\.$/.test(normalized) ? normalized.slice(0, -1) : normalized

	// strip exactly one root dot from the host portion, which sits before the
	// port in 'example.com.:8443'; a second one ('example.com..') is rejected
	// rather than canonicalized, as are alternate IPv4 forms, unicode dots,
	// IDNA and percent-encoded names, which the strict comparison below
	// catches because URL would rewrite them into a different host string
	const withPort = withoutPortDot.match(/^(.*):(\d+)$/)
	let hostPart = withPort ? withPort[1]! : withoutPortDot
	if (hostPart.endsWith('.')) {
		hostPart = hostPart.slice(0, -1)
	}

	if (
		!hostPart ||
		hostPart.endsWith('.') ||
		!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(hostPart)
	) {
		return undefined
	}

	if (withPort?.[2] === '0') {
		return undefined
	}

	const candidate = withPort ? `${hostPart}:${withPort[2]}` : hostPart
	try {
		const { host } = new URL(`https://${candidate}`)
		// URL drops the explicit https default port, so host:443 canonicalizes to host
		return host === candidate || `${host}:443` === candidate ? host : undefined
	} catch {
		return undefined
	}
}

export const isValidUploadHostname = (hostname: unknown): hostname is string => !!normalizeUploadHostname(hostname)
