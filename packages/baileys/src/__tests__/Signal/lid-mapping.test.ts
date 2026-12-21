import { jest } from '@jest/globals'
import P from 'pino'
import { LIDMappingStore } from '../../Signal/lid-mapping'
import type {
	LIDMapping,
	SignalDataTypeMap,
	SignalKeyStoreWithRecordTransaction,
	SignalKeyStoreWithTransaction
} from '../../Types'

const HOSTED_DEVICE_ID = 99

const mockKeys: jest.Mocked<SignalKeyStoreWithRecordTransaction> = {
	get: jest.fn<SignalKeyStoreWithTransaction['get']>() as any,
	set: jest.fn<SignalKeyStoreWithTransaction['set']>(),
	transaction: jest.fn<SignalKeyStoreWithTransaction['transaction']>(async (work: () => any) => await work()) as any,
	transactWith: jest.fn<SignalKeyStoreWithRecordTransaction['transactWith']>(
		async (_scope, work) => await work()
	) as any,
	isInTransaction: jest.fn<SignalKeyStoreWithTransaction['isInTransaction']>()
}
const logger = P({ level: 'silent' })

describe('LIDMappingStore', () => {
	const mockPnToLIDFunc = jest.fn<(jids: string[]) => Promise<LIDMapping[] | undefined>>()
	let lidMappingStore: LIDMappingStore

	beforeEach(() => {
		jest.clearAllMocks()
		lidMappingStore = new LIDMappingStore(mockKeys, logger, mockPnToLIDFunc)
	})

	describe('getPNForLID', () => {
		it('should correctly map a standard LID with a hosted device ID back to a standard PN with a hosted device', async () => {
			const lidWithHostedDevice = `12345:${HOSTED_DEVICE_ID}@lid`
			const pnUser = '54321'

			// @ts-ignore
			mockKeys.get.mockResolvedValue({ [`12345_reverse`]: pnUser } as SignalDataTypeMap['lid-mapping'])

			const result = await lidMappingStore.getPNForLID(lidWithHostedDevice)
			expect(result).toBe(`${pnUser}:${HOSTED_DEVICE_ID}@s.whatsapp.net`)
		})

		it('should return null if no reverse mapping is found', async () => {
			const lid = 'nonexistent@lid'

			// @ts-ignore
			mockKeys.get.mockResolvedValue({} as SignalDataTypeMap['lid-mapping']) // Simulate not found in DB

			const result = await lidMappingStore.getPNForLID(lid)
			expect(result).toBeNull()
		})
	})

	describe('getLIDsForPNs without USync', () => {
		// getUSyncDevices relies on this to tell new mappings from known ones before storing
		it('returns only locally stored mappings and never calls USync', async () => {
			// @ts-ignore
			mockKeys.get.mockResolvedValue({ '111': '900' })

			const result = await lidMappingStore.getLIDsForPNs(['111@s.whatsapp.net', '112@s.whatsapp.net'], {
				useUSync: false
			})
			expect(result).toEqual([{ pn: '111@s.whatsapp.net', lid: '900@lid' }])
			expect(mockPnToLIDFunc).not.toHaveBeenCalled()
		})
	})

	describe('storeLIDPNMappings', () => {
		it.each([
			['900:99@hosted.lid', '111@s.whatsapp.net'],
			['111@s.whatsapp.net', '900:99@hosted.lid'],
			['111@s.whatsapp.net', '900@lid'],
			['900@hosted.lid', '111@hosted']
		])('stores %s and %s by user in the correct direction', async (lid, pn) => {
			mockKeys.get.mockResolvedValue({})
			await lidMappingStore.storeLIDPNMappings([{ lid, pn }])

			expect(mockKeys.set).toHaveBeenCalledWith({ 'lid-mapping': { '111': '900', '900_reverse': '111' } })
			expect(await lidMappingStore.getLIDForPN('111@s.whatsapp.net')).toBe('900@lid')
			expect(await lidMappingStore.getLIDForPN('111:99@hosted')).toBe('900:99@hosted.lid')
			expect(await lidMappingStore.getPNForLID('900:99@hosted.lid')).toBe('111:99@hosted')
			expect(await lidMappingStore.getPNForLID('900@lid')).toBe('111:0@s.whatsapp.net')
		})

		it('resolves a hosted LID from a stored reverse mapping with an empty cache', async () => {
			mockKeys.get.mockResolvedValue({ '900_reverse': '111' })
			expect(await lidMappingStore.getPNForLID('900:99@hosted.lid')).toBe('111:99@hosted')
		})

		it('rejects pairs without exactly one LID and one phone number', async () => {
			await lidMappingStore.storeLIDPNMappings([
				{ lid: '900@lid', pn: '901@hosted.lid' },
				{ lid: '111@hosted', pn: '112@s.whatsapp.net' },
				{ lid: '900@hosted.lid', pn: '123@g.us' }
			])
			expect(mockKeys.set).not.toHaveBeenCalled()
		})

		it('skips the write when every pair is already stored', async () => {
			// @ts-ignore
			mockKeys.get.mockResolvedValue({ '111': '900' })

			await lidMappingStore.storeLIDPNMappings([{ lid: '900@lid', pn: '111@s.whatsapp.net' }])
			expect(mockKeys.set).not.toHaveBeenCalled()
		})

		it('writes only the new or changed pairs', async () => {
			// @ts-ignore
			mockKeys.get.mockResolvedValue({ '111': '900', '112': '800' })

			await lidMappingStore.storeLIDPNMappings([
				{ lid: '900@lid', pn: '111@s.whatsapp.net' },
				{ lid: '901@lid', pn: '112@s.whatsapp.net' },
				{ lid: '999@lid', pn: '113@s.whatsapp.net' }
			])
			expect(mockKeys.set).toHaveBeenCalledWith({
				'lid-mapping': { '112': '901', '901_reverse': '112', '113': '999', '999_reverse': '113' }
			})
		})
	})
})
