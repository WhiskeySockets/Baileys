import { describe, expect, it } from '@jest/globals'
import { proto } from '../../../WAProto/index.js'
import type { KeyPair } from '../../Types'
import { Curve } from '../../Utils/crypto'
import { verifyNoiseCertificateChain } from '../../Utils/noise-handler'

type DetailsInput = { serial?: number | null; issuerSerial?: number | null; key?: Uint8Array | null }

const encodeDetails = ({ serial, issuerSerial, key }: DetailsInput) =>
	proto.CertChain.NoiseCertificate.Details.encode({
		...(serial !== null ? { serial } : {}),
		...(issuerSerial !== null ? { issuerSerial } : {}),
		...(key !== null ? { key } : {}),
		notBefore: 0,
		notAfter: 253_402_300_799
	}).finish()

const sign = (signer: KeyPair, details: Uint8Array) => Buffer.from(Curve.sign(signer.private, details))

const makeChain = () => {
	const root = Curve.generateKeyPair()
	const intermediate = Curve.generateKeyPair()
	const serverStatic = Curve.generateKeyPair()

	const build = (
		opts: {
			intermediateDetails?: DetailsInput
			leafDetails?: DetailsInput
			intermediateSigner?: KeyPair
			leafSigner?: KeyPair
			omitLeaf?: boolean
		} = {}
	) => {
		const intermediateDetails = encodeDetails({
			serial: 1,
			issuerSerial: 0,
			key: intermediate.public,
			...opts.intermediateDetails
		})
		const leafDetails = encodeDetails({ serial: 2, issuerSerial: 1, key: serverStatic.public, ...opts.leafDetails })
		return proto.CertChain.encode({
			intermediate: {
				details: intermediateDetails,
				signature: sign(opts.intermediateSigner ?? root, intermediateDetails)
			},
			...(opts.omitLeaf
				? {}
				: { leaf: { details: leafDetails, signature: sign(opts.leafSigner ?? intermediate, leafDetails) } })
		}).finish()
	}

	return { root, intermediate, serverStatic, build, rootConfig: { publicKey: root.public, serial: 0 } }
}

describe('verifyNoiseCertificateChain', () => {
	it('accepts a chain from the configured root whose leaf is the server static key', () => {
		const { build, serverStatic, rootConfig } = makeChain()

		expect(() => verifyNoiseCertificateChain(build(), serverStatic.public, rootConfig)).not.toThrow()
	})

	it('rejects a chain that is not signed by the WhatsApp root by default', () => {
		const { build, serverStatic } = makeChain()

		expect(() => verifyNoiseCertificateChain(build(), serverStatic.public)).toThrow(/intermediate/)
	})

	it('rejects a valid chain sent next to a different static key', () => {
		const { build, rootConfig } = makeChain()
		const attackerStatic = Curve.generateKeyPair()

		expect(() => verifyNoiseCertificateChain(build(), attackerStatic.public, rootConfig)).toThrow(
			/does not match the server static key/
		)
	})

	it('rejects an intermediate signed by another key', () => {
		const { build, serverStatic, rootConfig } = makeChain()

		expect(() =>
			verifyNoiseCertificateChain(
				build({ intermediateSigner: Curve.generateKeyPair() }),
				serverStatic.public,
				rootConfig
			)
		).toThrow(/intermediate certificate signature invalid/)
	})

	it('rejects a leaf signed by another key', () => {
		const { build, serverStatic, rootConfig } = makeChain()

		expect(() =>
			verifyNoiseCertificateChain(build({ leafSigner: Curve.generateKeyPair() }), serverStatic.public, rootConfig)
		).toThrow(/noise certificate signature invalid/)
	})

	it('rejects an intermediate that names a different issuer', () => {
		const { build, serverStatic, rootConfig } = makeChain()

		expect(() =>
			verifyNoiseCertificateChain(build({ intermediateDetails: { issuerSerial: 7 } }), serverStatic.public, rootConfig)
		).toThrow(/not issued by the root/)
	})

	it('rejects a leaf whose issuer serial is not the intermediate serial', () => {
		const { build, serverStatic, rootConfig } = makeChain()

		expect(() =>
			verifyNoiseCertificateChain(build({ leafDetails: { issuerSerial: 9 } }), serverStatic.public, rootConfig)
		).toThrow(/not issued by the intermediate/)
	})

	it('rejects certificates with missing fields', () => {
		const { build, serverStatic, rootConfig } = makeChain()

		expect(() =>
			verifyNoiseCertificateChain(build({ leafDetails: { serial: null } }), serverStatic.public, rootConfig)
		).toThrow(/missing its serial/)
		expect(() =>
			verifyNoiseCertificateChain(build({ intermediateDetails: { key: null } }), serverStatic.public, rootConfig)
		).toThrow(/missing its key/)
		expect(() => verifyNoiseCertificateChain(build({ omitLeaf: true }), serverStatic.public, rootConfig)).toThrow(
			/invalid noise leaf certificate/
		)
	})

	it('rejects bytes that are not a certificate chain', () => {
		const { serverStatic, rootConfig } = makeChain()

		expect(() =>
			verifyNoiseCertificateChain(Buffer.from([0xff, 0xff, 0xff]), serverStatic.public, rootConfig)
		).toThrow()
	})
})
