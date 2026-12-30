import type { NativeFlowButton, PaymentMethod } from '../../Types'
import { buildNativeFlowButton } from '../../Utils/interactive-messages'
import { makePixCode } from '../../Utils/payment-buttons'

const build = (button: NativeFlowButton) => {
	const { name, buttonParamsJson } = buildNativeFlowButton(button)
	return { name, params: JSON.parse(buttonParamsJson!) }
}

const pay = (methods: PaymentMethod[], rest: object = { total: 4990 }) =>
	build({ type: 'review_and_pay', currency: 'BRL', referenceId: 'A1', methods, ...rest })

const pix = { name: 'Loja', key: '+5511999999999', keyType: 'PHONE' as const }
const pixParams = { merchant_name: 'Loja', key: '+5511999999999', key_type: 'PHONE' }
const badRequest = expect.objectContaining({ output: expect.objectContaining({ statusCode: 400 }) })

describe('payment buttons', () => {
	it('builds a Pix key like WhatsApp Web', () => {
		const { name, params } = build({ type: 'pix_key', ...pix, referenceId: 'A1', note: 'Thanks' })
		expect(name).toBe('payment_info')
		expect(params).toMatchObject({
			reference_id: 'A1',
			type: 'physical-goods',
			payment_configuration: 'merchant_categorization_code',
			payment_settings: [{ type: 'pix_static_code', pix_static_code: pixParams }],
			currency: 'BRL',
			total_amount: { value: 0 },
			additional_note: 'Thanks'
		})
	})

	it('asks for an amount without an order', () => {
		const { name, params } = pay([{ type: 'pix_key', ...pix }])
		expect(name).toBe('review_and_pay')
		expect(params.total_amount).toEqual({ value: 4990, offset: 100 })
		// WhatsApp Web treats a missing order as a payment request
		expect(params).not.toHaveProperty('order')
	})

	it.each<[PaymentMethod, object]>([
		[
			{ type: 'pix_code', code: '000201', ...pix },
			{ type: 'pix_dynamic_code', pix_dynamic_code: { code: '000201', ...pixParams } }
		],
		[
			{ type: 'boleto', digitableLine: '03399' },
			{ type: 'boleto', boleto: { digitable_line: '03399' } }
		],
		[
			{ type: 'payment_link', url: 'https://example.com/pay' },
			{ type: 'payment_link', payment_link: { uri: 'https://example.com/pay' } }
		],
		[
			{ type: 'saved_card', lastFourDigits: '1234', credentialId: 'c1' },
			{ type: 'offsite_card_pay', offsite_card_pay: { last_four_digits: '1234', credential_id: 'c1' } }
		]
	])('builds %j in an order and as a payment request', (method, setting) => {
		expect(pay([method]).params.payment_settings).toEqual([setting])
		expect(build({ type: 'payment_request', text: 'Pay', method, total: 4990 })).toEqual({
			name: 'payment_request',
			params: {
				display_text: 'Pay',
				payment_setting: setting,
				total_amount: { value: 4990, offset: 100 },
				currency: 'BRL'
			}
		})
	})

	it('makes the Pix code of a payment request', () => {
		const method: PaymentMethod = { type: 'pix_key', ...pix }
		const { params } = build({ type: 'payment_request', text: 'Copy', method, total: 4990 })
		expect(params.payment_setting).toEqual({
			type: 'pix_dynamic_code',
			pix_dynamic_code: { code: makePixCode({ ...pix, total: 4990 }), ...pixParams }
		})
		const card: PaymentMethod = { type: 'saved_card', lastFourDigits: '1234', credentialId: 'c1' }
		expect(() => build({ type: 'payment_request', text: 'Pay', method: card })).toThrow(badRequest)
	})

	it('makes Pix codes', () => {
		expect(makePixCode({ name: 'Padaria São João', key: 'pix@example.com', total: 4990, referenceId: 'A1' })).toBe(
			'00020126370014br.gov.bcb.pix0115pix@example.com520400005303986540549.905802BR5916Padaria Sao Joao6001*62060502A16304E934'
		)
		expect(makePixCode({ name: 'Loja', key: 'pix@example.com' })).toBe(
			'00020126370014br.gov.bcb.pix0115pix@example.com5204000053039865802BR5904Loja6001*62070503***6304F47E'
		)
		expect(() => makePixCode({ name: 'Loja', key: 'pix@example.com', referenceId: 'A-1' })).toThrow(badRequest)
		expect(() => makePixCode({ name: '', key: 'pix@example.com' })).toThrow(badRequest)
		expect(makePixCode({ name: 'Loja', key: 'pix@example.com', total: 999_999_999_999 })).toContain('54139999999999.99')
		expect(() => makePixCode({ name: 'Loja', key: 'pix@example.com', total: 1_000_000_000_000 })).toThrow(badRequest)
		expect(() => makePixCode({ name: 'Loja', key: 'k'.repeat(90) })).toThrow(badRequest)
	})

	it('builds accounts in the format WhatsApp Web reads', () => {
		const account: PaymentMethod = {
			type: 'account',
			accountType: 'bank_account',
			identifierType: 'clabe',
			value: '032180000118359719',
			institution: 'Banco',
			beneficiary: 'Tienda',
			additionalIdentifiers: [{ type: 'branch_code', value: '12' }]
		}
		const { params } = pay([account, { type: 'payment_link', url: 'https://example.com' }], {
			currency: 'MXN',
			total: 100
		})
		expect(params.payment_type).toBe('upr')
		expect(params.payment_settings[0]).toEqual({
			type: 'payment_account',
			payment_account: {
				account_type: 'bank_account',
				identifier_type: 'clabe',
				identifier_value: '032180000118359719',
				institution_name: 'Banco',
				beneficiary_name: 'Tienda',
				additional_identifiers: [{ identifier_type: 'branch_code', value: '12' }]
			}
		})
		expect(() => pay([account, { type: 'boleto', digitableLine: '1' }])).toThrow(badRequest)
	})

	it('works out the total of an order', () => {
		const order = {
			items: [
				{ name: 'Mug', amount: 2000, quantity: 2 },
				{ name: 'Cap', amount: 1000, quantity: 1 }
			],
			tax: 100,
			shipping: 500,
			discount: 600
		}
		const { params } = pay([{ type: 'pix_key', ...pix }], { order })
		expect(params.order.subtotal).toEqual({ value: 5000, offset: 100 })
		expect(params.total_amount).toEqual({ value: 5000, offset: 100 })
		expect(params.order.items[0]).toMatchObject({ name: 'Mug', quantity: 2, retailer_id: expect.any(String) })
	})

	it('marks items as custom, so WhatsApp Web does not wait for a catalog product', () => {
		const items = [
			{ name: 'Mug', amount: 2000, quantity: 2 },
			{ id: 'SKU-01', name: 'Cap', amount: 1000, quantity: 1 }
		]
		const { params } = pay([{ type: 'pix_key', ...pix }], { order: { items } })
		expect(params.order.items).toEqual([
			expect.objectContaining({
				retailer_id: expect.stringMatching(/^custom-item-/),
				isCustomItem: true,
				isQuantitySet: true
			}),
			expect.objectContaining({ retailer_id: 'SKU-01', isCustomItem: true, isQuantitySet: true })
		])
	})

	it('updates an order', () => {
		expect(
			build({
				type: 'order_status',
				referenceId: 'A1',
				status: 'shipped',
				payment: { status: 'captured', timestamp: new Date(1_800_000_000_000) }
			})
		).toEqual({
			name: 'review_order',
			params: {
				reference_id: 'A1',
				order: { status: 'shipped' },
				payment: { status: 'captured', timestamp: 1_800_000_000 }
			}
		})
	})

	it('builds a payment reminder', () => {
		const { name, params } = build({ type: 'payment_reminder', url: 'https://example.com', amountDue: 'R$ 49,90' })
		expect(name).toBe('payment_reminder')
		expect(params).toEqual({ url: 'https://example.com', amount_due: 'R$ 49,90', is_overdue: false })
	})

	it.each([
		['a decimal amount', { total: 49.9 }],
		['a negative amount', { total: -1 }],
		['no amount', {}],
		['an empty order', { order: { items: [] } }],
		['a missing quantity', { order: { items: [{ name: 'Mug', amount: 100, quantity: NaN }], subtotal: 100 } }],
		['half an item', { order: { items: [{ name: 'Mug', amount: 100, quantity: 0.5 }] } }],
		[
			'a sum too large to be exact',
			{
				order: {
					items: [{ name: 'Mug', amount: Number.MAX_SAFE_INTEGER, quantity: 1 }],
					tax: 2,
					discount: Number.MAX_SAFE_INTEGER
				}
			}
		],
		['Pix in another currency', { total: 4990, currency: 'USD' }]
	])('refuses %s', (_, rest) => {
		expect(() => pay([{ type: 'pix_key', ...pix }], rest)).toThrow(badRequest)
	})

	it('names the discount when it is larger than the order', () => {
		const order = { items: [{ name: 'Mug', amount: 100, quantity: 1 }], discount: 200 }
		expect(() => pay([{ type: 'pix_key', ...pix }], { order })).toThrow('order.discount')
	})

	it('refuses a Pix payment request in another currency', () => {
		const method: PaymentMethod = { type: 'pix_key', ...pix }
		expect(() => build({ type: 'payment_request', text: 'Copy', method, total: 4990, currency: 'USD' })).toThrow(
			badRequest
		)
	})

	it('refuses a request without a way to pay', () => {
		expect(() => pay([])).toThrow(badRequest)
	})
})
