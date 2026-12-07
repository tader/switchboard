// Self-contained plugin types live in api.ts so installed plugins can bundle one file.
export type {
  Category,
  Coverage,
  Page,
  Resource,
  Calendar,
  CalendarEvent,
  MailCollection,
  Address,
  EmailMessage,
  EmailDraft,
  Conversation,
  Message,
  WriteReceipt,
  ContractContext,
  ContractChangeBatch,
  ContractWatchContext,
  ContractOperation,
  ContractDefinition,
  ChangeEvent,
  FilesystemAuthorizationContext,
  FilesystemContext,
  FilesystemRejection,
  FilesystemPath,
  FilesystemEntry,
  FilesystemRoot,
  FilesystemUpload,
} from "../plugins/api.ts";
import { bindLegacyOperation, contractDescriptor } from "./registry.ts";
import type { ContractDefinition } from "../plugins/api.ts";

export const CONTRACT_OPERATIONS = Object.freeze({
  calendar: operationNames("calendar"),
  email: operationNames("email"),
  messaging: operationNames("messaging"),
  filesystem: operationNames("filesystem"),
});

function operationNames(category: string) {
  return Object.freeze(contractDescriptor(category)!.operations.map(({ name }) => name));
}

export function validateDefinition(value: ContractDefinition) {
  if (
    value.version !== 1 ||
    typeof value.available !== "function" ||
    !value.operations ||
    typeof value.operations !== "object"
  )
    throw Error("Invalid shared contract");
  for (const key of ["collect", "watch"] as const)
    if (value[key] !== undefined && typeof value[key] !== "function")
      throw Error("Invalid contract " + key);
  for (const name of Object.keys(value.operations)) {
    const binding = bindLegacyOperation(value, name);
    if (!binding) throw Error("Invalid contract operation " + name);
    const { handler: op, operation } = binding;
    if (
      typeof op.readOnly !== "boolean" ||
      typeof op.invoke !== "function" ||
      (operation.policy === "filesystem-v1" && typeof op.authorize !== "function") ||
      !op.inputSchema ||
      !op.outputSchema ||
      (op.inputConstraints !== undefined &&
        typeof op.inputConstraints !== "function")
    )
      throw Error("Invalid contract operation " + name);
    if (op.readOnly !== (operation.effect === "read"))
      throw Error("Incorrect contract mutation classification " + name);
  }
}
