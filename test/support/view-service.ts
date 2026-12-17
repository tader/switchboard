import type {
  PluginContext,
  PluginInstance,
  ViewSchema,
  ConnectionViewDefinition,
  AuthMethod,
} from '../../server/plugins/api.ts';

const empty: ViewSchema = { type: 'object', properties: {}, additionalProperties: false };
const auth: AuthMethod = {
  id: 'local',
  name: 'Local',
  connect: () => ({ credentials: { synthetic: true } }),
  authorize() {},
};

export default function setup(ctx: Pick<PluginContext, 'capabilities'>): PluginInstance {
  if (ctx.capabilities?.connectionViews !== 1) throw Error('Missing view capability');
  const values = new Map<string, { body: string; revision: string }>();
  const records = [
    { id: 'one', title: 'Weekly update', body: '# Weekly update\n\n- What changed?\n- What comes next?' },
    { id: 'two', title: 'Meeting notes', body: '# Decisions\n\nList the next steps.' },
  ];
  const editor: ConnectionViewDefinition = {
    id: 'templates',
    title: 'Templates',
    version: 1,
    querySchema: { ...empty, properties: { selected: { type: 'string', enum: ['one', 'two'] } } },
    async render({ selected = 'one' }, { binding }) {
      const record = records.find(r => r.id === selected)!;
      const saved = values.get(binding.storageKey + selected);
      return {
        kind: 'split',
        list: {
          kind: 'collection',
          selected: record.id,
          rows: records.map(r => ({ id: r.id, title: r.title, query: { selected: r.id } })),
        },
        detail: {
          kind: 'form',
          key: 'editor',
          title: record.title,
          fields: [{ type: 'markdown', key: 'body', label: 'Body', value: saved?.body ?? record.body, required: true }],
          tools: [
            { kind: 'preview', field: 'body' },
            { kind: 'diff', field: 'body' },
          ],
          actions: [
            {
              kind: 'submit',
              command: 'save',
              label: 'Save revision',
              args: { selected, revision: saved?.revision ?? '0' },
              fields: ['body'],
            },
          ],
        },
      };
    },
    commands: {
      save: {
        inputSchema: {
          ...empty,
          properties: {
            selected: { type: 'string', enum: ['one', 'two'] },
            revision: { type: 'string' },
            body: { type: 'string' },
          },
          required: ['selected', 'revision', 'body'],
        },
        async run({ selected, revision, body }, ctx) {
          if (!String(body).trim()) return { kind: 'invalid', errors: { body: 'Enter text' } };
          const key = ctx.binding.storageKey + selected;
          const prior = values.get(key);
          if (prior && prior.revision !== revision)
            return { kind: 'conflict', latest: { revision: prior.revision, values: { body: prior.body } } };
          ctx.checkAccess();
          values.set(key, { revision: String(Number(revision) + 1), body: String(body) });
          return { kind: 'saved', next: { selected } };
        },
      },
    },
  };
  const approved = new Set<string>();
  const review: ConnectionViewDefinition = {
    id: 'review',
    title: 'Review queue',
    version: 1,
    querySchema: empty,
    async render(_q, { binding }) {
      if (approved.has(binding.storageKey)) return { kind: 'notice', text: 'Approved' };
      return {
        kind: 'stack',
        children: [
          { kind: 'properties', items: [{ label: 'Request', value: 'Weekend coverage' }] },
          { kind: 'diff', before: 'Saturday 08–12', after: 'Saturday 08–16' },
          { kind: 'submit', label: 'Approve', command: 'approve', args: {} },
        ],
      };
    },
    commands: {
      approve: {
        inputSchema: empty,
        confirm: { title: 'Approve request?', accept: 'Approve' },
        async run(_input, ctx) {
          ctx.checkAccess();
          approved.add(ctx.binding.storageKey);
          return { kind: 'saved', next: {} };
        },
      },
    },
  };
  return {
    services: [
      { id: 'sample-documents', name: 'Documents', authMethods: [auth], views: [editor] },
      { id: 'sample-review', name: 'Requests', authMethods: [auth], views: [review] },
    ],
  };
}
