// Lets the Jest suite run under `bun test`.
import * as bunTest from 'bun:test'
import { dirname } from 'node:path'

// Bun stops injecting the test globals into a file that imports '@jest/globals',
// while our tests import only `jest` from there and use the rest as globals.
for (const name of [
	'describe',
	'it',
	'test',
	'expect',
	'beforeAll',
	'beforeEach',
	'afterEach',
	'afterAll'
]) {
	globalThis[name] ??= bunTest[name]
}

const callerDirectory = () => {
	const frame = new Error().stack.split('\n').find(line => /\.(test|spec)\.ts/.test(line))
	return dirname(/\(?(\/[^:)]+)/.exec(frame)[1])
}

// Bun names this `mock.module` and resolves relative paths against the file that calls it, which would be this one.
bunTest.jest.unstable_mockModule ??= (specifier, factory) =>
	bunTest.mock.module(
		specifier.startsWith('.') ? Bun.resolveSync(specifier.replace(/\.js$/, ''), callerDirectory()) : specifier,
		factory
	)
