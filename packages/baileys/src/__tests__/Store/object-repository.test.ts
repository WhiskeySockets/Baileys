import { describe, expect, it } from '@jest/globals'
import { ObjectRepository } from '../../Store/object-repository'

type Label = { id: string; name: string }

describe('ObjectRepository', () => {
	it('stores, finds, counts and deletes entities by id', () => {
		const repo = new ObjectRepository<Label>()
		repo.upsertById('1', { id: '1', name: 'new' })
		repo.upsertById('2', { id: '2', name: 'paid' })
		expect(repo.count()).toBe(2)
		expect(repo.findById('1')).toEqual({ id: '1', name: 'new' })
		expect(repo.findAll().map(label => label.id)).toEqual(['1', '2'])
		expect(repo.deleteById('1')).toBe(true)
		expect(repo.deleteById('1')).toBe(false)
		expect(repo.findById('1')).toBeUndefined()
	})

	it('copies entities on the way in', () => {
		const repo = new ObjectRepository<Label>()
		const label = { id: '1', name: 'new' }
		repo.upsertById('1', label)
		label.name = 'mutated'
		expect(repo.findById('1')!.name).toBe('new')
	})

	it('copies seed entities on the way in', () => {
		const seed = { id: '1', name: 'new' }
		const repo = new ObjectRepository<Label>({ '1': seed })
		seed.name = 'mutated'
		expect(repo.findById('1')!.name).toBe('new')
	})

	it('seeds from a record and serializes to an array', () => {
		const repo = new ObjectRepository<Label>({ '1': { id: '1', name: 'new' } })
		expect(repo.toJSON()).toEqual([{ id: '1', name: 'new' }])
		repo.clear()
		expect(repo.count()).toBe(0)
	})
})
