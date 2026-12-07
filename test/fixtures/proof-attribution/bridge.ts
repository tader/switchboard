// Private synthetic IPC fixture for the native helper's cross-repository test.
// It binds only the production loopback listener and never launches a tunnel.
import readline from 'node:readline';
import https from 'node:https';
const database = await import('../../../server/db.ts'); database.initDb();
const { PublicIngress } = await import('../../../server/public-ingress.ts');
let prepared: any, cert = '', origin = '';
const core = new PublicIngress(request => {
  const base = origin;
  if (new URL(request.url).pathname === '/.well-known/oauth-authorization-server')
    return Response.json({ issuer: base });
  return Response.json({ resource: base + '/mcp', authorization_servers: [base] });
}, () => true);
const lines = readline.createInterface({ input: process.stdin });
let work = Promise.resolve();
async function handle(message: any) {
  const { requestId, payload } = message;
  try {
    let result: any;
    if (payload.operation === 'fixture-proof') {
      const probe = new URL(payload.url);
      if (payload.forward) {
        result = await new Promise((resolve, reject) => {
          const req = https.get(prepared.ingressUrl + probe.pathname + probe.search, {
            ca: cert, servername: 'switchboard-origin.internal', agent: false, headers: { host: probe.host },
          }, response => {
            const chunks: Buffer[] = [];
            response.on('data', chunk => chunks.push(chunk));
            response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
            response.on('error', reject);
          });
          req.on('error', reject); req.setTimeout(3000, () => req.destroy(Error('Fixture timeout')));
        });
      } else result = { status: 404, body: 'synthetic intermediary' };
      if (payload.replace) result = { status: 404, body: 'synthetic intermediary' };
    } else {
      result = await core.action({ ...payload, protocol: 2, instance: core.instance });
      if (payload.operation === 'prepare') { prepared = result; cert = payload.cert; }
      if (payload.operation === 'stage') origin = payload.origin;
      // Keep tests fast; the real generation still has its full expiry.
      if (payload.operation === 'stage') result = { ...result, expiresAt: Date.now() + 2800 };
    }
    process.stdout.write(JSON.stringify({ event: 'sharing-result', requestId, ...result }) + '\n');
  } catch {
    process.stdout.write(JSON.stringify({ event: 'sharing-result', requestId, error: 'Synthetic fixture failure' }) + '\n');
  }
}
lines.on('line', line => { work = work.then(() => handle(JSON.parse(line))); });
lines.on('close', () => { void work.finally(() => { core.stop(); database.db.close(); }); });
process.stdout.write(JSON.stringify({ event: 'status', ready: true, attention: 0, lifecycle: 'open',
  sharingBridge: { protocol: 2, priorityStop: true }, sharing: core.capabilities() }) + '\n');
