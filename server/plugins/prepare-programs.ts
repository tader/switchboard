import { lstatSync,readFileSync } from 'node:fs'
import { join } from 'node:path'
import { config } from '../config.ts'
import { policy } from './sandbox/resources.ts'
import { provision } from './sandbox/programs.ts'

const file=join(config.dataDir,'isolated-private','plugin-resources.json')
if (!lstatSync(file).isFile()) throw Error('Expected a local host configuration')
const {programs}=policy.parse(JSON.parse(readFileSync(file,'utf8')))
const done=new Set<string>()
for (const entry of programs) {
  if (!entry.release || done.has(entry.sha256)) continue
  try {
    await provision(config.dataDir,{...entry,...entry.release},AbortSignal.timeout(120000))
    done.add(entry.sha256)
    console.log('Verified',entry.plugin,entry.name)
  } catch {
    console.error('Could not verify release for',entry.plugin,entry.name)
    process.exitCode=1
  }
}
