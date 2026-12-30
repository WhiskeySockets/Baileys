import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { countStatements, sql, written } from './sqlite.mjs'

test('a statement outside of a transaction is a commit too', () => {
	const folder = mkdtempSync(join(tmpdir(), 'baileys-commits-'))
	const path = join(folder, 'session.db')
	const database = new DatabaseSync(path)
	database.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (a)')
	const commitsOf = text => {
		const before = written(path).commits
		database.exec(text)
		return written(path).commits - before
	}

	assert.equal(commitsOf('INSERT INTO t VALUES (1)'), 1)
	assert.equal(commitsOf('BEGIN; INSERT INTO t VALUES (1); COMMIT'), 1)
	assert.equal(commitsOf('BEGIN; INSERT INTO t VALUES (1); INSERT INTO t VALUES (2); COMMIT'), 1)
	assert.equal(commitsOf('INSERT INTO t VALUES (1); INSERT INTO t VALUES (2)'), 2)
	assert.equal(commitsOf('BEGIN; SELECT * FROM t; COMMIT'), 0)
	database.close()
	rmSync(folder, { recursive: true })
})

test('counts the operation after a common table expression', async () => {
	const sqliteDriverLoaders = { 'node:sqlite': async () => DatabaseSync }
	countStatements({ sqliteDriverLoaders })
	const Database = await sqliteDriverLoaders['node:sqlite']()
	const db = new Database(':memory:')
	try {
		db.exec('CREATE TABLE t (id, value)')
		const { reads, writes } = sql
		db.prepare('WITH pairs(id, value) AS (VALUES (?, ?)) INSERT INTO t SELECT * FROM pairs').run(1, 2)
		db.prepare('WITH rows AS (SELECT * FROM t) SELECT * FROM rows').all()
		for (const name of ['replace', '"replace"', 'insert$rows'])
			db.prepare(`WITH a AS (SELECT 1), ${name} AS (SELECT 2) /* , */ SELECT * FROM ${name}`).all()
		db.exec('WITH replace AS (SELECT 1) SELECT * FROM replace')
		db.exec('WITH rows AS (WITH ids AS (SELECT id FROM t) SELECT id FROM ids) DELETE FROM t WHERE id IN rows')
		assert.equal(sql.writes - writes, 2)
		assert.equal(sql.reads - reads, 5)
	} finally {
		db.close()
	}
})
