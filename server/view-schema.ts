import { z } from 'zod';
import type {
  ConnectionViewDefinition,
  ServiceDefinition,
  ViewField,
  ViewSchema,
  ViewScreen,
  ViewValues,
} from './plugins/api.ts';

export const viewLimit = 1024 * 1024;
export const fileLimit = 16 * viewLimit;
export const encodedLimit = 4 * Math.ceil(fileLimit / 3);
const encodedFile = z
  .string()
  .max(encodedLimit)
  .refine(value => {
    if (value.length > encodedLimit) return false;
    const bytes = Buffer.from(value, 'base64');
    return bytes.length <= fileLimit && bytes.toString('base64') === value;
  });
const key = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/)
  .refine(k => !(k in Object.prototype));
const id = key.refine(k => k === k.toLowerCase());
const label = z
  .string()
  .max(200)
  .refine(s => !!s.trim());
const text = z.string().refine(s => Buffer.byteLength(s) <= viewLimit / 4);
const scalar = z.union([text, z.boolean(), z.number()]);
const values = z.record(key, scalar).refine(v => Object.keys(v).length <= 64);
const unique = (keys: string[]) => new Set(keys).size === keys.length;
const keys = z.array(key).max(64).refine(unique);
const spec = z
  .strictObject({
    type: z.enum(['string', 'number', 'integer', 'boolean']),
    enum: z.array(scalar).min(1).max(100).optional(),
    minLength: z.int().nonnegative().optional(),
    maxLength: z.int().nonnegative().optional(),
  })
  .refine(
    p =>
      (p.type === 'string' || (p.minLength === undefined && p.maxLength === undefined)) &&
      (p.minLength ?? 0) <= (p.maxLength ?? Infinity),
  );
const schema = z
  .strictObject({
    type: z.literal('object'),
    additionalProperties: z.literal(false),
    properties: z.record(key, spec),
    required: keys.optional(),
  })
  .refine(
    s => Object.keys(s.properties).length <= 64 && s.required?.every(k => Object.hasOwn(s.properties, k)) !== false,
  );
const fn = z.custom<Function>(x => typeof x === 'function');
const declaration = z.strictObject({
  version: z.literal(1),
  id,
  title: label,
  methods: z.array(label).min(1).refine(unique).optional(),
  querySchema: schema,
  render: fn,
  commands: z.record(
    id,
    z.strictObject({
      upload: z.boolean().optional(),
      policy: key.optional(),
      confirm: z.strictObject({ title: label, accept: label }).optional(),
      inputSchema: schema,
      run: fn,
    }),
  ),
});

export function matches(s: ViewSchema, input: ViewValues) {
  return (
    s.required?.every(k => Object.hasOwn(input, k)) !== false &&
    Object.entries(input).every(([k, v]) => {
      const p = s.properties[k];
      return (
        Object.hasOwn(s.properties, k) &&
        (p.type === 'integer' ? Number.isSafeInteger(v) : typeof v === p.type) &&
        (!p.enum || p.enum.includes(v)) &&
        (typeof v !== 'string' || (v.length >= (p.minLength ?? 0) && v.length <= (p.maxLength ?? Infinity)))
      );
    })
  );
}
function ensure(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid connection view');
}
export function validateViews(service: ServiceDefinition) {
  const views = service.views!;
  ensure(service.kind !== 'mcp' && Array.isArray(views) && views.length <= 32 && unique(views.map(v => v.id)));
  for (const view of views) {
    ensure(Number.isSafeInteger(view.version) && view.version >= 1);
    if (view.version !== 1) continue;
    ensure(declaration.safeParse(view).success && matches(view.querySchema, {}));
    ensure(view.methods?.every(m => service.authMethods.some(a => a.id === m)) !== false);
    for (const cmd of Object.values(view.commands))
      ensure(!cmd.policy || service.connectionPolicies?.some(p => p.key === cmd.policy));
  }
}

const fieldBase = { key, label, required: z.boolean().optional() };
const field = z.discriminatedUnion('type', [
  z.strictObject({
    ...fieldBase,
    type: z.enum(['text', 'multiline', 'markdown']),
    value: text,
    maxLength: z.int().positive().optional(),
  }),
  z.strictObject({ ...fieldBase, type: z.literal('toggle'), value: z.boolean() }),
  z.strictObject({
    ...fieldBase,
    type: z.literal('select'),
    description: label.optional(),
    status: label.optional(),
    value: text,
    options: z
      .array(z.strictObject({ value: text, label }))
      .min(1)
      .max(100),
  }),
]);
const action = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('navigate'), label, query: values }),
  z.strictObject({ kind: z.literal('submit'), label, command: id, args: values, fields: keys.optional() }),
]);
const collection = z.strictObject({
  kind: z.literal('collection'),
  selected: label.optional(),
  empty: label.optional(),
  search: z.strictObject({ key, query: values }).optional(),
  previous: values.optional(),
  next: values.optional(),
  rows: z
    .array(
      z.strictObject({
        id: label,
        title: label,
        icon: z.enum(['folder', 'file', 'group']).optional(),
        description: text.optional(),
        status: label.optional(),
        query: values,
      }),
    )
    .max(100),
});
const screen: z.ZodType<ViewScreen> = z.lazy(() =>
  z.discriminatedUnion('kind', [
    ...action.options,
    collection,
    z.strictObject({
      kind: z.literal('toolbar'),
      title: label.optional(),
      description: text.optional(),
      actions: z.array(action).max(16),
      primary: z.boolean().optional(),
      selector: z.strictObject({
        label,
        selected: z.int().nonnegative(),
        options: z.array(z.strictObject({ label, query: values })).min(2).max(6),
      }).optional(),
    }),
    z.strictObject({ kind: z.literal('stack'), children: z.array(screen) }),
    z.strictObject({ kind: z.literal('split'), list: collection, detail: screen }),
    z.strictObject({
      kind: z.literal('tabs'),
      tabs: z
        .array(z.strictObject({ key, title: label, content: screen }))
        .min(1)
        .max(20),
    }),
    z.strictObject({ kind: z.literal('properties'), items: z.array(z.strictObject({ label, value: text })).max(100) }),
    z.strictObject({ kind: z.literal('text'), text }),
    z.strictObject({ kind: z.literal('notice'), text, tone: z.enum(['info', 'warning']).optional() }),
    z.strictObject({ kind: z.literal('preview'), text }),
    z.strictObject({ kind: z.literal('diff'), before: text, after: text }),
    z.strictObject({
      kind: z.literal('form'),
      key,
      title: label,
      matrix: z.strictObject({ subject: label, status: label.optional() }).optional(),
      fields: z.array(field).min(1).max(64),
      tools: z
        .array(z.strictObject({ kind: z.enum(['preview', 'diff']), field: key }))
        .max(16)
        .optional(),
      actions: z.array(action).max(32),
    }),
  ]),
);
const outcome = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('saved'), next: values }),
  z.strictObject({ kind: z.literal('review'), next: values }),
  z.strictObject({ kind: z.literal('invalid'), errors: z.record(key, label) }),
  z.strictObject({ kind: z.literal('conflict'), latest: z.strictObject({ revision: label, values }) }),
  z.strictObject({ kind: z.literal('uncertain') }),
]);
export const renderBody = z.strictObject({
  version: z.literal(1),
  query: values,
  stamp: z.string().max(2048).optional(),
});
export const commandBody = z.strictObject({
  version: z.literal(1),
  input: values,
  file: encodedFile.optional(),
  stamp: z.string().max(2048),
  intentId: z.string().regex(/^[a-zA-Z0-9_-]{16,96}$/),
});

// Freeze the wire representation before validation. Bound recursion before the recursive parser.
function snapshot(value: unknown) {
  const encoded = JSON.stringify(value);
  ensure(encoded && Buffer.byteLength(encoded) <= viewLimit);
  const result = JSON.parse(encoded);
  function visit(x: unknown, depth: number) {
    ensure(depth <= 32);
    if (x && typeof x === 'object') for (const v of Object.values(x)) visit(v, depth + 1);
  }
  visit(result, 0);
  return result;
}
export function parseOutcome(view: ConnectionViewDefinition, value: unknown) {
  if ((value as { kind?: string } | null)?.kind === 'download') {
    return z
      .strictObject({
        kind: z.literal('download'),
        filename: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}\.(?:json|txt|zip)$/),
        base64: encodedFile,
      })
      .parse(value);
  }
  const result = outcome.parse(snapshot(value));
  if (result.kind === 'saved' || result.kind === 'review') ensure(matches(view.querySchema, result.next));
  return result;
}
export function parseScreen(view: ConnectionViewDefinition, value: unknown, policies: Record<string, boolean>, labels?: ReadonlyMap<string,string>) {
  const root = screen.parse(snapshot(value));
  const commands: Record<string, { disabled: boolean; upload?: boolean; confirm?: { title: string; accept: string } }> =
    {};
  let count = 0,
    forms = 0;
  const query = (q: ViewValues) => ensure(matches(view.querySchema, q));
  function walk(node: ViewScreen, depth: number, fields: ViewField[] = []) {
    ensure(++count <= 200 && depth <= 8);
    const child = (n: ViewScreen) => walk(n, depth + 1);
    switch (node.kind) {
      case 'toolbar':
        if (node.selector) {
          const { options, selected } = node.selector;
          ensure(selected < options.length && unique(options.map(o => o.label)));
          options.forEach(o => query(o.query));
        }
        node.actions.forEach(child);
        break;
      case 'stack':
        node.children.forEach(child);
        break;
      case 'split':
        child(node.list);
        child(node.detail);
        break;
      case 'tabs':
        ensure(unique(node.tabs.map(t => t.key)));
        node.tabs.forEach(t => child(t.content));
        break;
      case 'collection':
        ensure(unique(node.rows.map(r => r.id)));
        node.rows.forEach(r => query(r.query));
        if (node.previous) query(node.previous);
        if (node.next) query(node.next);
        if (node.search) {
          const { key, query: q } = node.search;
          ensure(view.querySchema.properties[key]?.type === 'string');
          query({ ...q, [key]: q[key] ?? '' });
        }
        break;
      case 'navigate':
        query(node.query);
        break;
      case 'form':
        ensure(++forms === 1 && unique(node.fields.map(f => f.key)));
        if (node.matrix) {
          const first = node.fields[0];
          ensure(first.type === 'select' && first.options.length <= 6);
          ensure(
            node.fields.every(f => f.type === 'select' && JSON.stringify(f.options) === JSON.stringify(first.options)),
          );
        }
        for (const f of node.fields) {
          if (f.type === 'select') ensure(unique(f.options.map(o => o.value)) && f.options.some(o => o.value === f.value));
          const prefix = /^(?:Client|Role) [0-9a-f]{10}\b/.exec(f.label)?.[0];
          const name = prefix && labels?.get(prefix);
          if (name) f.label = (name.slice(0,80) + ' · ' + f.label).slice(0,200);
        }
        for (const tool of node.tools ?? [])
          ensure(node.fields.some(f => f.key === tool.field && typeof f.value === 'string'));
        node.actions.forEach(a => walk(a, depth + 1, node.fields));
        break;
      case 'submit': {
        const cmd = view.commands[node.command];
        ensure(cmd && Object.hasOwn(view.commands, node.command));
        ensure(matches({ ...cmd.inputSchema, required: [] }, node.args));
        const input = { ...node.args };
        for (const name of node.fields ?? []) {
          const field = fields.find(f => f.key === name);
          ensure(field && !Object.hasOwn(input, name) && cmd.inputSchema.properties[name]?.type === typeof field.value);
          input[name] = field.value;
        }
        // A blank new-record form can be invalid until the user fills it.
        ensure(cmd.inputSchema.required?.every(k => Object.hasOwn(input, k)) !== false);
        commands[node.command] = {
          ...(cmd.upload ? { upload: true } : {}),
          disabled: !!cmd.policy && policies[cmd.policy] !== true,
          confirm: cmd.confirm && { title: cmd.confirm.title, accept: cmd.confirm.accept },
        };
        break;
      }
    }
  }
  walk(root, 1);
  return { screen: root, commands };
}

const commandData = z.strictObject({
  policy: key.optional(),
  confirm: z.strictObject({ title: label, accept: label }).optional(),
  inputSchema: schema,
});
const viewData = z.strictObject({
  version: z.literal(1),
  id,
  title: label,
  methods: z.array(label).min(1).refine(unique).optional(),
  querySchema: schema,
});
export const isolatedViews = z.array(viewData.extend({ commands: z.record(id, commandData) })).max(32);
