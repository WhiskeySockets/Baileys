/** A device that can take responsibility for WhatsApp Business chats. */
export interface BusinessAgent {
	/** The agent's ID. */
	id: string
	/** The agent's name. */
	name: string
	/** Zero is the primary device. -1 means the device is unknown. */
	deviceId: number
	/** Whether the agent was removed. */
	deleted: boolean
	/** Whether this device is the agent. */
	isMe: boolean
}

/** A chat that was assigned to an agent, or lost its agent. */
export interface ChatAssignmentUpdate {
	/** The chat. */
	jid: string
	/** An empty string clears the assignment. */
	agentId: string
}

/** A change to an agent, from the `agent.update` event. */
export interface BusinessAgentUpdate extends BusinessAgent {
	/** A hard removal drops the agent from getAgents(). */
	removed: boolean
}
