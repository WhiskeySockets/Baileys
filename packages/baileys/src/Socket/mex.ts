import { Boom } from '@hapi/boom'
import type { BinaryNode } from '../WABinary'
import { getBinaryNodeChild, S_WHATSAPP_NET } from '../WABinary'
import { decodeMexArgo, isBinaryArgoPayload } from './mex-argo'

const wMexQuery = (
	variables: Record<string, unknown>,
	queryId: string,
	query: (node: BinaryNode) => Promise<BinaryNode>,
	generateMessageTag: () => string
) => {
	return query({
		tag: 'iq',
		attrs: {
			id: generateMessageTag(),
			type: 'get',
			to: S_WHATSAPP_NET,
			xmlns: 'w:mex'
		},
		content: [
			{
				tag: 'query',
				attrs: { query_id: queryId },
				content: Buffer.from(JSON.stringify({ variables }), 'utf-8')
			}
		]
	})
}

export const executeWMexQuery = async <T>(
	variables: Record<string, unknown>,
	queryId: string,
	dataPath: string,
	query: (node: BinaryNode) => Promise<BinaryNode>,
	generateMessageTag: () => string
): Promise<T> => {
	const result = await wMexQuery(variables, queryId, query, generateMessageTag)
	const child = getBinaryNodeChild(result, 'result')
	if (child?.content) {
		// MEX replies are JSON under a web/Chrome identity but Argo binary
		// (<result format="argo">) under an Android identity. JSON.parse on
		// the binary throws "Unexpected token" (it starts with the 0x04
		// header), which breaks newsletterMetadata/newsletterSubscribers
		// and every other MEX call in Android mode.
		const data =
			child.attrs?.format === 'argo' || isBinaryArgoPayload(child.content)
				? decodeMexArgo(child.content as Uint8Array, queryId)
				: JSON.parse(child.content.toString())

		if (data.errors && data.errors.length > 0) {
			const errorMessages = data.errors.map((err: Error) => err.message || 'Unknown error').join(', ')
			const firstError = data.errors[0]
			const errorCode = firstError.extensions?.error_code || 400
			throw new Boom(`GraphQL server error: ${errorMessages}`, { statusCode: errorCode, data: firstError })
		}

		const response = dataPath ? data?.data?.[dataPath] : data?.data
		if (typeof response !== 'undefined') {
			// The Argo decoder keeps successfully decoded data even when the
			// trailing error section cannot be parsed, and reports that via
			// errorSectionError. Never report such a reply as plain success:
			// surface the diagnostic, preserving the decoded response in the
			// Boom data so the caller can still decide to use it. Replies
			// with no data at all keep the existing handling below.
			if (data.errorSectionError) {
				throw new Boom(`GraphQL reply carried an unparsed Argo error section: ${data.errorSectionError}`, {
					statusCode: 400,
					data: { response, errorSectionError: data.errorSectionError }
				})
			}
			return response as T
		}
	}

	const action = (dataPath || '').startsWith('xwa2_')
		? dataPath.substring(5).replace(/_/g, ' ')
		: dataPath?.replace(/_/g, ' ')
	throw new Boom(`Failed to ${action}, unexpected response structure.`, { statusCode: 400, data: result })
}
