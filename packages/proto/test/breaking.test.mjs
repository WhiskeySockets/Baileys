import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { toProto2 } from '../scripts/breaking.mjs'

describe('proto2 rewrite for buf', () => {
	it('labels implicit fields, keeps oneof members and maps unlabeled, and drops required', () => {
		const input = [
			'syntax = "proto3";',
			'message A {',
			'    string id = 1;',
			'    required string key = 2;',
			'    repeated B items = 3;',
			'    map<string, string> extra = 4;',
			'    oneof choice {',
			'        string left = 5;',
			'    }',
			'    enum Kind {',
			'        ONE = 1;',
			'    }',
			'}'
		].join('\n')

		assert.equal(
			toProto2(input),
			[
				'syntax = "proto2";',
				'message A {',
				'    optional string id = 1;',
				'    optional string key = 2;',
				'    repeated B items = 3;',
				'    map<string, string> extra = 4;',
				'    oneof choice {',
				'        string left = 5;',
				'    }',
				'    enum Kind {',
				'        ONE = 1;',
				'    }',
				'}'
			].join('\n')
		)
	})
})
