import { jest } from '@jest/globals'

/**
 * Replaces the WebSocket, so a socket of the library never connects to the real server.
 * This file must not import the library, and tests have to import it after this call: a module that is loaded already
 * keeps the real one.
 */
export const mockWebSocket = () => {
	jest.unstable_mockModule('../../Socket/Client/websocket', () => ({
		WebSocketClient: jest.fn().mockImplementation(() => ({
			connect: jest.fn(() => Promise.resolve()),
			close: jest.fn(),
			on: jest.fn(),
			off: jest.fn(),
			removeAllListeners: jest.fn(),
			emit: jest.fn(),
			send: jest.fn(),
			isOpen: true
		}))
	}))
}
