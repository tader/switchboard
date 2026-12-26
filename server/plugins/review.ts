// Offline pre-upgrade wizard. Do not initialize the server or migrate its schema.
import { DatabaseSync } from 'node:sqlite'
import { createInterface } from 'node:readline'
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { config } from '../config.ts'
import { pluginApprovalSchema } from '../db.ts'
import { lockInstance } from '../updates/instance-lock.ts'
import { validateManifest, installedDir } from './manager.ts'
import { approve, isolatedPackage, legacyPackage, saveDecision, unrestrictedDecision, type Decision } from './sandbox/approval.ts'
import { executable, type Grant } from './sandbox/permissions.ts'

const display = (value:unknown) => JSON.stringify(value).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,'?')
function show(grants:Grant[]) {
  for (const grant of grants) {
    console.log(display(grant))
    if (grant.type==='filesystem' && grant.contractOnly)
      console.log('Only the host handles client file operations. This grant gives plugin code no direct file access.')
    if (grant.type==='filesystem' && grant.listing)
      console.log('Clients with contract access can list and read files if the host and connection owner enable sharing.')
    if (grant.type==='filesystem' && grant.clientCreate)
      console.log('Clients with contract access can create new files with separate host and owner approval.')
    if (grant.type==='filesystem' && grant.clientModify)
      console.log('Clients can replace and permanently delete existing files with separate host and owner approval.')
    if (grant.type==='network.http') {
      if (grant.formLogin)
        console.log('The host sends the username, password and generated code to the approved issuer. The owner can store both factors on this instance. Verify the issuer, relay, routes and account check.')
      if (grant.rules.some(rule=>rule.hostApi))
        console.log('The host sends authenticated requests to the approved API path and all descendants with any query. Check the upload origin, reference, OAuth endpoints and scopes above.')
      if (grant.rules.some(rule=>rule.oauth))
        console.log('OAuth opens the authorization URL in your browser, exchanges and refreshes tokens by POST and sends the access token to the approved routes and account GET.')
      if (grant.rules.some(rule=>rule.oauth?.confidential))
        console.log('The administrator must set a client secret. Switchboard sends it only to the token endpoint.')
      if (grant.rules.some(rule=>rule.duplex))
        console.log('Clients can send arbitrary WebSocket commands, including changes to data, if the owner enables the relay.')
      if (grant.rules.some(rule=>rule.shareWith || rule.sessionFrom))
        console.log('A linked connection can use a session for the approved routes. The endpoint may echo credentials.')
      if (grant.rules.some(rule=>rule.handler==='watch'))
        console.log('With owner approval, the plugin processes live messages in the background during subscriptions and the 15-minute idle period.')
      if (grant.rules.some(rule=>rule.handler==='collect'))
        console.log('Switchboard can check for changes in the background.')
    }
    if (grant.type==='browser') console.log('Browser pages may reach the internet, localhost and internal networks.')
    if (grant.type==='program') console.log('The program can do everything the server account can do. Separate host approval is required. Independent child processes may keep running after revocation.')
  }
  if (!grants.every(executable)) console.log('Unavailable on this host.')
  return grants.every(executable)
}

async function review(database:DatabaseSync) {
  const root=installedDir()
  const actor='local-administrator'
  const choices=new Map<string,Decision>()
  const existing=database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='plugin_approvals'").get()
  const seen=new Set<string>()
  const input=createInterface({input:process.stdin,crlfDelay:Infinity})
  const lines=input[Symbol.asyncIterator]()
  async function confirm(prompt:string,expected:string) {
    process.stdout.write(prompt+' Type '+expected+' to accept, or press Enter to decline. ')
    const line=await lines.next()
    if (line.done) throw Error('Review interrupted. No changes saved.')
    return line.value===expected
  }
  console.log('Reviewing installed plugins in',display(root))
  console.log('The previous server retains full access until upgraded. Existing decisions are preserved.')
  try {
    for (const entry of readdirSync(root,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const dir=join(root,entry.name)
      const file=join(dir,'plugin.json')
      if (!existsSync(file)) continue
      let pkg, manifest
      try {
        const stat=lstatSync(file)
        if (!stat.isFile() || stat.size>700000) throw Error()
        manifest=JSON.parse(readFileSync(file,'utf8'))
        validateManifest(manifest)
        if (typeof manifest.id!=='string' || manifest.kind==='contract') throw Error()
        const row=database.prepare('SELECT source FROM plugins WHERE id=?').get(manifest.id)
        const source=row?.source ? JSON.parse(String(row.source)) : undefined
        pkg='permissions' in manifest ? isolatedPackage(dir,manifest,source,()=>undefined) : legacyPackage(dir,manifest,source,()=>undefined)
      } catch {
        console.log('Cannot verify',display(entry.name), '– skipped.')
        continue
      }
      const id=manifest.id
      if (seen.has(id)) throw Error('Duplicate plugin ID. No changes saved.')
      seen.add(id)
      if (existing && database.prepare('SELECT 1 FROM plugin_approvals WHERE plugin_id=?').get(id)) {
        console.log(id,'already reviewed. Use Plugins to change access.')
        continue
      }
      console.log('\n',id,display(manifest.name),display(manifest.version),display(JSON.parse(pkg.identity)),pkg.digest)
      if (pkg.dependencies.length) console.log('Dependencies',display(pkg.dependencies))
      if ('declaration' in pkg) {
        if (pkg.declaration.connectionSite) console.log('Site chosen at sign-in',display(pkg.declaration.connectionSite))
        else if (pkg.declaration.tenant) { console.log('Choose approved HTTPS servers in Plugins before enabling this plugin.'); continue }
        console.log('Required permissions')
        if (!show(pkg.declaration.required) || !await confirm('Approve isolated execution?','yes')) continue
        const features:string[]=[]
        for (const option of pkg.declaration.optional) {
          console.log('Optional',display(option.feature),display(option.reason))
          if (show(option.grants) && await confirm('Enable this feature?','yes')) features.push(option.feature)
        }
        choices.set(id,approve(pkg,actor,features))
      } else {
        console.log('Unrestricted access includes every credential, file, network and program available to the server. New dependencies require another review.')
        if (await confirm('Allow unrestricted execution?', 'ALLOW '+id)) choices.set(id,unrestrictedDecision(pkg,actor))
      }
    }
    if (!choices.size || !await confirm('Save approvals for '+[...choices.keys()].join(', ')+'?', 'SAVE')) {
      console.log('No changes saved.')
      return
    }
    database.exec('BEGIN IMMEDIATE')
    try {
      database.exec(pluginApprovalSchema)
      for (const [id,choice] of choices) saveDecision(id,choice,database)
      database.exec('COMMIT')
    } catch (error) {
      database.exec('ROLLBACK')
      throw error
    }
    console.log('Saved',choices.size,'decisions. Changed or unreviewed packages will remain blocked.')
  } finally { input.close() }
}

const file=join(config.dataDir,'switchboard.db')
if (!existsSync(file) || !existsSync(installedDir())) throw Error('Select an existing installation with SWITCHBOARD_DATA_DIR.')
const unlock=lockInstance(config.dataDir)
try {
  const database=new DatabaseSync(file)
  try { await review(database) } finally { database.close() }
} finally { unlock() }
