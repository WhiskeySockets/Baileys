import { Boom } from '@hapi/boom'
import { randomInt } from 'crypto'
import type { PaymentAmount, PaymentButton, PaymentMethod, PaymentOrder, PixCodeOptions, PixKey } from '../Types'

/** WhatsApp divides an amount by its offset. Meta accepts only 100 for orders. */
const AMOUNT_OFFSET = 100

/** The longest amount a Pix code takes, with its dot (EMV field 54) */
const PIX_AMOUNT_LENGTH = 13

type NativeFlowParams = { name: string; params: Record<string, unknown> }

const invalid = (message: string) => new Boom(message, { statusCode: 400 })

/** Same form as WAWebBizOrderGetFriendlyRandomIdAction */
const makeReferenceId = () =>
	BigInt(`${Date.now()}${randomInt(10_000).toString().padStart(4, '0')}`)
		.toString(36)
		.toUpperCase()

// WhatsApp Web looks every other item up in the sender's catalog, and the order never finishes loading if it isn't there
const customItem = { isCustomItem: true, isQuantitySet: true }

const toAmount = (value: PaymentAmount, field: string) => {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw invalid(`${field} must be a whole number of hundredths, for example 4990 for 49.90`)
	}

	return { value, offset: AMOUNT_OFFSET }
}

const toOptionalAmount = (value: PaymentAmount | undefined, field: string) =>
	value === undefined ? undefined : toAmount(value, field)

const toPixKey = ({ name, key, keyType }: PixKey) => {
	if (!key || !name) {
		throw invalid('A Pix key needs a key and a name')
	}

	return { merchant_name: name, key, key_type: keyType }
}

/** One field of a Pix code: its ID, its length and its value */
const pixField = (id: string, value: string) => {
	if (value.length > 99) {
		throw invalid('A value is too long for a Pix code')
	}

	return `${id}${value.length.toString().padStart(2, '0')}${value}`
}

/** CRC-16/CCITT-FALSE, as in WACrc16 */
const crc16 = (text: string) => {
	let crc = 0xffff
	for (const byte of Buffer.from(text)) {
		crc ^= byte << 8
		for (let bit = 0; bit < 8; bit++) {
			crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff
		}
	}

	return crc.toString(16).toUpperCase().padStart(4, '0')
}

/**
 * Makes a static Pix code (copia e cola) from a Pix key, like WhatsApp does (WAWebPixCodeUtils.getPixStaticCode).
 * People can paste it in their bank app, or scan it as a QR code.
 *
 * @param options - the key, the name of its owner and the amount
 * @returns the code
 * @throws `Boom` 400 if a value doesn't fit in a Pix code
 */
export const makePixCode = ({ name, key, total, referenceId }: PixCodeOptions): string => {
	const owner = name
		.normalize('NFD')
		.replace(/[^\x20-\x7e]/g, '')
		.slice(0, 25)
		.trim()
	if (!key || !owner) {
		throw invalid('A Pix code needs a key and a name')
	}

	if (referenceId !== undefined && !/^[A-Za-z0-9]{1,25}$/.test(referenceId)) {
		throw invalid('The referenceId of a Pix code takes up to 25 letters and digits')
	}

	const price = total === undefined ? '' : (toAmount(total, 'total').value / AMOUNT_OFFSET).toFixed(2)
	if (price.length > PIX_AMOUNT_LENGTH) {
		throw invalid('The total is too large for a Pix code')
	}

	const amount = price && pixField('54', price)
	const account = pixField('26', pixField('00', 'br.gov.bcb.pix') + pixField('01', key))
	const reference = pixField('62', pixField('05', referenceId ?? '***'))
	const code = `000201${account}520400005303986${amount}5802BR${pixField('59', owner)}6001*${reference}6304`
	return code + crc16(code)
}

/** Pix and boletos are always in reais, whatever the message says */
const assertCurrency = (methods: PaymentMethod[], currency: string) => {
	if (
		currency !== 'BRL' &&
		methods.some(({ type }) => type === 'pix_key' || type === 'pix_code' || type === 'boleto')
	) {
		throw invalid('Pix and boleto take only the currency BRL')
	}
}

const toPaymentSetting = (method: PaymentMethod): { type: string; [setting: string]: unknown } => {
	switch (method.type) {
		case 'pix_key':
			return { type: 'pix_static_code', pix_static_code: toPixKey(method) }
		case 'pix_code':
			return { type: 'pix_dynamic_code', pix_dynamic_code: { code: method.code, ...toPixKey(method) } }
		case 'boleto':
			return { type: 'boleto', boleto: { digitable_line: method.digitableLine } }
		case 'payment_link':
			return { type: 'payment_link', payment_link: { uri: method.url } }
		case 'saved_card':
			return {
				type: 'offsite_card_pay',
				offsite_card_pay: { last_four_digits: method.lastFourDigits, credential_id: method.credentialId }
			}
		case 'account':
			return {
				type: 'payment_account',
				payment_account: {
					account_type: method.accountType,
					identifier_type: method.identifierType,
					identifier_value: method.value,
					institution_name: method.institution,
					beneficiary_name: method.beneficiary,
					additional_identifiers: method.additionalIdentifiers?.length
						? method.additionalIdentifiers.map(({ type, value }) => ({ identifier_type: type, value }))
						: undefined
				}
			}
		default:
			throw invalid(`Unknown payment method "${(method as { type: string }).type}"`)
	}
}

const buildOrder = (order: PaymentOrder) => {
	if (!order.items.length) {
		throw invalid('An order needs at least one item; leave out order to ask for an amount only')
	}

	if (order.items.some(({ quantity }) => !Number.isSafeInteger(quantity) || quantity < 1)) {
		throw invalid('The quantity of an item must be a whole number from 1')
	}

	const subtotal = order.subtotal ?? order.items.reduce((sum, item) => sum + item.amount * item.quantity, 0)
	const beforeDiscount = subtotal + (order.tax ?? 0) + (order.shipping ?? 0)
	const total = toAmount(beforeDiscount, 'The sum of the order').value - (order.discount ?? 0)
	if (total < 0) {
		throw invalid('order.discount is larger than the sum of the order')
	}

	return {
		total,
		params: {
			status: order.status ?? 'pending',
			items: order.items.map(item => ({
				retailer_id: item.id ?? `custom-item-${makeReferenceId()}`,
				name: item.name,
				amount: toAmount(item.amount, 'item.amount'),
				quantity: item.quantity,
				...customItem
			})),
			subtotal: toAmount(subtotal, 'order.subtotal'),
			tax: toOptionalAmount(order.tax, 'order.tax'),
			shipping: toOptionalAmount(order.shipping, 'order.shipping'),
			discount: toOptionalAmount(order.discount, 'order.discount')
		}
	}
}

/**
 * Turns a payment button into the name and parameters WhatsApp reads
 * (WAWebBizSendOrderAction, WAWebUprPaymentRequestParams, WAWebBrPaymentRequest, WAWebPaymentReminder).
 *
 * @param button - the button
 * @returns the native flow name and its parameters
 * @throws `Boom` 400 if a required value is missing or an amount isn't a whole number
 */
export const buildPaymentButton = (button: PaymentButton): NativeFlowParams => {
	switch (button.type) {
		case 'pix_key':
			return {
				name: 'payment_info',
				params: {
					reference_id: button.referenceId ?? makeReferenceId(),
					type: 'physical-goods',
					payment_configuration: 'merchant_categorization_code',
					payment_settings: [toPaymentSetting(button)],
					currency: 'BRL',
					total_amount: toAmount(0, 'total'),
					order: {
						status: 'pending',
						items: [
							{
								retailer_id: makeReferenceId(),
								name: '',
								amount: toAmount(0, 'item.amount'),
								quantity: 0
							}
						],
						subtotal: toAmount(0, 'order.subtotal')
					},
					additional_note: button.note
				}
			}
		case 'review_and_pay': {
			if (!button.methods.length) {
				throw invalid('review_and_pay needs at least one payment method')
			}

			assertCurrency(button.methods, button.currency)
			const accounts = button.methods.some(method => method.type === 'account')
			if (accounts && button.methods.some(method => method.type !== 'account' && method.type !== 'payment_link')) {
				throw invalid('WhatsApp shows an account only next to other accounts and payment links')
			}

			const order = button.order && buildOrder(button.order)
			const total = button.total ?? order?.total
			if (total === undefined) {
				throw invalid('review_and_pay needs a total or an order')
			}

			return {
				name: 'review_and_pay',
				params: {
					reference_id: button.referenceId ?? makeReferenceId(),
					type: button.goods ?? 'physical-goods',
					...(accounts ? { payment_type: 'upr' } : { payment_configuration: 'merchant_categorization_code' }),
					payment_settings: button.methods.map(toPaymentSetting),
					currency: button.currency,
					total_amount: toAmount(total, 'total'),
					order: order?.params,
					additional_note: button.note
				}
			}
		}

		case 'order_status':
			return {
				name: 'review_order',
				params: {
					reference_id: button.referenceId,
					order: { status: button.status, description: button.description },
					payment: button.payment && {
						status: button.payment.status,
						timestamp: Math.floor((button.payment.timestamp?.getTime() ?? Date.now()) / 1000)
					}
				}
			}
		case 'payment_request': {
			const { method, total, currency = 'BRL' } = button
			assertCurrency([method], currency)
			if (method.type === 'saved_card' && !total) {
				throw invalid('A payment_request with a saved card needs a total')
			}

			return {
				name: 'payment_request',
				params: {
					display_text: button.text,
					payment_setting: toPaymentSetting(
						// WhatsApp takes a Pix code here, but not a key
						method.type === 'pix_key'
							? { ...method, type: 'pix_code', code: makePixCode({ ...method, total }) }
							: method
					),
					...(total === undefined ? {} : { total_amount: toAmount(total, 'total'), currency })
				}
			}
		}

		case 'payment_reminder':
			return {
				name: 'payment_reminder',
				params: {
					url: button.url,
					pay_now_button_text: button.text,
					title: button.title,
					amount_due: button.amountDue,
					amount_due_label: button.amountDueLabel,
					due_date: button.dueDate,
					due_date_label: button.dueDateLabel,
					account_card: button.account,
					is_overdue: button.overdue ?? false
				}
			}
	}
}
