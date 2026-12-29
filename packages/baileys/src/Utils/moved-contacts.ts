import type { SignalDataSet } from '../Types'
import { makeBoundedLRU } from './bounded-lru'

const movedContacts = new WeakMap<object, ReturnType<typeof makeBoundedLRU<string, string>>>()

/** The contacts whose sessions this connection has moved to their LID, by phone number. Belongs to the socket's `ev`. */
export const movedContactsOf = (ev: object) => {
	const contacts = movedContacts.get(ev) ?? makeBoundedLRU<string, string>(10_000)
	movedContacts.set(ev, contacts)
	return contacts
}

/** A session saved under a phone number, or another device list, can need another move. */
export const forgetMovesAfterSave = (ev: object, { session, 'device-list': lists }: SignalDataSet) => {
	const contacts = movedContactsOf(ev)
	for (const id in session) if (session[id]) contacts.delete(id.split(/[._]/, 1)[0]!)
	for (const user in lists) {
		const devices = String(lists[user])
		if (contacts.get(`${user} devices`) !== devices) contacts.delete(user)
		contacts.set(`${user} devices`, devices)
	}
}
