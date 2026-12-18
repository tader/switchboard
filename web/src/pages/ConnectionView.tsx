import { Component, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useBlocker, useNavigate, useParams } from 'react-router';
import { api, unauthorized, type Connection } from '../api';
import { useResource } from '../lib';
import { Alert, Button, PageHeader, Select, Spinner, useConfirm, useToast } from '../components/ui';
import { Screen, Comparison, type Controls } from '../components/ViewScreen';
import type { ViewAction, ViewForm, ViewOutcome, ViewScreen, ViewValues } from '../../../server/plugins/api';

async function encodeFile(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}
function download(filename: string, base64: string) {
  const link = document.createElement('a');
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  link.href = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

type Page = { screen: ViewScreen; stamp: string; commands: Controls['commands'] };
type Conflict = Extract<ViewOutcome, { kind: 'conflict' }>['latest'] & { command: string };
function getForm(node: ViewScreen): ViewForm | undefined {
  switch (node.kind) {
    case 'form':
      return node;
    case 'split':
      return getForm(node.detail);
    case 'stack':
      return node.children.map(getForm).find(Boolean);
    case 'tabs':
      return node.tabs.map(t => getForm(t.content)).find(Boolean);
  }
}

class Boundary extends Component<{ children: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <Alert site="view">
        Unable to display this view.{' '}
        <Link className="underline" to="/connections">
          Back to Connections
        </Link>
      </Alert>
    ) : (
      this.props.children
    );
  }
}
export default function ConnectionView() {
  const { connectionId, viewId } = useParams();
  return (
    <Boundary key={JSON.stringify([connectionId, viewId])}>
      <Workspace id={connectionId!} viewId={viewId!} />
    </Boundary>
  );
}
function Workspace({ id, viewId }: { id: string; viewId: string }) {
  const connections = useResource(() => api<Connection[]>('/connections'));
  const connection = connections.data?.find(c => c.id === id);
  const view = connection?.views?.find(v => v.version === 1 && v.id === viewId);
  const navigate = useNavigate();
  return (
    <div data-report-origin={connection ? `service:${connection.serviceId}` : undefined} className="space-y-5">
      <nav className="flex flex-wrap items-center gap-2 text-sm" aria-label="Connection">
        <Link to="/connections" className="text-indigo-600 hover:underline dark:text-indigo-400">
          Connections
        </Link>
        {connection && (
          <>
            <span aria-hidden="true">/</span>
            <Select
              aria-label="Connection"
              className="max-w-60"
              value={id}
              onChange={e => {
                const target = connections.data!.find(c => c.id === e.target.value)!;
                const next =
                  target.views!.find(v => v.id === viewId && v.version === 1) ??
                  target.views!.find(v => v.version === 1)!;
                navigate(`/connections/${target.id}/views/${next.id}`);
              }}
            >
              {connections.data
                ?.filter(c => c.views?.some(v => v.version === 1))
                .map(c => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
            </Select>
          </>
        )}
      </nav>
      {connections.loading ? (
        <Spinner className="size-5" />
      ) : !view || !connection ? (
        <Alert site="view">This connection view is unavailable. Check the connection and plugin.</Alert>
      ) : (
        <>
          <PageHeader
            title={view.title}
            description={connection.serviceName + ' · ' + connection.name}
            actions={
              connection.views!.length > 1 ? (
                <Select
                  aria-label="View"
                  value={viewId}
                  onChange={e => navigate(`/connections/${id}/views/${e.target.value}`)}
                >
                  {connection
                    .views!.filter(v => v.version === 1)
                    .map(v => (
                      <option key={v.id} value={v.id}>
                        {v.title}
                      </option>
                    ))}
                </Select>
              ) : undefined
            }
          />
          <Session name={connection.name} path={`/api/connections/${encodeURIComponent(id)}/views/${view.id}`} />
        </>
      )}
    </div>
  );
}
function Session({ name, path }: { name: string; path: string }) {
  const confirm = useConfirm(),
    toast = useToast();
  const [page, setPage] = useState<Page>();
  const [base, setBase] = useState<ViewValues>({}),
    [draft, setDraft] = useState<ViewValues>({});
  const [revision, setRevision] = useState<{ command: string; value: string }>();
  const [problem, setProblem] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [conflict, setConflict] = useState<Conflict>();
  const [busy, setBusy] = useState(true),
    [locked, setLocked] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (page && content.current && content.current.getBoundingClientRect().top < 0)
      content.current.scrollIntoView({ block: 'start' });
  }, [page]);
  const active = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const dirty = Object.keys(base).some(k => draft[k] !== base[k]);
  const blocker = useBlocker(dirty);
  const prompting = useRef(false);
  const discard = () =>
    confirm({
      title: 'Discard changes?',
      message: 'Your edits in ' + name + ' have not been saved.',
      confirm: 'Discard',
      danger: true,
    });
  useEffect(() => {
    if (blocker.state === 'blocked' && !prompting.current) {
      prompting.current = true;
      void discard().then(ok => {
        prompting.current = false;
        if (mounted.current) ok ? blocker.proceed() : blocker.reset();
      });
    }
  }, [blocker]);
  useEffect(() => {
    if (!dirty) return;
    function warn(e: BeforeUnloadEvent) {
      e.preventDefault();
      e.returnValue = true;
    }
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  useEffect(() => {
    mounted.current = true;
    void request({}, undefined);
    return () => {
      mounted.current = false;
      active.current?.abort();
      active.current = null;
    };
  }, [path]);

  function clear() {
    setPage(undefined);
    setBase({});
    setDraft({});
    setConflict(undefined);
    setErrors({});
    setRevision(undefined);
  }
  async function request(
    query: ViewValues,
    stamp?: string,
    submit?: { command: string; input: ViewValues; file?: File },
  ) {
    if (active.current || !mounted.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setProblem('');
    setErrors({});
    const post = async (route: string, body: object) => {
      const response = await fetch(path + route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        cache: 'no-store',
        signal: controller.signal,
        body: JSON.stringify({ version: 1, stamp, ...body }),
      });
      const data = await response.json();
      if (controller.signal.aborted) throw Error();
      if ([401, 403, 404].includes(response.status) || data.code === 'view_stale') {
        clear();
        setProblem('Access or connection changed. Reopen this view.');
        if (response.status === 401) unauthorized.dispatchEvent(new Event('401'));
        return;
      }
      if (data.code === 'view_expired') {
        setLocked(true);
        setProblem('This view expired. Copy any unsaved edits before reloading.');
        return;
      }
      if (!response.ok && !data.kind) {
        if (response.status === 400 || response.status === 413) {
          setProblem('The submitted values do not match the view requirements or size limit.');
          return;
        }
        throw Error();
      }
      return data;
    };
    let saved = false;
    try {
      if (submit) {
        let file: string | undefined;
        if (submit.file) {
          try {
            file = await encodeFile(submit.file);
          } catch {
            setProblem('Unable to read the selected file.');
            return;
          }
        }
        const result: ViewOutcome | undefined = await post('/commands/' + submit.command, {
          input: submit.input,
          file,
          intentId: Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join(
            '',
          ),
        });
        if (!result) return;
        switch (result.kind) {
          case 'download':
            download(result.filename, result.base64);
            return;
          case 'invalid':
            setErrors(result.errors);
            setProblem(Object.values(result.errors).join(' ') || 'Check the highlighted fields.');
            return;
          case 'conflict':
            setConflict({ ...result.latest, command: submit.command });
            return;
          case 'review':
            query = result.next;
            break;
          case 'saved':
            saved = true;
            query = result.next;
            clear();
            toast('Saved', 'success');
            break;
          default:
            throw Error();
        }
      }
      const next: Page | undefined = await post('/render', { query });
      if (!next) return;
      const fields = getForm(next.screen)?.fields ?? [];
      const initial = Object.fromEntries(fields.map(f => [f.key, f.value]));
      setBase(initial);
      setDraft(initial);
      setPage(next);
      setRevision(undefined);
      setConflict(undefined);
      setLocked(false);
    } catch {
      if (controller.signal.aborted) return;
      if (submit && !saved) setLocked(true);
      setProblem(
        saved
          ? 'Saved. Reload to see the latest data.'
          : submit
            ? 'Outcome unknown. Reload and verify before trying again.'
            : 'Unable to load this view.',
      );
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  }
  async function act(action: ViewAction, file?: File) {
    if (busy || active.current) return;
    if (action.kind === 'navigate') {
      if (!dirty || (await discard())) await request(action.query, page?.stamp);
      return;
    }
    const cmd = page!.commands[action.command];
    if (locked || conflict || cmd.disabled) return;
    if (file && file.size > 16 * 1024 * 1024) {
      setProblem('Choose a file up to 16 MiB.');
      return;
    }
    const input = { ...action.args };
    if (revision?.command === action.command && Object.hasOwn(input, 'revision')) input.revision = revision.value;
    const invalid: Record<string, string> = {};
    for (const key of action.fields ?? []) {
      const f = getForm(page!.screen)!.fields.find(f => f.key === key)!;
      const value = draft[key];
      if (f.required && (value === false || (typeof value === 'string' && !value.trim()))) invalid[key] = 'Required';
      input[key] = value;
    }
    if (Object.keys(invalid).length) {
      setErrors(invalid);
      setProblem('Fill in the required fields.');
      return;
    }
    if (dirty && Object.keys(base).some(k => base[k] !== draft[k] && !action.fields?.includes(k)) && !(await discard()))
      return;
    if (
      cmd.confirm &&
      !(await confirm({
        title: cmd.confirm.title,
        message: name + ' · ' + (file?.name ?? action.label),
        confirm: cmd.confirm.accept,
      }))
    )
      return;
    await request({}, page?.stamp, { command: action.command, input, file });
  }
  const reload = async () => {
    if (!dirty || (await discard())) {
      clear();
      await request({});
    }
  };
  const fields = page ? (getForm(page.screen)?.fields ?? []) : [];
  return (
    <div ref={content} className="space-y-3 scroll-mt-4" aria-busy={busy}>
      <div role="status" className="text-sm text-zinc-600 empty:hidden dark:text-zinc-400">
        {busy ? (page ? 'Working…' : 'Loading…') : dirty ? 'Unsaved changes' : ''}
      </div>
      {problem && (
        <Alert site="view">
          <div className="flex items-center justify-between gap-2">
            {problem}
            <Button size="sm" onClick={reload} disabled={busy}>
              Reload
            </Button>
          </div>
        </Alert>
      )}
      {conflict && (
        <Alert site="view" tone="amber">
          <h2 className="font-semibold">This record changed. Compare the latest revision with your draft.</h2>
          {fields.map(f => (
            <div key={f.key} className="my-3">
              <strong>{f.label}</strong>
              <Comparison before={String(conflict.values[f.key] ?? '')} after={String(draft[f.key])} />
              <details>
                <summary>Original</summary>
                <pre className="whitespace-pre-wrap break-words">{String(base[f.key])}</pre>
              </details>
            </div>
          ))}
          <div className="flex flex-wrap gap-2">
            <Button onClick={reload}>Reload</Button>
            {fields.length > 0 &&
              fields.every(f => typeof conflict.values[f.key] === typeof f.value) &&
              getForm(page!.screen)?.actions.some(
                a => a.kind === 'submit' && a.command === conflict.command && typeof a.args.revision === 'string',
              ) && (
                <Button
                  onClick={() => {
                    setRevision({ command: conflict.command, value: conflict.revision });
                    setBase(Object.fromEntries(fields.map(f => [f.key, conflict.values[f.key]])));
                    setConflict(undefined);
                  }}
                >
                  Keep draft against latest revision
                </Button>
              )}
          </div>
        </Alert>
      )}
      {page && (
        <fieldset disabled={busy} className="min-w-0">
          <Screen
            key={page.stamp}
            node={page.screen}
            controls={{
              act,
              commands: page.commands,
              base,
              draft,
              errors,
              locked: locked || !!conflict,
              update: (key, value) => {
                setDraft({ ...draft, [key]: value });
                if (!locked) setProblem('');
                setErrors({ ...errors, [key]: '' });
              },
            }}
          />
        </fieldset>
      )}
    </div>
  );
}
