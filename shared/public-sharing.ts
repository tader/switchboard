/** Private desktop manager/core IPC v1. Never expose these messages as HTTP. */
export const SHARING_PROTOCOL = 1 as const;
export type SharingMode = 'instant' | 'stable';
export interface SharingIdentity { protocol: typeof SHARING_PROTOCOL; instance: string }
export type SharingRequest = SharingIdentity & (
  | { operation: 'status' }
  | { operation: 'prepare'; mode: SharingMode; cert: string; key: string }
  | { operation: 'stage'; generation: string; origin: string }
  | { operation: 'commit'; generation: string; proof: string }
  | { operation: 'revoke'; generation: string }
);
export interface SharingCapabilities extends SharingIdentity {
  modes: SharingMode[];
  ingress: 'loopback-tls';
  proof: 'manager-https-v1';
  instantSse: false;
}
export interface SharingStatus extends SharingCapabilities {
  state: 'off' | 'online';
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
