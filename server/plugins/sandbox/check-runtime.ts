// Run inside the staged runtime so discovery cannot depend on the build checkout.
import assert from 'node:assert/strict'
import {readFileSync,realpathSync} from 'node:fs'
import {join,relative,isAbsolute} from 'node:path'
import {denoBinary,runIsolated} from './run.ts'

const root=realpathSync(join(import.meta.dirname,'../../..'))
const binary=relative(root,realpathSync(denoBinary()))
assert.ok(!isAbsolute(binary) && binary.startsWith(join('node_modules','@deno') + (process.platform==='win32'?'\\':'/')))
const version=JSON.parse(readFileSync(join(root,'package.json'),'utf8')).dependencies.deno
const result=await runIsolated({source:`
  const permissions = await Promise.all(['read','write','net','run','ffi','env'].map(async name =>
    (await Deno.permissions.query({name})).state))
  export default () => [Deno.version.deno,Deno.build.os,Deno.build.arch,...permissions]
`,timeoutMs:15000})
const os = process.platform === 'win32' ? 'windows' : process.platform
const arch = process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x86_64' : process.arch
assert.deepEqual(result,[version,os,arch,...Array(6).fill('denied')])
console.log('Packaged isolated runtime verified',process.platform,process.arch,version)
