import type { ContractView, OperationView } from "./engine.ts";
import { filesystemEnvelope } from "./filesystem-schema.ts";
import { legacyOperation } from "./registry.ts";

function recognized(advertised: OperationView) {
  const binding = legacyOperation(advertised.name);
  if (binding && advertised.category === binding.operation.category &&
      advertised.readOnly === (binding.operation.effect === "read"))
    return binding;
}

export function peerEventCategories(view: ContractView) {
  const categories = new Set<OperationView["category"]>();
  for (const advertised of view.operations) {
    const binding = recognized(advertised);
    if (binding?.contract.changeEvents && binding.operation.effect === "read")
      categories.add(binding.operation.category);
  }
  return [...categories];
}

export function normalizePeerContract(view: ContractView): ContractView {
  if (view.operations.some((op) => op.category === "filesystem"))
    filesystemEnvelope(view, true);
  const operations = view.operations.flatMap((advertised) => {
    const binding = recognized(advertised);
    if (!binding) return [];
    return [{
      ...advertised,
      inputSchema: binding.operation.inputSchema,
      outputSchema: binding.operation.outputSchema,
    }];
  });
  const eligible = peerEventCategories({ ...view, operations }).length > 0;
  const normalized = {
    ...view,
    operations,
    changes: {
      native: eligible && view.changes.native === true,
      reconciliation: eligible && view.changes.reconciliation === true,
    },
  };
  if (operations.some((op) => op.category === "filesystem"))
    filesystemEnvelope(normalized, true);
  return normalized;
}
