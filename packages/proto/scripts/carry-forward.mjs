// Keeps every top-level message and enum of the previous schema that a new revision no longer has.
//
// The live client leaves lazy-loaded modules out of its bootstrap, and WhatsApp also deletes types
// that older consumers (published Baileys releases) still decode. Dropping either would break those
// consumers on a caret update, so a type that disappears keeps its last known definition, marked
// with the revision it went missing in.

const MARKER = /^\/\/\/ Not in WhatsApp Web since revision (\d+)\.$/

/**
 * Splits a schema into its header and its top-level `message`/`enum` blocks, keyed by name. Each
 * block keeps the text that follows it up to the next block, so joining them gives the file back.
 */
export const splitTopLevel = source => {
	const lines = source.split('\n')
	const starts = []
	for (let i = 0; i < lines.length; i++) {
		if (/^(message|enum) \w+ \{/.test(lines[i])) starts.push(i > 0 && MARKER.test(lines[i - 1]) ? i - 1 : i)
	}

	const header = lines.slice(0, starts[0] ?? lines.length).join('\n')
	const blocks = new Map()
	starts.forEach((start, index) => {
		const end = starts[index + 1] ?? lines.length
		const marker = MARKER.exec(lines[start])
		const first = marker ? start + 1 : start
		const name = /^(?:message|enum) (\w+)/.exec(lines[first])[1]
		let close = first
		while (lines[close] !== '}') close++
		blocks.set(name, {
			body: lines.slice(first, close + 1).join('\n'),
			tail: lines.slice(close + 1, end),
			since: marker ? Number(marker[1]) : undefined
		})
	})
	return { header, blocks }
}

const render = ({ body, tail, since }) =>
	[...(since ? [`/// Not in WhatsApp Web since revision ${since}.`] : []), body, ...tail].join('\n')

/** Joins a header and blocks back into a schema. */
export const joinTopLevel = (header, blocks) =>
	`${header}\n${blocks.map(render).join('\n')}`.replace(/\n*$/, '\n')

/**
 * @param {string} previous the schema being replaced
 * @param {string} next the newly extracted schema
 * @param {number} revision the revision `next` came from
 * @returns {{ schema: string, kept: string[] }}
 */
export const carryForward = (previous, next, revision) => {
	const before = splitTopLevel(previous).blocks
	const { header, blocks } = splitTopLevel(next)
	const kept = []
	for (const [name, block] of before) {
		if (blocks.has(name)) continue
		blocks.set(name, { body: block.body, tail: [''], since: block.since ?? revision })
		kept.push(name)
	}

	if (!kept.length) return { schema: next, kept }

	const names = [...blocks.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
	return { schema: joinTopLevel(header, names.map(name => blocks.get(name))), kept }
}
