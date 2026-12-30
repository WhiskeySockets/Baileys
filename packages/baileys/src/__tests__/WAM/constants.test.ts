import { WEB_EVENTS, WEB_GLOBALS } from '../../WAM'

const isInteger = (value: unknown) => Number.isInteger(value)
const isType = (type: unknown) =>
	typeof type === 'string'
		? ['integer', 'number', 'boolean', 'string', 'timer'].includes(type)
		: typeof type === 'object' && type !== null && Object.values(type).every(isInteger)

// the tables are parsed from JSON, so the compiler doesn't check their entries
describe('WAM tables', () => {
	it('has only well-formed events', () => {
		expect(WEB_EVENTS).toHaveLength(313)
		const malformed = WEB_EVENTS.filter(
			({ name, id, props, weight, wamChannel, ...rest }) =>
				!name ||
				!isInteger(id) ||
				!isInteger(weight) ||
				typeof wamChannel !== 'string' ||
				!Object.values(props).every(prop => prop.length === 2 && isInteger(prop[0]) && isType(prop[1])) ||
				Object.keys(rest).some(key => key !== 'privateStatsIdInt')
		)
		expect(malformed).toEqual([])
	})

	it('has only well-formed globals', () => {
		expect(WEB_GLOBALS).toHaveLength(48)
		const malformed = WEB_GLOBALS.filter(
			({ name, id, type, channels }) => !name || !isInteger(id) || !isType(type) || !Array.isArray(channels)
		)
		expect(malformed).toEqual([])
	})

	it('exports plain arrays that can be cloned', () => {
		expect(structuredClone(WEB_EVENTS)).toEqual(WEB_EVENTS)
		expect(structuredClone(WEB_GLOBALS)).toEqual(WEB_GLOBALS)
	})
})
