import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { SignalKeyStore } from '../../Types'
import { makeGroupHistoryStore } from '../../Utils/group-history-store'
import { useMultiFileAuthState } from '../../Utils/use-multi-file-auth-state'

const GROUP = '120363000000000000@g.us'

const memoryKeys = () => {
	const data: Record<string, Record<string, unknown>> = {}
	const keys = {
		get: async (type: string, ids: string[]) =>
			Object.fromEntries(ids.filter(id => data[type]?.[id] !== undefined).map(id => [id, data[type]![id]])),
		set: async (set: Record<string, Record<string, unknown>>) => {
			for (const [type, values] of Object.entries(set)) {
				for (const [id, value] of Object.entries(values)) {
					data[type] ||= {}
					if (value === null) delete data[type]![id]
					else data[type]![id] = value
				}
			}
		}
	}
	return { data, keys: keys as unknown as SignalKeyStore }
}

describe('group history store', () => {
	it('records receivers by user, never downgrades history_sent and forgets members who leave', async () => {
		const { data, keys } = memoryKeys()
		const store = makeGroupHistoryStore(keys)
		await store.markReceivers(GROUP, ['111@lid', '222@lid'], 'history_sent')
		await store.markReceivers(GROUP, ['111:3@lid', '333@lid'], 'notice_sent')
		expect(await store.getReceiverState(GROUP, '111@lid')).toBe('history_sent')
		expect(await store.getReceiverState(GROUP, '333@lid')).toBe('notice_sent')
		expect(await store.getReceiverState(GROUP, '444@lid')).toBeUndefined()

		await store.removeReceivers(GROUP, ['111@lid', '222@lid', '333@lid'])
		expect(await store.getReceiverState(GROUP, '111@lid')).toBeUndefined()
		expect(data['group-history']?.[GROUP]).toBeUndefined()
	})

	it('keeps one imported bundle per membership', async () => {
		const { keys } = memoryKeys()
		const store = makeGroupHistoryStore(keys)
		await store.markImported(GROUP, { id: 'B1', sender: '555@lid', t: 1 })
		expect((await store.get(GROUP)).imported?.id).toBe('B1')
		await store.clearImported(GROUP)
		expect((await store.get(GROUP)).imported).toBeUndefined()
	})

	it('survives a restart with useMultiFileAuthState', async () => {
		const dir = join(tmpdir(), `baileys-group-history-${Date.now()}`)
		try {
			const first = await useMultiFileAuthState(dir)
			await makeGroupHistoryStore(first.state.keys).markReceivers(GROUP, ['111@lid'], 'history_sent')
			await makeGroupHistoryStore(first.state.keys).markImported(GROUP, { id: 'B1', sender: '555@lid', t: 1 })

			const second = await useMultiFileAuthState(dir)
			const store = makeGroupHistoryStore(second.state.keys)
			expect(await store.getReceiverState(GROUP, '111@lid')).toBe('history_sent')
			expect((await store.get(GROUP)).imported?.id).toBe('B1')
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})
})
