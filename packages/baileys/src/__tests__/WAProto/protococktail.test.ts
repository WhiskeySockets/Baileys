import { readFileSync } from 'fs'
import { createRequire } from 'module'
import { dirname, join } from 'path'
import { proto as packageProto } from 'protococktail'
import { fileURLToPath } from 'url'
import { proto } from '../../../WAProto/index.js'

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

describe('WAProto re-exports protococktail', () => {
	it('exposes the same proto namespace object', () => {
		expect(proto).toBe(packageProto)
		expect(typeof proto.Message.encode).toBe('function')
	})

	it('ships a WAProto.proto identical to the one in protococktail', () => {
		const source = createRequire(join(pkgRoot, 'package.json')).resolve('protococktail/WAProto.proto')
		expect(readFileSync(join(pkgRoot, 'WAProto', 'WAProto.proto'), 'utf8')).toBe(readFileSync(source, 'utf8'))
	})
})
