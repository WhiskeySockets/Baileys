// Where WhatsApp Web modules come from.
//
//   live:   web.whatsapp.com/sw.js -> the bootstrap script. Holds the modules needed at startup;
//           most WAM events and Relay operations load later and are missing from it.
//   cellar: a cellar bundle (~/.cellar/bundles/whatsapp-<revision>), one module per file, with
//           every module of that revision.
//
// Both return { revision, source, complete, names, get(name) }. `complete` says whether lazily
// loaded modules are included; extractors use it to decide between replacing and merging data.

import { readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { findModules } from './static-eval.mjs'

const HEADERS = {
	'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:100.0) Gecko/20100101 Firefox/100.0',
	'Sec-Fetch-Dest': 'script',
	'Sec-Fetch-Mode': 'no-cors',
	'Sec-Fetch-Site': 'same-origin',
	Referer: 'https://web.whatsapp.com/',
	Accept: '*/*',
	'Accept-Language': 'en-US,en;q=0.5'
}

const fetchText = async url => {
	const response = await fetch(url, { headers: HEADERS })
	if (!response.ok) throw new Error(`GET ${url} failed with status ${response.status}`)
	return response.text()
}

export const liveSource = async () => {
	const serviceWorker = await fetchText('https://web.whatsapp.com/sw.js')
	const revision = Number(serviceWorker.match(/client_revision\\":(\d+),/)?.[1])
	if (!revision) throw new Error('client_revision not found in sw.js')

	const scripts = serviceWorker.replaceAll('/*BTDS*/', '').match(/(?<=importScripts\(["'])(.*?)(?=["']\);)/g)
	if (!scripts?.length) throw new Error('bootstrap script URL not found in sw.js')
	const url = new URL(scripts[0].replaceAll('\\', '')).href
	console.error(`Found source JS URL: ${url}`)

	const modules = findModules(await fetchText(url))
	return {
		revision,
		source: url,
		complete: false,
		names: [...modules.keys()],
		get: name => modules.get(name)
	}
}

export const cellarSource = spec => {
	const dir = /^\d+$/.test(spec) ? join(homedir(), '.cellar', 'bundles', `whatsapp-${spec}`) : resolve(spec)
	const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))
	const revision = Number(manifest.bundle.match(/(\d+)$/)?.[1])
	if (!revision) throw new Error(`cannot read the revision from ${dir}/manifest.json`)

	const moduleDir = join(dir, 'modules')
	// `Foo~alt-<hash>.js` files are alternative builds of `Foo`; the plain file is the one shipped.
	const names = readdirSync(moduleDir)
		.filter(f => f.endsWith('.js') && !f.includes('~'))
		.map(f => f.slice(0, -3))
	const known = new Set(names)
	const cache = new Map()
	const get = name => {
		if (!known.has(name)) return undefined
		if (!cache.has(name)) {
			cache.set(name, findModules(readFileSync(join(moduleDir, `${name}.js`), 'utf8')).get(name))
		}

		return cache.get(name)
	}

	return { revision, source: `cellar:${manifest.bundle}`, complete: true, names, get }
}

export const openSource = ({ cellar }) => (cellar ? cellarSource(cellar) : liveSource())
