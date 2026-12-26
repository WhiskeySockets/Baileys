import { proto } from 'protococktail'

/** WhatsApp's own `AssociationType` enum, so new types need no change here. */
export const messageAssociationTypes = proto.MessageAssociation.AssociationType

/**
 * WhatsApp association names. `HD` is a shortcut for an HD image or video copy.
 * Baileys writes pass-through types as given and the receiving client decides how to handle them.
 */
export type WAMessageAssociationType = keyof typeof messageAssociationTypes | 'HD'
