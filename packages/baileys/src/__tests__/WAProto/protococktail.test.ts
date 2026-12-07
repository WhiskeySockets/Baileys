import { proto as packageProto } from 'protococktail'
import { proto as legacyProto } from '../../../WAProto/index.js'
import { proto } from '../../index'

describe('Baileys protobuf exports', () => {
	it('exposes the protococktail namespace through both entry points', () => {
		expect(proto).toBe(packageProto)
		expect(legacyProto).toBe(packageProto)
		expect(typeof proto.Message.encode).toBe('function')
	})
})
