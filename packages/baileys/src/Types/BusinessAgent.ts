/** A device that can take responsibility for WhatsApp Business chats. */
export interface BusinessAgent {
	id: string
	name: string
	/** Zero is the primary device. -1 means the device is unknown. */
	deviceId: number
	deleted: boolean
	isMe: boolean
}

export interface ChatAssignmentUpdate {
	jid: string
	/** An empty string clears the assignment. */
	agentId: string
}

export interface BusinessAgentUpdate extends BusinessAgent {
	/** A hard removal drops the agent from getAgents(). */
	removed: boolean
}
