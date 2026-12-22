/** Persisted GraphQL (MEX) operations from WhatsApp Web's Relay modules. */

export interface MexOperation {
	/**
	 * The persisted query id, sent as `query_id` in a `w:mex` iq. A few operations that do not go
	 * through MEX use their own name as the id.
	 */
	id: string
	kind: 'query' | 'mutation' | 'subscription'
	/** Fields at the root of the operation, such as `xwa2_newsletter_create`. The response data is keyed by these. */
	roots: readonly string[]
	/** Names of the operation's variables, such as `input` or `newsletter_id`. */
	variables: readonly string[]
}

/** Operation name (as in WhatsApp Web, such as WAWebMexCreateNewsletterJobMutation) -> operation. */
export declare const operations: Readonly<Record<string, MexOperation>>

declare const data: { operations: typeof operations }
export default data
