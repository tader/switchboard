import { useId, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, FileText, Folder, Users, Upload } from 'lucide-react';
import type { ViewAction, ViewCollection, ViewForm, ViewScreen, ViewValues } from '../../../server/plugins/api';
import { cx } from '../lib';
import { Alert, Button, Input, Select, Tabs, Textarea } from './ui';

export interface Controls {
  act: (action: ViewAction, file?: File) => Promise<void>;
  commands: Record<string, { disabled: boolean; upload?: boolean; confirm?: { title: string; accept: string } }>;
  draft: ViewValues;
  base: ViewValues;
  locked: boolean;
  errors: Record<string, string>;
  update: (key: string, value: string | boolean) => void;
}
type Props = { node: ViewScreen; controls: Controls };
const card = 'rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900';
const muted = 'text-[13px] text-zinc-600 dark:text-zinc-400';

// Render only text nodes. No HTML, images, link targets or external resources.
function Preview({ text }: { text: string }) {
  const lines = text.split('\n');
  if (lines.length > 1500 || text.length > 65536) return <pre className="whitespace-pre-wrap">{text}</pre>;
  return (
    <div className="space-y-2 text-sm leading-6">
      {lines.map((line, i) => {
        if (/^#{1,6} /.test(line))
          return (
            <h3 key={i} className="pt-2 text-lg font-semibold">
              {line.replace(/^#+ /, '')}
            </h3>
          );
        if (/^[-*] /.test(line))
          return (
            <div key={i} className="pl-4">
              • {line.slice(2)}
            </div>
          );
        return (
          <p key={i} className="whitespace-pre-wrap">
            {line || ' '}
          </p>
        );
      })}
    </div>
  );
}

// Bound the longest-common-subsequence matrix and DOM work for long documents.
export function Comparison({ before, after }: { before: string; after: string }) {
  if (before === after) return <p className={muted}>No changes</p>;
  const a = before.split('\n'),
    b = after.split('\n');
  if (a.length + b.length > 1500 || before.length + after.length > 131072)
    return (
      <div className="space-y-2">
        <strong>Before</strong>
        <pre className="whitespace-pre-wrap">{before}</pre>
        <strong>After</strong>
        <pre className="whitespace-pre-wrap">{after}</pre>
      </div>
    );
  const scores = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      scores[i][j] = a[i] === b[j] ? 1 + scores[i + 1][j + 1] : Math.max(scores[i + 1][j], scores[i][j + 1]);
  const rows: ReactNode[] = [];
  let i = 0,
    j = 0;
  while (i < a.length || j < b.length) {
    const same = i < a.length && j < b.length && a[i] === b[j];
    const remove = !same && (j === b.length || (i < a.length && scores[i + 1][j] >= scores[i][j + 1]));
    const line = remove ? a[i++] : b[j++];
    if (same) i++;
    rows.push(
      <div
        key={rows.length}
        className={cx(
          'px-2 py-0.5',
          !same &&
            (remove
              ? 'bg-rose-50 text-rose-800 dark:bg-rose-950 dark:text-rose-200'
              : 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200'),
        )}
      >
        {same ? '  ' : remove ? '− ' : '+ '}
        {line}
      </div>,
    );
  }
  return <div className="whitespace-pre-wrap font-mono text-[13px] leading-5">{rows}</div>;
}
function Action({ action, controls, primary = false }: { action: ViewAction; controls: Controls; primary?: boolean }) {
  const submit = action.kind === 'submit';
  const picker = useRef<HTMLInputElement>(null);
  const upload = submit && controls.commands[action.command].upload;
  const denied = submit && controls.commands[action.command].disabled;
  return (
    <div className="min-w-0">
      {upload && (
        <input
          type="file"
          hidden
          ref={picker}
          onChange={event => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) void controls.act(action, file);
          }}
        />
      )}
      <Button
        icon={upload ? <Upload className="size-4" /> : undefined}
        className="max-w-full !whitespace-normal !h-auto min-h-9 py-1"
        variant={primary ? 'primary' : 'secondary'}
        disabled={denied || (submit && controls.locked)}
        onClick={() => (upload ? picker.current?.click() : controls.act(action))}
      >
        {action.label}
      </Button>
      {denied && <p className={muted}>Disabled by connection policy</p>}
    </div>
  );
}
function Matrix({ form, controls: c }: { form: ViewForm; controls: Controls }) {
  const prefix = useId();
  const first = form.fields[0];
  if (!form.matrix || first.type !== 'select') return null;
  const columns = {
    gridTemplateColumns: `minmax(0, 2fr) repeat(${first.options.length}, minmax(0, 1fr)) ${form.matrix.status ? 'minmax(0, 1fr)' : ''}`,
  };
  const labels = form.matrix;
  return (
    <div className="divide-y divide-zinc-200 dark:divide-zinc-800">
      <div
        aria-hidden
        className={cx(
          muted,
          'hidden sm:grid items-center bg-zinc-50 dark:bg-zinc-800/60 px-3 py-2 font-medium text-center',
        )}
        style={columns}
      >
        <span className="text-left">{labels.subject}</span>
        {first.options.map(o => (
          <span key={o.value}>{o.label}</span>
        ))}
        {labels.status && <span>{labels.status}</span>}
      </div>
      {form.fields.map(
        f =>
          f.type === 'select' && (
            <div
              key={f.key}
              role="radiogroup"
              aria-labelledby={prefix + f.key}
              className={cx(
                'flex flex-wrap sm:grid items-center px-3 py-2 hover:bg-zinc-50 dark:hover:bg-zinc-800/50',
                c.draft[f.key] !== f.value && 'bg-indigo-50 dark:bg-indigo-950/60',
              )}
              style={columns}
            >
              <div className="w-full font-medium" id={prefix + f.key}>
                {f.label}
                {f.description && <div className={cx(muted, 'font-normal')}>{f.description}</div>}
              </div>
              {f.options.map(o => (
                <label
                  key={o.value}
                  className="flex flex-1 items-center justify-center gap-1.5 min-h-11 cursor-pointer text-[13px]"
                >
                  <input
                    type="radio"
                    name={prefix + f.key}
                    value={o.value}
                    checked={c.draft[f.key] === o.value}
                    className="size-4 accent-indigo-600"
                    onChange={() => c.update(f.key, o.value)}
                  />
                  <span className="sm:sr-only">{o.label}</span>
                </label>
              ))}
              {labels.status && (
                <div className="w-full sm:text-center text-[13px] font-medium">
                  <span className="sm:sr-only">{labels.status} · </span>
                  {f.status}
                </div>
              )}
              {c.errors[f.key] && (
                <p role="alert" className="col-span-full text-rose-700 dark:text-rose-300">
                  {c.errors[f.key]}
                </p>
              )}
            </div>
          ),
      )}
    </div>
  );
}

function Editor({ form, controls: c }: { form: ViewForm; controls: Controls }) {
  const prefix = useId();
  const [mode, setMode] = useState('edit');
  const tool = form.tools?.[Number(mode)];
  const primary = form.actions.find(a => a.kind === 'submit');
  return (
    <section className="min-w-0 space-y-4">
      <h2 className="text-base font-semibold">{form.title}</h2>
      {!!form.tools?.length && (
        <Tabs
          className="overflow-x-auto whitespace-nowrap"
          value={mode}
          onChange={setMode}
          tabs={[
            { value: 'edit', label: 'Edit' },
            ...form.tools.map((t, i) => ({
              value: String(i),
              label:
                (t.kind === 'preview' ? 'Preview' : 'Changes') +
                (form.fields.length > 1 ? ' · ' + form.fields.find(f => f.key === t.field)?.label : ''),
            })),
          ]}
        />
      )}
      {tool ? (
        tool.kind === 'preview' ? (
          <Preview text={String(c.draft[tool.field])} />
        ) : (
          <Comparison before={String(c.base[tool.field])} after={String(c.draft[tool.field])} />
        )
      ) : form.matrix ? (
        <Matrix form={form} controls={c} />
      ) : (
        form.fields.map(f => {
          const id = prefix + f.key,
            value = c.draft[f.key],
            error = c.errors[f.key];
          const props = {
            id,
            required: f.required,
            'aria-invalid': !!error,
            'aria-describedby': error ? id + '-error' : undefined,
          };
          return (
            <div className="space-y-1.5" key={f.key}>
              <label className="block text-[13px] font-medium" htmlFor={id}>
                {f.label}
                {f.required ? ' *' : ''}
              </label>
              {f.type === 'toggle' ? (
                <input
                  {...props}
                  type="checkbox"
                  checked={Boolean(value)}
                  onChange={e => c.update(f.key, e.target.checked)}
                />
              ) : f.type === 'select' ? (
                <Select {...props} value={String(value)} onChange={e => c.update(f.key, e.target.value)}>
                  {f.options.map(o => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </Select>
              ) : f.type === 'text' ? (
                <Input
                  {...props}
                  value={String(value)}
                  maxLength={f.maxLength}
                  onChange={e => c.update(f.key, e.target.value)}
                />
              ) : (
                <Textarea
                  {...props}
                  className={cx('min-h-60', f.type === 'markdown' && 'font-mono leading-6')}
                  value={String(value)}
                  maxLength={f.maxLength}
                  onChange={e => c.update(f.key, e.target.value)}
                  onKeyDown={e => {
                    if (primary && (e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                      e.preventDefault();
                      void c.act(primary);
                    }
                  }}
                />
              )}
              {error && (
                <p id={id + '-error'} role="alert" className="text-sm text-rose-700 dark:text-rose-300">
                  {error}
                </p>
              )}
            </div>
          );
        })
      )}
      <div className="flex flex-wrap justify-end gap-2 border-t border-zinc-200 pt-4 dark:border-zinc-800">
        {form.actions.map((a, i) => (
          <Action key={i} primary={a === primary} action={a} controls={c} />
        ))}
      </div>
    </section>
  );
}

function Collection({ list, controls: c, select }: { list: ViewCollection; controls: Controls; select?: () => void }) {
  const search = list.search;
  const [term, setTerm] = useState(search ? String(search.query[search.key] ?? '') : '');
  const rows = search ? list.rows : list.rows.filter(r => r.title.toLowerCase().includes(term.trim().toLowerCase()));
  return (
    <div className="space-y-3">
      <form
        className="flex gap-2"
        onSubmit={e => {
          e.preventDefault();
          if (search) void c.act({ kind: 'navigate', label: 'Search', query: { ...search.query, [search.key]: term } });
        }}
      >
        <Input
          type="search"
          aria-label="Search items"
          placeholder="Search"
          value={term}
          onChange={e => setTerm(e.target.value)}
        />
        {search && <Button type="submit">Search</Button>}
      </form>
      <div className="space-y-1">
        {rows.map(r => (
          <button
            type="button"
            className={cx(
              'flex w-full items-start gap-2 rounded-lg p-2.5 text-left text-[13px] font-medium',
              r.id === list.selected
                ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-950 dark:text-indigo-200'
                : 'hover:bg-zinc-100 dark:hover:bg-zinc-800',
            )}
            key={r.id}
            aria-current={r.id === list.selected}
            onClick={() =>
              r.id === list.selected && select ? select() : c.act({ kind: 'navigate', label: r.title, query: r.query })
            }
          >
            {r.icon === 'folder' ? (
              <Folder className="mt-0.5 size-4 shrink-0 text-indigo-600 dark:text-indigo-400" />
            ) : r.icon === 'group' ? (
              <Users className="mt-0.5 size-4 shrink-0" />
            ) : (
              <FileText className="mt-0.5 size-4 shrink-0" />
            )}
            <span className="min-w-0">
              {r.title}
              {r.description && <span className={cx('block font-normal', muted)}>{r.description}</span>}
              {!r.icon && r.status && <span className="block text-xs">{r.status}</span>}
            </span>
            {r.icon && r.status && (
              <span className={cx(muted, 'ml-auto shrink-0 max-w-1/3 text-right')}>{r.status}</span>
            )}
          </button>
        ))}
        {!rows.length && <p className={muted}>{term ? 'No matches' : (list.empty ?? 'No items')}</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        {list.previous && (
          <Action controls={c} action={{ kind: 'navigate', label: 'Previous', query: list.previous }} />
        )}
        {list.next && <Action controls={c} action={{ kind: 'navigate', label: 'Next', query: list.next }} />}
      </div>
    </div>
  );
}
function Split({ node, controls }: Props & { node: Extract<ViewScreen, { kind: 'split' }> }) {
  const [listing, setListing] = useState(!node.list.selected && node.list.rows.length > 0);
  const aside = useRef<HTMLElement>(null);
  return (
    <div className="grid min-w-0 md:grid-cols-[minmax(14rem,30%)_minmax(0,1fr)]">
      <aside
        ref={aside}
        className={cx(
          'min-w-0 p-3 md:border-r md:border-zinc-200 dark:md:border-zinc-800',
          !listing && 'hidden md:block',
        )}
      >
        <Collection list={node.list} controls={controls} select={() => setListing(false)} />
        {!node.list.selected && (
          <Button className="md:hidden" onClick={() => setListing(false)}>
            Show details
          </Button>
        )}
      </aside>
      <div className={cx('min-w-0 space-y-4 p-4 sm:p-5', listing && 'hidden md:block')}>
        <Button
          className="md:hidden"
          size="sm"
          icon={<ArrowLeft className="size-4" />}
          onClick={() => {
            setListing(true);
            requestAnimationFrame(() =>
              (
                aside.current?.querySelector<HTMLElement>('[aria-current=true]') ??
                aside.current?.querySelector('input')
              )?.focus(),
            );
          }}
        >
          All items
        </Button>
        <Node node={node.detail} controls={controls} />
      </div>
    </div>
  );
}
function Node({ node, controls }: Props): ReactNode {
  const [tab, setTab] = useState(node.kind === 'tabs' ? node.tabs[0].key : '');
  switch (node.kind) {
    case 'toolbar':
      return (
        <div className="flex flex-wrap items-center justify-between gap-3">
          {(node.title || node.description) && (
            <div className="min-w-0 space-y-1">
              {node.title && <h2 className="text-base font-semibold">{node.title}</h2>}
              {node.description && <p className={cx(muted, 'whitespace-pre-line')}>{node.description}</p>}
            </div>
          )}
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {node.selector && (
              <div role="group" aria-label={node.selector.label}
                className="flex max-w-full flex-wrap gap-0.5 rounded-lg bg-zinc-100 p-1 dark:bg-zinc-800">
                {node.selector.options.map((option, i) => {
                  const active = i === node.selector!.selected;
                  return (
                    <button
                      type="button"
                      key={option.label}
                      aria-pressed={active}
                      disabled={controls.locked}
                      onClick={() => !active && controls.act({ kind: 'navigate', ...option })}
                      className={cx(
                        'rounded-md px-3 py-1.5 text-[13px] font-medium break-words transition-colors disabled:opacity-60',
                        active
                          ? 'bg-white text-zinc-900 shadow-xs dark:bg-zinc-700 dark:text-white'
                          : 'text-zinc-600 hover:text-zinc-900 dark:text-zinc-300 dark:hover:text-white',
                      )}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
            )}
            {node.actions.map((a, i) => (
              <Action key={i} action={a} controls={controls} primary={node.primary && i === 0} />
            ))}
          </div>
        </div>
      );
    case 'stack':
      return (
        <div className="space-y-4">
          {node.children.map((n, i) => (
            <Node key={i} node={n} controls={controls} />
          ))}
        </div>
      );
    case 'split':
      return <Split node={node} controls={controls} />;
    case 'tabs':
      return (
        <div className="space-y-4">
          <Tabs
            className="overflow-x-auto whitespace-nowrap"
            value={tab}
            onChange={setTab}
            tabs={node.tabs.map(t => ({ value: t.key, label: t.title }))}
          />
          {node.tabs.map(t => (
            <div hidden={tab !== t.key} key={t.key}>
              <Node node={t.content} controls={controls} />
            </div>
          ))}
        </div>
      );
    case 'text':
      return <p className="whitespace-pre-wrap">{node.text}</p>;
    case 'notice':
      return <Alert tone={node.tone === 'warning' ? 'amber' : 'indigo'}>{node.text}</Alert>;
    case 'properties':
      return (
        <dl className="space-y-2">
          {node.items.map((item, i) => (
            <div key={i} className="grid gap-1 sm:grid-cols-[1fr_2fr] sm:gap-3">
              <dt className={muted}>{item.label}</dt>
              <dd className="whitespace-pre-wrap">{item.value}</dd>
            </div>
          ))}
        </dl>
      );
    case 'diff':
      return <Comparison before={node.before} after={node.after} />;
    case 'preview':
      return <Preview text={node.text} />;
    case 'submit':
    case 'navigate':
      return <Action action={node} controls={controls} />;
    case 'collection':
      return <Collection list={node} controls={controls} />;
    case 'form':
      return <Editor form={node} controls={controls} />;
  }
}
export function Screen(props: Props) {
  return (
    <div className={cx(card, 'min-w-0 text-sm [overflow-wrap:anywhere]', props.node.kind !== 'split' && 'p-4 sm:p-5')}>
      <Node {...props} />
    </div>
  );
}
