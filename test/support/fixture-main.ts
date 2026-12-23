import { approveFixtures } from './approve-fixtures.ts'
import { initDb, db } from '../../server/db.ts'
import { config } from '../../server/config.ts'
import { mkdirSync } from 'node:fs'
if (!process.env.SWITCHBOARD_DATA_DIR || !process.env.NODE_TEST_CONTEXT) throw new Error('Expected test child')
mkdirSync(config.dataDir,{recursive:true})
initDb()
await approveFixtures()
db.close()
await import('../../server/main.ts')
