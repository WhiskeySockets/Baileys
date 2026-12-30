/** Someone to ask about in a {@link USyncQuery}. Set only what you know about them. */
export class USyncUser {
	/** Their JID. */
	id?: string
	/** Their LID. */
	lid?: string
	/** Their phone number, with a `+` in front. */
	phone?: string
	/** Their username, without `@`. */
	username?: string
	/** The PIN of their username, if it has one. */
	usernameKey?: string
	/** How they are related to your contacts, for contact queries. */
	type?: string
	/** Which persona of a bot to ask about. */
	personaId?: string
	/** The privacy token they gave you. */
	tcToken?: Uint8Array

	/**
	 * Sets their JID.
	 *
	 * @param id - the JID
	 * @returns the same user
	 */
	withId(id: string) {
		this.id = id
		return this
	}

	/**
	 * Sets their LID.
	 *
	 * @param lid - the LID
	 * @returns the same user
	 */
	withLid(lid: string) {
		this.lid = lid
		return this
	}

	/**
	 * Sets their phone number.
	 *
	 * @param phone - the number, with a `+` in front
	 * @returns the same user
	 */
	withPhone(phone: string) {
		this.phone = phone
		return this
	}

	/**
	 * Sets their username.
	 *
	 * @param username - the username, without `@`
	 * @returns the same user
	 */
	withUsername(username: string) {
		this.username = username
		return this
	}

	/**
	 * Sets the PIN of their username.
	 *
	 * @param usernameKey - the PIN
	 * @returns the same user
	 */
	withUsernameKey(usernameKey: string) {
		this.usernameKey = usernameKey
		return this
	}

	/**
	 * Sets how they are related to your contacts.
	 *
	 * @param type - the relation
	 * @returns the same user
	 */
	withType(type: string) {
		this.type = type
		return this
	}

	/**
	 * Sets which persona of a bot to ask about.
	 *
	 * @param personaId - the persona's ID
	 * @returns the same user
	 */
	withPersonaId(personaId: string) {
		this.personaId = personaId
		return this
	}

	/**
	 * Sets the privacy token they gave you.
	 *
	 * @param tcToken - the token
	 * @returns the same user
	 */
	withTcToken(tcToken: Uint8Array | undefined) {
		this.tcToken = tcToken
		return this
	}
}
