import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Called only for synthetic fixture directories, before starting their test server.
export async function approveFixtures() {
  const {config} = await import('../../server/config.ts')
  if (!fs.realpathSync(config.dataDir).startsWith(fs.realpathSync(os.tmpdir())+path.sep)) throw new Error('Expected temporary fixture directory')
  const {legacyPackage,saveDecision,unrestrictedDecision} = await import('../../server/plugins/sandbox/approval.ts')
  const {one} = await import('../../server/db.ts')
  const root = path.join(config.dataDir,'plugins')
  if (!fs.existsSync(root)) return
  for (const entry of fs.readdirSync(root)) {
    const dir = path.join(root,entry)
    if (entry.startsWith('.') || !fs.existsSync(path.join(dir,'plugin.json'))) continue
    const manifest = JSON.parse(fs.readFileSync(path.join(dir,'plugin.json'),'utf8'))
    if (manifest.kind === 'contract' || 'permissions' in manifest) continue
    const source = one('SELECT source FROM plugins WHERE id=?',manifest.id)?.source
    const pkg = legacyPackage(dir,manifest,source ? JSON.parse(source) : undefined)
    saveDecision(manifest.id,unrestrictedDecision(pkg,'fixture-admin'))
  }
}
