import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { MessageSquarePlus, ExternalLink, CheckCircle2 } from 'lucide-react';
import { requests, openReport, type Report } from '../feedback';
import { sessionScope, subscribeScope } from '../api';
import { Alert, Button, Dialog, Input, Select, Textarea } from './ui';
import { ReportImage } from './ReportImage';

type Target = {
  id: string;
  name: string;
  repo: string;
  version?: string;
  commit?: string;
  services: string[];
  builtins?: string[];
};
type Account = { id: string; binding: string; name: string; account?: string; peer?: string; imageLimit?: number };
type Options = { connections: Account[]; targets: Target[] };
type Review = { ticket: string; login: string; private: boolean; upload: boolean };
const core: Target = { id: 'core', name: 'Switchboard', repo: 'tader/switchboard', services: [] };
async function request<T>(route: string, data?: object): Promise<T> {
  const res = await fetch('/api/feedback/' + route, {
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    signal: AbortSignal.timeout(data ? 60000 : 10000),
    method: data ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(data),
  });
  const value = await res.json();
  if (!res.ok) throw Error(value.error || 'Unable to contact Switchboard.');
  return value;
}
function targetFor(targets: Target[], origin?: string) {
  if (!origin) return targets.find(t => t.id === 'core');
  return targets.find(
    t => t.id === origin || t.services.some(s => 'service:' + s === origin) || t.builtins?.includes(origin),
  );
}
function initialContext(report: Report, target?: Target) {
  const info = [
    'Page: ' + report.page,
    'Switchboard: ' + import.meta.env.VITE_APP_VERSION,
    'Time (UTC): ' + new Date().toISOString(),
  ];
  if (target?.version) info.push('Plugin version: ' + target.version);
  if (target?.commit) info.push('Plugin revision: ' + target.commit);
  if (
    target?.id.startsWith('plugin:') &&
    report.origin?.startsWith('service:') &&
    target.services.includes(report.origin.slice(8))
  ) {
    info.push('Service: ' + report.origin.slice(8));
  }
  if (report.diagnostic) info.push('', '```json', report.diagnostic, '```');
  return info.join('\n');
}
export function Feedback() {
  // Keep a failed draft intact if the user reports a problem with reporting itself.
  const [reports, setReports] = useState<Report[]>([]);
  const session = useSyncExternalStore(subscribeScope, sessionScope);
  useEffect(() => {
    const show = (event: Event) => setReports(stack => [...stack, (event as CustomEvent<Report>).detail]);
    requests.addEventListener('open', show);
    return () => requests.removeEventListener('open', show);
  }, []);
  useEffect(() => setReports([]), [session]);
  return (
    <>
      <button
        type="button"
        onClick={() => openReport()}
        aria-label="Give feedback"
        title="Give feedback"
        className="fixed bottom-3 right-4 z-40 inline-flex min-h-9 pointer-coarse:min-h-11 pointer-coarse:min-w-11 justify-center items-center gap-1.5 rounded-full border border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-600 shadow-sm hover:text-indigo-700 focus-visible:outline-2 focus-visible:outline-indigo-600 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:text-indigo-300"
      >
        <MessageSquarePlus className="size-4" />
        <span className="hidden sm:inline">Feedback</span>
      </button>
      {reports.map(
        (report, i) =>
          report.session === session && (
            <Composer key={i} report={report} close={() => setReports(stack => stack.slice(0, -1))} />
          ),
      )}
    </>
  );
}
const muted = 'text-xs leading-relaxed text-zinc-600 dark:text-zinc-400';
function Composer({ report, close }: { report: Report; close: () => void }) {
  const bug = !!report.diagnostic;
  const kind = bug ? 'bug' : 'feedback';
  const [options, setOptions] = useState<Options>();
  const [targetId, setTarget] = useState(''),
    [connection, setConnection] = useState('');
  const [title, setTitle] = useState(''),
    [description, setDescription] = useState(''),
    [context, setContext] = useState(''),
    [image, setImage] = useState('');
  const [review, setReview] = useState<Review>(),
    [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [result, setResult] = useState<{ url: string; labeled: boolean }>();
  const [manual, setManual] = useState(false);
  const pending = useRef(false);
  const pristine = useRef('');
  const top = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let alive = true;
    const init = (data: Options) => {
      if (!alive) return;
      const dest = targetFor(data.targets, report.origin);
      setOptions(data);
      setTarget(dest?.id ?? '');
      pristine.current = initialContext(report, dest);
      setContext(pristine.current);
      const available = data.connections.filter(a => a.binding);
      if (available.length === 1) setConnection(available[0].id);
      else if (data.connections.length === 1) setConnection(data.connections[0].id);
    };
    request<Options>('options')
      .then(init)
      .catch(() => init({ targets: [core], connections: [] }));
    return () => {
      alive = false;
    };
  }, [report]);
  useEffect(() => {
    top.current?.scrollIntoView({ block: 'nearest' });
  }, [review, manual, result, error]);
  const account = options?.connections.find(a => a.id === connection);
  const tooLarge = !!account?.imageLimit && image.split(',')[1]?.length > account.imageLimit;
  const target = options?.targets.find(t => t.id === targetId);
  const selected = { target: targetId, connection, repo: target?.repo, binding: account?.binding };
  const heading = (bug ? '[Bug] ' : '[Feedback] ') + title.trim();
  const body = [description.trim(), context.trim()].filter(Boolean).join('\n\n');
  const valid = !!(target?.repo && title.trim() && description.trim() && body.length <= 60000);
  const editing = !review && !manual;
  const back = () => {
    setConsent(false);
    setReview(undefined);
    setManual(false);
    setError('');
  };
  async function send() {
    if (!account || !valid || pending.current || report.session !== sessionScope()) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      if (!review) setReview(await request<Review>('review', selected));
      else if (consent && (!image || review.upload))
        setResult(
          await request('submit', {
            ...selected,
            ticket: review.ticket,
            kind,
            title: heading,
            body,
            consent: true,
            image: image ? image.split(',')[1] : undefined,
          }),
        );
    } catch (e) {
      back();
      setError(
        e instanceof Error && e.name === 'Error'
          ? e.message
          : review
            ? 'Submission interrupted. Check GitHub before retrying.'
            : 'Check your network connection and try again.',
      );
    } finally {
      setBusy(false);
      pending.current = false;
    }
  }
  const closeDialog = () => {
    if (!busy) close();
  };
  return (
    <Dialog
      reporting
      open
      onClose={closeDialog}
      size="lg"
      title={
        result ? 'Issue created' : editing ? (bug ? 'Report a bug' : 'Feedback or feature request') : 'Review GitHub issue'
      }
      footer={
        result ? (
          <Button onClick={close}>Done</Button>
        ) : editing ? (
          <>
            <Button variant="ghost" disabled={busy} onClick={close}>
              Cancel
            </Button>
            {options?.connections.length ? (
              <Button
                loading={busy}
                disabled={!account?.binding || tooLarge || !valid || busy}
                variant="primary"
                onClick={send}
              >
                Review issue
              </Button>
            ) : (
              <Button
                disabled={!valid}
                variant="primary"
                onClick={() => {
                  setError('');
                  setManual(true);
                }}
              >
                Review
              </Button>
            )}
          </>
        ) : (
          <>
            <Button disabled={busy} onClick={back}>
              Edit
            </Button>
            {manual ? (
              consent ? (
                <a
                  href={'https://github.com/' + target?.repo + '/issues/new'}
                  target="_blank"
                  rel="noreferrer"
                  className="text-sm font-medium text-indigo-700 underline dark:text-indigo-300"
                >
                  Open GitHub
                </a>
              ) : (
                <Button disabled>Open GitHub</Button>
              )
            ) : (
              <Button
                variant="primary"
                loading={busy}
                disabled={!consent || busy || (!!image && !review?.upload)}
                onClick={send}
              >
                Create issue
              </Button>
            )}
          </>
        )
      }
    >
      <div ref={top} />
      {result ? (
        <div className="space-y-3 text-sm">
          <a
            href={result.url}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-2 break-all text-indigo-700 underline dark:text-indigo-300"
          >
            <CheckCircle2 className="size-5 shrink-0" />
            {result.url}
            <ExternalLink className="size-4 shrink-0" />
          </a>
          {!result.labeled && (
            <p role="status">
              GitHub did not apply the <strong>{kind}</strong> label. The title still identifies this as{' '}
              {bug ? 'a bug' : 'feedback'}. A maintainer can add the label.
            </p>
          )}
        </div>
      ) : !options ? (
        <p role="status">Loading destinations…</p>
      ) : editing ? (
        <fieldset disabled={busy} className="min-w-0 space-y-4 text-sm">
          {error && (
            <Alert reportOrigin="core" site="feedback">
              <p>{error}</p>
              {target?.repo && (
                <a
                  href={'https://github.com/' + target.repo + '/issues'}
                  target="_blank"
                  rel="noreferrer"
                  className="underline"
                >
                  Check issues on GitHub
                </a>
              )}
            </Alert>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="space-y-1.5 font-medium">
              <span>Destination</span>
              <Select
                value={targetId}
                onChange={e => {
                  const id = e.target.value;
                  if (id === targetId) return;
                  if (
                    targetId &&
                    (image || description || title || context !== pristine.current) &&
                    !window.confirm('Changing repositories clears the draft, diagnostics and screenshot. Continue?')
                  )
                    return;
                  setTarget(id);
                  setError('');
                  if (targetId) {
                    setTitle('');
                    setDescription('');
                    setImage('');
                  }
                  if (targetId || context === pristine.current) {
                    pristine.current = initialContext(
                      targetId ? { ...report, origin: undefined, diagnostic: undefined } : report,
                      options.targets.find(t => t.id === id),
                    );
                    setContext(pristine.current);
                  }
                }}
              >
                <option value="" disabled>
                  Choose the affected component
                </option>
                {options.targets.map(t => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </Select>
            </label>
            <label className="space-y-1.5 font-medium">
              <span>GitHub connection</span>
              <Select
                value={connection}
                onChange={e => {
                  setConnection(e.target.value);
                  setError('');
                }}
                disabled={!options.connections.length}
              >
                <option value="" disabled>
                  {options.connections.length ? 'Choose an account' : 'No connected account'}
                </option>
                {options.connections.map(a => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                    {a.peer ? ' · via ' + a.peer : a.account ? ' · ' + a.account : ''}
                  </option>
                ))}
              </Select>
            </label>
          </div>
          <p className={muted + ' break-all'}>
            {target?.repo
              ? 'github.com/' + target.repo
              : target
                ? 'This plugin has no recorded GitHub repository. Contact its maintainer.'
                : 'The source could not be verified. Choose the correct destination.'}
          </p>
          {!options.connections.length && (
            <p className={muted}>
              Add or reconnect a GitHub account in Connections, check that your sharing peer is online, or submit manually.
            </p>
          )}
          {account?.peer && (
            <p className={muted + ' break-words'}>
              {account.binding
                ? `Review sends the repository name through ${account.peer} to check access. Your draft stays here until you approve it.`
                : `Update Switchboard on ${account.peer} to submit through this connection, or submit manually.`}
            </p>
          )}
          <label className="block space-y-1.5 font-medium">
            <span>Title</span>
            <Input
              value={title}
              maxLength={180}
              onChange={e => setTitle(e.target.value)}
              placeholder={bug ? 'What went wrong?' : 'What would you like to change?'}
            />
          </label>
          <label className="block space-y-1.5 font-medium">
            <span>
              {bug ? 'What were you trying to do, and what happened instead?' : 'Describe your idea and how it would help'}
            </span>
            <Textarea rows={4} value={description} maxLength={35000} onChange={e => setDescription(e.target.value)} />
          </label>
          <label className="block space-y-1.5 font-medium">
            <span>{bug ? 'Diagnostics and page context' : 'Page context'}</span>
            <Textarea
              className="font-mono text-xs! leading-5"
              rows={bug ? 6 : 3}
              value={context}
              maxLength={24000}
              onChange={e => setContext(e.target.value)}
            />
          </label>
          <ReportImage key={targetId} image={image} change={setImage} disabled={busy} />
          {tooLarge && (
            <p role="alert">This image is too large for a shared connection. Use a smaller screenshot or submit manually.</p>
          )}
          <p className={muted}>
            Remove personal details and secrets.{' '}
            {account?.peer
              ? null
              : options.connections.length > 0
                ? 'Review checks the account and repository with GitHub. Your draft stays here until you approve it.'
                : 'You can review and copy this draft without sending anything to GitHub.'}
          </p>
          {options.connections.length > 0 && (
            <button
              type="button"
              disabled={!valid}
              className="text-xs underline disabled:opacity-50"
              onClick={() => {
                setError('');
                setManual(true);
              }}
            >
              Review for manual submission
            </button>
          )}
        </fieldset>
      ) : (
        <div className="space-y-4 text-sm">
          <div className="space-y-1 break-words rounded-lg bg-zinc-100 p-3 dark:bg-zinc-800">
            <div className="font-medium">
              {target?.repo} · {manual ? 'Check visibility on GitHub' : review?.private ? 'Private or internal' : 'Public'}
            </div>
            <div>
              {manual ? 'Submit manually' : '@' + review?.login + ' via ' + account?.name} · Label requested:{' '}
              <strong>{kind}</strong>
            </div>
          </div>
          {review && account?.peer && (
            <p className="break-words">
              The shared connection sends your issue{image ? ' and screenshot' : ''} through {account.peer} to GitHub.
            </p>
          )}
          {review && !review.upload && (
            <p className={muted}>
              GitHub may omit the {kind} label without write access. The title still identifies the report.
            </p>
          )}
          <h3 className="break-words font-semibold">{heading}</h3>
          <pre className="max-w-full whitespace-pre-wrap font-sans text-sm leading-6 [overflow-wrap:anywhere]">{body}</pre>
          {image && (
            <>
              <img src={image} alt="Final screenshot" className="max-w-full" />
              <p className={muted}>
                screenshot.png ·{' '}
                {manual
                  ? 'Save this image and attach it on GitHub.'
                  : 'GitHub uploads this image before creating the issue. It can remain there if the issue fails. A Markdown image link will be appended.'}
              </p>
              <a download="screenshot.png" href={image} className="underline">
                Save redacted PNG
              </a>
              {!manual && !review?.upload && (
                <Alert tone="amber" site="feedback" reportOrigin="core">
                  Uploading requires write access. Choose Edit and remove the screenshot or use manual submission to paste it
                  on GitHub.
                </Alert>
              )}
            </>
          )}
          {manual && (
            <>
              <Button
                size="sm"
                onClick={() =>
                  (navigator.clipboard?.writeText(heading + '\n\n' + body) ?? Promise.reject()).then(
                    () => setError(''),
                    () => setError('Select and copy the text manually.'),
                  )
                }
              >
                Copy draft
              </Button>
              <p className={muted}>
                Paste the title and description in GitHub and add the {kind} label if permitted. GitHub receives no draft
                through the link.
              </p>
              {error && (
                <Alert site="feedback" reportOrigin="core">
                  {error}
                </Alert>
              )}
            </>
          )}
          <label className="flex items-start gap-2">
            <input
              className="mt-1 size-4 shrink-0"
              type="checkbox"
              checked={consent}
              disabled={busy}
              onChange={e => setConsent(e.target.checked)}
            />
            <span>
              I reviewed the destination and all content{image ? ', including the image' : ''}.{' '}
              {manual ? 'Open GitHub for manual submission.' : 'I agree to publish this issue to the repository above.'}
            </span>
          </label>
        </div>
      )}
    </Dialog>
  );
}
