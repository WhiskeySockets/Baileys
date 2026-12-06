// The upload handle belongs to the publish stanza and has no protobuf field.
// Key it by the media payload, which survives protobuf message wrapper creation.
export const newsletterMediaHandles = new WeakMap<object, string>()
