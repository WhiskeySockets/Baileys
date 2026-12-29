/**
 * An amount of money in hundredths of the currency, as a whole number: `4990` is R$ 49.90 or US$ 49.90.
 */
export type PaymentAmount = number

/** The kind of a Pix key. `EVP` is a random key. */
export type PixKeyType = 'PHONE' | 'EMAIL' | 'CPF' | 'CNPJ' | 'EVP'

/** A Pix key and the name of its owner. */
export type PixKey = {
	/** The name people see next to the key. */
	name: string
	/** The key. Write a phone number with its country code, as in `+5511999999999`. */
	key: string
	/** The kind of key. */
	keyType: PixKeyType
}

/** Another number that belongs to a {@link PaymentAccount}, such as a branch code. */
export type PaymentAccountIdentifier = {
	/** The kind of number, for example `branch_code`. */
	type: PaymentAccountIdentifierType
	/** The number. */
	value: string
}

/** The kinds of account numbers WhatsApp has a label for. It shows any other kind under its own name. */
export type PaymentAccountIdentifierType =
	| 'account_number'
	| 'branch_code'
	| 'cbu'
	| 'cci'
	| 'clabe'
	| 'cvu'
	| 'document_id'
	| 'email'
	| 'fpsid'
	| 'iban'
	| 'id_account_number'
	| 'national_id'
	| 'phone_number'
	| 'qris'
	| 'ruc'
	| 'rut'
	| (string & {})

/** An account people can pay into: a bank account, a digital wallet, mobile money or a QR code. */
export type PaymentAccount = {
	/** The kind of account. */
	accountType: 'bank_account' | 'digital_wallet' | 'mobile_money' | 'qr_code'
	/** The kind of number in `value`, for example `clabe` or `iban`. */
	identifierType: PaymentAccountIdentifierType
	/** The number people copy. */
	value: string
	/** The bank or the wallet. */
	institution: string
	/** The owner of the account. */
	beneficiary: string
	/** Other numbers a payment needs. */
	additionalIdentifiers?: PaymentAccountIdentifier[]
}

/** A way to pay an order. */
export type PaymentMethod =
	/** A Pix key. With a total, WhatsApp makes the Pix code from it. */
	| ({ type: 'pix_key' } & PixKey)
	/** A Pix code (copia e cola) that you got from your bank or payment provider. */
	| ({
			type: 'pix_code'
			/** The Pix code. */
			code: string
	  } & PixKey)
	/** A boleto. */
	| {
			type: 'boleto'
			/** The number people type or paste to pay (linha digitável). */
			digitableLine: string
	  }
	/** A page where people can pay. */
	| {
			type: 'payment_link'
			/** The link to the page. */
			url: string
	  }
	/** A card the customer saved with your payment provider. */
	| {
			type: 'saved_card'
			/** The last four digits of the card. */
			lastFourDigits: string
			/** Your ID for the card. */
			credentialId: string
	  }
	/** An account to pay into. */
	| ({ type: 'account' } & PaymentAccount)

/**
 * The state of an order. Android drops an update with `confirmed`, `delayed`, `out_for_delivery`, `failed` or
 * `refunded`; only WhatsApp Web shows those.
 */
export type OrderStatus =
	| 'pending'
	| 'processing'
	| 'partially_shipped'
	| 'shipped'
	| 'completed'
	| 'canceled'
	| 'payment_requested'
	| 'preparing_to_ship'
	| 'delivered'
	| 'confirmed'
	| 'delayed'
	| 'out_for_delivery'
	| 'failed'
	| 'refunded'

/** The state of a payment. `captured` means paid. */
export type OrderPaymentStatus = 'pending' | 'captured' | 'failed'

/** A product or service in an order. */
export type PaymentOrderItem = {
	/** The name people see. */
	name: string
	/** The price of one. */
	amount: PaymentAmount
	/** How many, as a whole number from 1. */
	quantity: number
	/** Your ID for the item. Baileys makes one if you leave it out. */
	id?: string
}

/** What someone pays for. */
export type PaymentOrder = {
	/** The items. */
	items: PaymentOrderItem[]
	/** The price of all items. By default, Baileys adds them up. */
	subtotal?: PaymentAmount
	/** Tax. */
	tax?: PaymentAmount
	/** Shipping. */
	shipping?: PaymentAmount
	/** What to take off the price. */
	discount?: PaymentAmount
	/** Defaults to `pending`. */
	status?: OrderStatus
}

/** Shows a Pix key with a button that copies it. */
export type PixKeyButton = {
	type: 'pix_key'
	/** Your ID for this request. Baileys makes one if you leave it out. */
	referenceId?: string
	/** A note to show with the key. */
	note?: string
} & PixKey

/** Asks for a payment, with or without the items it is for. */
export type ReviewAndPayButton = {
	type: 'review_and_pay'
	/** The ways to pay. WhatsApp picks which to show first. */
	methods: PaymentMethod[]
	/** The currency, for example `BRL`. Pix and boleto take only `BRL`. */
	currency: string
	/** The amount to pay. Needed without `order`; with it, Baileys works it out if you leave it out. */
	total?: PaymentAmount
	/** What the payment is for. Leave it out to ask for an amount only. */
	order?: PaymentOrder
	/** Your ID for the order. Use the same one in `order_status`. Baileys makes one if you leave it out. */
	referenceId?: string
	/** Defaults to `physical-goods`. */
	goods?: 'physical-goods' | 'digital-goods'
	/** A note to show with the request. */
	note?: string
}

/** Updates an order you sent with `review_and_pay`. */
export type OrderStatusButton = {
	type: 'order_status'
	/** The `referenceId` of the order. */
	referenceId: string
	/** The new state of the order. */
	status: OrderStatus
	/** What changed, in a few words. */
	description?: string
	/** The state of the payment. */
	payment?: {
		/** The new state. */
		status: OrderPaymentStatus
		/** When it changed. Defaults to now. */
		timestamp?: Date
	}
}

/**
 * A button that pays in one way: it copies a code or a number, or opens a link. Android shows only the text
 * until WhatsApp turns payment requests on for the recipient. A `cta_copy` or `cta_url` button does not depend on this.
 */
export type PaymentRequestButton = {
	type: 'payment_request'
	/** The text on the button. */
	text: string
	/** The way to pay. For `pix_key`, Baileys makes the Pix code from the key and `total`. */
	method: PaymentMethod
	/** The amount to pay. Needed for `saved_card`. Without it, a Pix code lets people type the amount. */
	total?: PaymentAmount
	/** The currency of `total`. Defaults to `BRL`, the only one for Pix and boleto. */
	currency?: string
}

/** What a static Pix code holds. */
export type PixCodeOptions = Pick<PixKey, 'name' | 'key'> & {
	/** The amount. Without it, people type the amount themselves. */
	total?: PaymentAmount
	/** Your ID for the payment: up to 25 letters and digits. Your bank may show it with the payment. */
	referenceId?: string
}

/**
 * Reminds someone of a payment, with a button that opens a page. Not every account sees the title, the amount
 * and the date, so write them in `body` too.
 */
export type PaymentReminderButton = {
	type: 'payment_reminder'
	/** The page the button opens. */
	url: string
	/** The text on the button. */
	text?: string
	/** The title of the card. */
	title?: string
	/** The amount as people should read it, for example `R$ 49,90`. */
	amountDue?: string
	/** The label of the amount. */
	amountDueLabel?: string
	/** The date as people should read it. */
	dueDate?: string
	/** The label of the date. */
	dueDateLabel?: string
	/** The account the payment is for. */
	account?: string
	/** Whether the date has passed. */
	overdue?: boolean
}

/** The payment buttons of an interactive message. */
export type PaymentButton =
	| PixKeyButton
	| ReviewAndPayButton
	| OrderStatusButton
	| PaymentRequestButton
	| PaymentReminderButton
