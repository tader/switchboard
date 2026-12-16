import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

export function certificates(dir: string) {
  const read = (name: string) => fs.readFileSync(path.join(dir, name), 'utf8');
  function issue(name: string, parent?: string, ca = true, san = 'DNS:localhost', days = 1) {
    const run = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
    run(
      'req',
      '-new',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      name + '.key',
      '-out',
      name + '.csr',
      '-subj',
      '/CN=' + name,
    );
    fs.writeFileSync(
      path.join(dir, 'ext'),
      ca
        ? 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign'
        : 'basicConstraints=CA:FALSE\nsubjectAltName=' + san + '\nextendedKeyUsage=serverAuth',
    );
    run(
      'x509',
      '-req',
      '-in',
      name + '.csr',
      '-out',
      name + '.pem',
      '-days',
      String(days),
      '-extfile',
      'ext',
      ...(parent
        ? ['-CA', parent + '.pem', '-CAkey', parent + '.key', '-CAcreateserial']
        : ['-signkey', name + '.key']),
    );
    return { key: read(name + '.key'), cert: read(name + '.pem') };
  }
  const root = issue('root'),
    issuer = issue('issuer', 'root', true, '', 100),
    other = issue('other', 'root');
  const leaf = issue('leaf', 'issuer', false);
  return { issue, root, issuer, other, leaf };
}
