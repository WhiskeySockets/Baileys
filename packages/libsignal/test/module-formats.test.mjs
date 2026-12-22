import assert from 'node:assert/strict'
import test from 'node:test'
import * as libsignal from 'libsignal'
import * as crypto from 'libsignal/crypto'
import * as curve from 'libsignal/curve'
import * as sessionFormat from 'libsignal/session-format'

test('ESM entry points load and work', async () => {
	assert.equal(typeof libsignal.encrypt, 'function')
	assert.equal(typeof sessionFormat.toTypedRecord, 'function')
	const a = curve.generateKeyPair()
	const b = curve.generateKeyPair()
	assert.deepEqual(curve.calculateAgreement(a.public, b.private), curve.calculateAgreement(b.public, a.private))
	assert.equal(crypto.hmacSha256(new Uint8Array(32), new Uint8Array(1)).length, 32)
	assert.equal(libsignal.addressToString(libsignal.createAddress('a', 1)), 'a.1')
})
