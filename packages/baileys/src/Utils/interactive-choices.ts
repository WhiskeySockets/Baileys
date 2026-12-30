import type { proto } from 'protococktail'

/** The shape a caller chose for the name of the flow in the `<biz>` node */
export type NamedBizMode = 'merchant' | 'interactive'

/** Kept beside the message, so the choice also applies when a retry sends the same message again */
export const bizModes = new WeakMap<proto.Message.IInteractiveMessage, NamedBizMode | 'compat'>()

/** Interactive messages whose caller opted out of automatic per-device `cta_copy` patching */
export const noHybridInteractivePatch = new WeakSet<proto.Message.IInteractiveMessage>()

/** Carries the chosen button format and flow name over to a copy of the message. */
export const keepInteractiveChoices = (from: proto.IMessage, to: proto.IMessage): void => {
	const source = (from.deviceSentMessage?.message ?? from).interactiveMessage
	const copy = (to.deviceSentMessage?.message ?? to).interactiveMessage
	if (!source || !copy) return
	const mode = bizModes.get(source)
	if (mode) bizModes.set(copy, mode)
	if (noHybridInteractivePatch.has(source)) noHybridInteractivePatch.add(copy)
}
