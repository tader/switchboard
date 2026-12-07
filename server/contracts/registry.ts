import { createHash } from "node:crypto";
import type { Category, ContractDefinition } from "../plugins/api.ts";
import { calendarOperations } from "./calendar-schema.ts";
import { emailOperations } from "./email-schema.ts";
import { filesystemOperations, FILESYSTEM_CHUNK, FILESYSTEM_REVISION } from "./filesystem-schema.ts";
import { messagingOperations } from "./messaging-schema.ts";

export interface ContractSelector {
  readonly id: Category;
  readonly major: number;
  readonly revision: number;
  readonly digest: string;
}

type Schema = Record<string, unknown>;
type Effect = "read" | "durable" | "staged-chunk";
type Policy = "standard-v1" | "filesystem-v1";

export interface OperationDescriptor {
  readonly name: string;
  readonly category: Category;
  readonly effect: Effect;
  readonly policy: Policy;
  readonly inputSchema: Readonly<Schema>;
  readonly outputSchema: Readonly<Schema>;
}

export interface ContractDescriptor {
  readonly selector: ContractSelector;
  readonly operations: readonly OperationDescriptor[];
  readonly changeEvents: boolean;
}

function freeze<T extends object>(value: T): Readonly<T> {
  for (const child of Object.values(value))
    if (child && typeof child === "object" && !Object.isFrozen(child)) freeze(child);
  return Object.freeze(value);
}

function builtin(
  id: Category,
  revision: number,
  schemas: Record<string, { inputSchema: Schema; outputSchema: Schema }>,
  reads: readonly string[],
  policy: Policy,
  changeEvents: boolean,
): ContractDescriptor {
  const operations = Object.keys(schemas).map((name): OperationDescriptor => ({
    name,
    category: id,
    effect: reads.includes(name) ? "read" : name === FILESYSTEM_CHUNK ? "staged-chunk" : "durable",
    policy,
    ...structuredClone(schemas[name]),
  }));
  const identity = { id, major: 1, revision };
  const digest = createHash("sha256")
    .update(JSON.stringify({ ...identity, operations, changeEvents }))
    .digest("hex");
  return freeze({ selector: { ...identity, digest }, operations, changeEvents });
}

const builtins = [
  builtin("calendar", 1, calendarOperations, [
    "calendar.calendars.list", "calendar.events.list", "calendar.events.get",
  ], "standard-v1", true),
  builtin("email", 1, emailOperations, [
    "email.mailboxes.list", "email.messages.list", "email.messages.get",
    "email.drafts.list", "email.drafts.get",
  ], "standard-v1", true),
  builtin("messaging", 1, messagingOperations, [
    "messaging.conversations.list", "messaging.conversations.get",
    "messaging.messages.list", "messaging.messages.get", "messaging.threads.list",
  ], "standard-v1", true),
  builtin("filesystem", FILESYSTEM_REVISION, filesystemOperations, [
    "filesystem.roots.list", "filesystem.entries.list", "filesystem.entries.get",
    "filesystem.content.get", "filesystem.uploads.get",
  ], "filesystem-v1", false),
];

const aliases = new Map<string, ContractDescriptor>();
const operations = new Map<string, { contract: ContractDescriptor; operation: OperationDescriptor }>();
for (const contract of builtins) {
  aliases.set(contract.selector.id, contract);
  for (const operation of contract.operations) {
    if (!operation.name.startsWith(contract.selector.id + ".") || operations.has(operation.name))
      throw Error("Invalid built-in contract operation " + operation.name);
    operations.set(operation.name, Object.freeze({ contract, operation }));
  }
}

export function contractDescriptor(category: string) {
  return aliases.get(category);
}

export function legacyOperation(name: string) {
  return operations.get(name);
}

export function resolveContract(selector: ContractSelector) {
  const descriptor = contractDescriptor(selector.id);
  if (descriptor?.selector.major === selector.major &&
      descriptor.selector.revision === selector.revision &&
      descriptor.selector.digest === selector.digest)
    return descriptor;
}

export function bindLegacyOperation(definition: ContractDefinition, name: string) {
  const binding = legacyOperation(name);
  if (definition.version !== 1 || !binding || !Object.hasOwn(definition.operations, name))
    return;
  const handler = definition.operations[name];
  if (!handler || handler.category !== binding.operation.category)
    return;
  return { ...binding, handler };
}

export function supportsContractEvents(category: string) {
  return contractDescriptor(category)?.changeEvents === true;
}

export function hasEventRead(definition: ContractDefinition, names: readonly string[]) {
  return names.some((name) => {
    const binding = bindLegacyOperation(definition, name);
    return binding?.contract.changeEvents && binding.operation.effect === "read";
  });
}
