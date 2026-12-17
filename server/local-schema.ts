import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import type { LocalOperation, ServiceDefinition } from './plugins/api.ts';

const validators = new WeakMap<LocalOperation, { input: ValidateFunction; output: ValidateFunction }>();
export function validateLocalOperations(service: ServiceDefinition) {
  const ops = service.localOperations;
  if (
    !Array.isArray(ops) ||
    !ops.length ||
    ops.length > 100 ||
    service.kind === 'mcp' ||
    service.openapi ||
    service.baseUrl
  )
    throw Error('Local operations require a local service without upstream HTTP');
  const ids = new Set<string>();
  const ajv = new Ajv2020({ ownProperties: true, addUsedSchema: false });
  for (const op of ops) {
    if (
      typeof op.id !== 'string' ||
      !/^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/.test(op.id) ||
      ids.has(op.id) ||
      typeof op.summary !== 'string' ||
      !op.summary.trim() ||
      typeof op.readOnly !== 'boolean' ||
      typeof op.run !== 'function' ||
      Buffer.byteLength(JSON.stringify(op)) > 32768
    )
      throw Error('Invalid or duplicate local operation');
    ids.add(op.id);
    for (const schema of [op.inputSchema, op.outputSchema]) {
      if (schema.type !== 'object' || schema.additionalProperties !== false || schema.$async)
        throw Error('Local operations require closed object schemas');
    }
    validators.set(op, { input: ajv.compile(op.inputSchema), output: ajv.compile(op.outputSchema) });
  }
}
export function localValidator(op: LocalOperation) {
  return validators.get(op)!;
}
