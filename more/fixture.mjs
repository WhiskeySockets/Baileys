import { makeFixture, open } from './lib.mjs'
const { ls } = await open(process.argv[2]); await makeFixture(ls, Number(process.argv[3]))
