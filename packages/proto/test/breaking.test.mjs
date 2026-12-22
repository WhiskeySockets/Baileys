import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { readPackedProto, toProto2 } from '../scripts/breaking.mjs'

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

describe('published schema lookup', () => {
	it('uses the release tag for a runtime-only tarball and reports a missing tag', t => {
		const dir = mkdtempSync(join(tmpdir(), 'protococktail-breaking-'))
		t.after(() => rmSync(dir, { recursive: true, force: true }))
		const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
		const archive = join(dir, 'release.tgz')
		const version = '2.1234567890.0'
		const tag = `protococktail@${version}`

		mkdirSync(join(dir, 'package'))
		writeFileSync(join(dir, 'package', 'package.json'), JSON.stringify({ version }))
		execFileSync('tar', ['-czf', archive, '-C', dir, 'package'])
		git('init', '--quiet')

		assert.throws(() => readPackedProto(archive, 'protococktail@latest', dir), {
			message: `Schema for protococktail@latest is unavailable. Fetch the ${tag} Git tag or pass a local .proto file.`
		})

		const schema = 'syntax = "proto3";\nmessage Example {}\n'
		const schemaDir = join(dir, 'packages', 'proto')
		mkdirSync(schemaDir, { recursive: true })
		writeFileSync(join(schemaDir, 'WAProto.proto'), schema)
		git('add', 'packages/proto/WAProto.proto')
		git(
			'-c',
			'user.name=Fixture',
			'-c',
			'user.email=fixture@example.test',
			'-c',
			'core.hooksPath=/dev/null',
			'commit',
			'--no-gpg-sign',
			'-m',
			'Add schema'
		)
		git('tag', '--no-sign', tag)
		assert.equal(readPackedProto(archive, 'protococktail@latest', dir), schema)
	})
})
