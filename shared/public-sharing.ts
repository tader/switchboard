/** Private desktop manager/core IPC v2. Never expose these messages as HTTP. */
export const SHARING_PROTOCOL = 2 as const;
/** Emitted by the bridge itself, independently of any core status it forwards. */
export const SHARING_BRIDGE_CAPABILITIES = Object.freeze({ protocol: SHARING_PROTOCOL, priorityStop: true } as const);
export const STABLE_ENDPOINT_RECOVERY_CODE = 'stable_endpoint_recovery_required';
export function supportsPublicSharing(bridge: unknown, core: unknown): boolean {
  if (!bridge || typeof bridge !== 'object' || !core || typeof core !== 'object') return false;
  const b = bridge as Record<string, unknown>, c = core as Record<string, unknown>;
  return b.protocol === SHARING_PROTOCOL && b.priorityStop === true
    && c.protocol === SHARING_PROTOCOL && c.priorityStop === true
    && c.ingress === 'loopback-tls' && c.proof === 'manager-https-v2'
    && typeof c.instance === 'string' && c.instance.length > 0;
}
export type SharingMode = 'instant' | 'stable';
export interface SharingIdentity { protocol: typeof SHARING_PROTOCOL; instance: string }
export type SharingRequest = SharingIdentity & (
  | { operation: 'status' | 'stop' }
  | { operation: 'suspend' | 'recover'; generation: string }
  | { operation: 'prepare'; mode: SharingMode; cert: string; key: string }
  | { operation: 'stage'; generation: string; origin: string }
  | { operation: 'commit'; generation: string; proof: string }
  | { operation: 'revoke'; generation: string }
);
export interface SharingCapabilities extends SharingIdentity {
  priorityStop: true;
  modes: SharingMode[];
  ingress: 'loopback-tls';
  proof: 'manager-https-v2';
  instantSse: false;
}
export interface SharingStatus extends SharingCapabilities {
  state: 'off' | 'online' | 'suspended';
  generation?: string;
  mode?: SharingMode;
  urls?: { web: string; api: string; mcp: string };
}
export interface SharingPrepared {
  generation: string;
  ingressUrl: string;
  fingerprint256: string;
  expiresAt: number;
}
export interface SharingStaged {
  generation: string;
  probeUrl: string;
  expectedResponse: string;
  expiresAt: number;
}

/** Optional observation on this generation's revoke reply, never an activation proof. */
export interface SharingRevoked extends SharingStatus { proofRequestSeen?: boolean }
