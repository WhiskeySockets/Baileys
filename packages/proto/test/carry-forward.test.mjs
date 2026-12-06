import assert from 'node:assert/strict'
import { test } from 'node:test'

import { carryForward, splitTopLevel } from '../scripts/carry-forward.mjs'

const header = 'syntax = "proto3";\npackage proto;\n\n/// WhatsApp Version: 2.3000.2'
const a = 'message A {\n    optional uint32 x = 1;\n}'
const b = 'enum B {\n    ZERO = 0;\n}'
const c = 'message C {\n    optional B b = 1;\n}'

test('keeps top-level types the new revision no longer has, marked and sorted', () => {
	const previous = `${header}\n\n${a}\n\n${b}\n\n${c}\n`
	const next = `${header}\n\n${a}\n`
	const { schema, kept } = carryForward(previous, next, 2)
	assert.deepEqual(kept, ['B', 'C'])
	assert.equal(
		schema,
		`${header}\n\n${a}\n\n/// Not in WhatsApp Web since revision 2.\n${b}\n\n/// Not in WhatsApp Web since revision 2.\n${c}\n`
	)
})

test('keeps the first revision a type went missing in', () => {
	const previous = `${header}\n\n${a}\n\n/// Not in WhatsApp Web since revision 1.\n${b}\n`
	const { schema, kept } = carryForward(previous, `${header}\n\n${a}\n`, 2)
	assert.deepEqual(kept, ['B'])
	assert.match(schema, /since revision 1\.\nenum B/)
	assert.doesNotMatch(schema, /since revision 2/)
})

test('takes the new definition when a type comes back', () => {
	const previous = `${header}\n\n/// Not in WhatsApp Web since revision 1.\n${a}\n`
	const back = 'message A {\n    optional uint32 x = 1;\n    optional uint32 y = 2;\n}'
	const { schema, kept } = carryForward(previous, `${header}\n\n${back}\n`, 2)
	assert.deepEqual(kept, [])
	assert.equal(schema, `${header}\n\n${back}\n`)
	assert.equal(splitTopLevel(schema).blocks.get('A').since, undefined)
})

test('splits and joins the shipped schema without changing it', async () => {
	const { readFileSync } = await import('node:fs')
	const { joinTopLevel } = await import('../scripts/carry-forward.mjs')
	const source = readFileSync(new URL('../WAProto.proto', import.meta.url), 'utf8')
	const { header, blocks } = splitTopLevel(source)
	assert.equal(joinTopLevel(header, [...blocks.values()]), source)
})

test('a major drops the kept types', async () => {
	const { joinTopLevel } = await import('../scripts/carry-forward.mjs')
	const { schema } = carryForward(`${header}\n\n${a}\n\n${b}\n`, `${header}\n\n${a}\n`, 2)
	const { header: head, blocks } = splitTopLevel(schema)
	assert.equal(joinTopLevel(head, [...blocks.values()].filter(block => !block.since)), `${header}\n\n${a}\n`)
})
