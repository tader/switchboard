import { X509Certificate } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { once } from 'node:events';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';
import { AsnParser } from '@peculiar/asn1-schema';
import { Certificate, BasicConstraints, KeyUsage } from '@peculiar/asn1-x509';
import ipaddr from 'ipaddr.js';
import { config } from './config.ts';
import { HttpError, badRequest, forbidden } from './http.ts';
import { certificateDetails } from './metadata-trust.ts';
import { inspectionEnabled } from './outbound-transport.ts';

export function ineligible(x: X509Certificate) {
  if (!x.ca) return 'Not a signing CA';
  if (!(x.validFromDate.getTime() <= Date.now() && x.validToDate.getTime() > Date.now()))
    return 'Expired or not yet valid';
  try {
    const extensions = AsnParser.parse(x.raw, Certificate).tbsCertificate.extensions ?? [];
    const basic = extensions.find((e) => e.extnID === '2.5.29.19');
    const usage = extensions.find((e) => e.extnID === '2.5.29.15');
    if (!basic || !AsnParser.parse(basic.extnValue.buffer, BasicConstraints).cA) return 'Missing CA constraint';
    if (usage && !AsnParser.parse(usage.extnValue.buffer, KeyUsage).toJSON().includes('keyCertSign'))
      return 'Cannot sign certificates';
    if (
      extensions.some(
        (e) => e.critical && !['2.5.29.19', '2.5.29.15', '2.5.29.30', '2.5.29.37', '2.5.29.17'].includes(e.extnID),
      )
    )
      return 'Unsupported critical extension';
    if (x.subject === x.issuer && !x.verify(x.publicKey)) return 'Invalid CA signature';
  } catch {
    return 'Invalid certificate extensions';
  }
}

export function parseCA(pem: string) {
  try {
    const encoded = pem
      .trim()
      .match(/^-----BEGIN CERTIFICATE-----\r?\n([a-zA-Z0-9+/=\s]+)\r?\n-----END CERTIFICATE-----$/)?.[1]
      .replace(/\s/g, '');
    const x = new X509Certificate(pem.trim());
    if (x.raw.length <= 65536 && encoded === x.raw.toString('base64') && !ineligible(x)) return x;
  } catch {}
  throw badRequest('Paste one valid public CA certificate in PEM format without a private key.');
}

export function describe(x: X509Certificate) {
  return { ...certificateDetails(x.toString()), ca: x.ca, intermediate: x.ca && x.subject !== x.issuer };
}

const normalize = (address: string) => ipaddr.process(address).toString();
export function checkedAddress(answers: string[]) {
  const own = new Set(
    Object.values(os.networkInterfaces())
      .flat()
      .map((i) => i && normalize(i.address)),
  );
  const normalized = answers.map(normalize);
  if (
    !normalized.length ||
    normalized.some((a) => {
      const ip = ipaddr.parse(a);
      return (
        own.has(a) ||
        ip.range() !== 'unicast' ||
        (ip instanceof ipaddr.IPv6 &&
          (!ip.match(ipaddr.IPv6.parse('2000::'), 3) ||
            ip.match(ipaddr.IPv6.parse('2001::'), 23) ||
            ip.match(ipaddr.IPv6.parse('3fff::'), 20)))
      );
    })
  )
    throw badRequest('Use a public HTTPS host or paste the approved CA.');
  return normalized[0];
}

async function resolve(host: string, signal: AbortSignal) {
  if (net.isIP(host)) return [host];
  const resolver = new Resolver();
  const cancel = () => resolver.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return (
      await Promise.all(
        [resolver.resolve4(host), resolver.resolve6(host)].map((p) =>
          p.catch((e) => {
            if (e.code === 'ENODATA') return [];
            throw e;
          }),
        ),
      )
    ).flat();
  } finally {
    cancel();
    signal.removeEventListener('abort', cancel);
  }
}

// Observation uses an empty store. Recheck each possible path against that
// anchor alone on the same numeric destination before offering it.
export async function observe(host: string, address: string, port: number, signal: AbortSignal) {
  async function handshake(anchor?: X509Certificate) {
    signal.throwIfAborted();
    const socket = tls.connect({
      host: address,
      port,
      servername: net.isIP(host) ? undefined : host,
      ca: anchor ? [anchor.toString()] : [],
      rejectUnauthorized: !!anchor,
      allowPartialTrustChain: !!anchor,
      checkServerIdentity: (_, cert) => tls.checkServerIdentity(host, cert),
    });
    try {
      await once(socket, 'secureConnect', { signal });
      if (!socket.remoteAddress || normalize(socket.remoteAddress) !== address)
        throw badRequest('Unexpected peer');
      const peer = socket.getPeerCertificate(true);
      if (tls.checkServerIdentity(host, peer))
        throw badRequest('The certificate does not match the requested host.');
      return peer;
    } finally {
      socket.destroy();
    }
  }
  let cert = await handshake();
  const chain: X509Certificate[] = [];
  let bytes = 0;
  while (cert?.raw && !chain.some((x) => x.raw.equals(cert.raw))) {
    bytes += cert.raw.length;
    if (bytes > 65536 || chain.length >= 8) throw badRequest('Certificate chain too large.');
    chain.push(new X509Certificate(cert.raw));
    cert = cert.issuerCertificate;
  }
  const result = [];
  let linked = true;
  for (const [index, x] of chain.entries()) {
    const child = chain[index - 1];
    if (child) linked = linked && child.checkIssued(x) && child.verify(x.publicKey);
    let reason = index === 0 ? 'Server certificate' : ineligible(x);
    if (!reason) {
      try {
        if (!linked || !(await handshake(x)).raw.equals(chain[0].raw)) reason = 'Unverified issuer';
      } catch {
        signal.throwIfAborted();
        reason = 'Invalid server path';
      }
    }
    result.push({ x, reason });
  }
  return result;
}

const limits = new Map<string, { active: number; start: number; count: number }>();
let active = 0;
export async function inspect(value: string, admin: string, request: AbortSignal) {
  if (!inspectionEnabled)
    throw Object.assign(forbidden('URL inspection disabled. Paste your approved CA.'), {
      code: 'inspection_disabled',
    });
  const invalid = () => badRequest('Enter a public HTTPS URL on port 443 without credentials.');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid();
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (
    value.length > 4096 ||
    !/^https:\/\//i.test(value) ||
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    host === new URL(config.publicUrl).hostname.replace(/\.$/, '') ||
    host === os.hostname().toLowerCase() ||
    (!net.isIP(host) && (!host.includes('.') || /\.(localhost|local|internal|lan|home|arpa)$/.test(host)))
  )
    throw invalid();
  const now = Date.now();
  for (const [key, r] of limits) if (!r.active && now - r.start >= 60000) limits.delete(key);
  const limit = limits.get(admin) ?? { start: now, count: 0, active: 0 };
  if (active >= 8 || limit.active >= 2 || limit.count >= 10)
    throw new HttpError(429, 'Too many inspections. Try again later.');
  limits.set(admin, limit);
  limit.active++;
  limit.count++;
  active++;
  const signal = AbortSignal.any([request, AbortSignal.timeout(5000)]);
  try {
    signal.throwIfAborted();
    const address = checkedAddress(await resolve(host, signal));
    return await observe(host, address, 443, signal);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw badRequest('Could not inspect this host. Ask IT for the public CA and paste it.');
  } finally {
    active--;
    limit.active--;
  }
}
