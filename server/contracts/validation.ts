import { Ajv, type ValidateFunction } from "ajv";
import { canonical } from "./store.ts";

export const MAX_CONTRACT_VALIDATORS = 128;
export const MAX_CONTRACT_SCHEMA_BYTES = 4 * 1024 * 1024;

/** Peer discovery and binding constraints can return fresh schema objects on every call.
 * Reuse equivalent schemas by content, with an LRU bound for changing schemas.
 * Each entry owns its compiler: Ajv retains schemas AND generated-code scope values,
 * so removeSchema() on a shared compiler would not release all evicted state. */
export class ContractValidators {
  private readonly entries = new Map<string, { validate: ValidateFunction; bytes: number }>();
  private bytes = 0;

  get size() { return this.entries.size; }
  get schemaBytes() { return this.bytes; }

  get(schema: Record<string, unknown>): ValidateFunction {
    const key = canonical(schema);
    const cached = this.entries.get(key);
    if (cached) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return cached.validate;
    }
    const bytes = Buffer.byteLength(key);
    const validate = new Ajv({ strict: false, allErrors: true }).compile(schema);
    // Oversized schemas may be validated, but must not occupy the retained cache.
    if (bytes > MAX_CONTRACT_SCHEMA_BYTES) return validate;
    while (this.entries.size >= MAX_CONTRACT_VALIDATORS || this.bytes + bytes > MAX_CONTRACT_SCHEMA_BYTES) {
      const oldest = this.entries.keys().next().value!;
      this.bytes -= this.entries.get(oldest)!.bytes;
      this.entries.delete(oldest);
    }
    this.entries.set(key, { validate, bytes });
    this.bytes += bytes;
    return validate;
  }
}
