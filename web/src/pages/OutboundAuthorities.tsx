import { useEffect, useId, useRef, useState } from 'react';
import { api } from '../api';
import { Alert, Button, CopyField, Dialog, ErrorReportAction, Input, Tabs, Textarea } from '../components/ui';

const path = '/admin/certificates/outbound';
type Entry = {
  subject: string;
  issuer: string;
  validTo: string;
  fingerprint: string;
  ca: boolean;
  intermediate: boolean;
  reason?: string;
};
type Saved = Entry & { approver?: string; created_at: number };
type State = {
  entries: Saved[];
  inspectionEnabled: boolean;
  disabledReason?: string;
  paused: boolean;
  busy: boolean;
  change?: { action: string; fingerprint: string };
};
type Review = { entries: Entry[]; review: string; token?: string; fingerprint?: string };
const scope =
  'This change affects all hosts and users on this instance immediately. It covers default HTTPS requests from the server and in-process plugins, including OAuth discovery. Active connections may close.';
const fallback =
  'Missing the right CA? Ask IT for the approved public CA and SHA-256 fingerprint, then paste the certificate.';
// Admin consoles on plain HTTP may lack crypto.randomUUID.
function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(
    bytes,
    (b, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + b.toString(16).padStart(2, '0'),
  ).join('');
}
const muted = 'text-zinc-600 dark:text-zinc-400';

function Details({ entry: e }: { entry: Entry }) {
  return (
    <dl className="space-y-2 [overflow-wrap:anywhere] text-sm">
      {Object.entries({
        Subject: e.subject,
        Issuer: e.issuer,
        Expires: e.validTo,
        'Certificate authority': e.ca ? (e.intermediate ? 'Yes, intermediate' : 'Yes, root') : 'No',
      }).map(([label, value]) => (
        <div key={label}>
          <dt className={muted}>{label}</dt>
          <dd className="whitespace-pre-wrap">{value}</dd>
        </div>
      ))}
      <div>
        <dt className={muted + ' mb-1'}>SHA-256 fingerprint</dt>
        <dd>
          <CopyField value={e.fingerprint} multiline />
        </dd>
      </div>
    </dl>
  );
}

export function OutboundAuthorities() {
  const [state, setState] = useState<State>();
  const [dialog, setDialog] = useState<'add' | Saved>();
  const [error, setError] = useState<Error>(),
    [notice, setNotice] = useState<string | Error>('');
  const pauseId = useId();
  const previous = useRef<HTMLElement | null>(null);
  const add = useRef<HTMLButtonElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const reload = useRef<HTMLButtonElement>(null);
  const [pending, setPending] = useState(false);
  const [restore, setRestore] = useState(false);
  async function load(message?: string | Error) {
    setPending(true);
    setError(undefined);
    try {
      setState(await api<State>(path));
      if (message) setNotice(message);
    } catch (e: any) {
      setState(undefined);
      setError(e);
    } finally {
      setPending(false);
      if (message) setRestore(true);
    }
  }
  useEffect(() => {
    void load();
  }, []);
  useEffect(() => {
    if (!restore || pending || dialog) return;
    setRestore(false);
    if (document.activeElement !== document.body) return;
    (retry.current ?? reload.current ?? add.current)?.focus();
  }, [restore, pending, dialog]);
  function close(message?: string | Error) {
    setDialog(undefined);
    if (message) {
      void load(message);
      return;
    }
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) previous.current?.focus();
    });
  }
  async function recover() {
    setNotice('');
    setError(undefined);
    setPending(true);
    try {
      const current = await api<State>(path + '/retry', { body: {} });
      setState(current);
      setNotice('Managed HTTPS is active.');
    } catch (e: any) {
      setError(e);
    } finally {
      setPending(false);
      setRestore(true);
    }
  }
  return (
    <section className="space-y-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold">Outbound certificate authorities</h2>
        <Button
          ref={add}
          variant="primary"
          disabled={pending || !state || state.paused || !!state.disabledReason}
          onClick={(event) => {
            previous.current = event.currentTarget;
            setNotice('');
            setDialog('add');
          }}
        >
          Trust a CA
        </Button>
      </div>
      <p className={muted}>
        These authorities can verify HTTPS servers across all destinations for supported Switchboard clients.
      </p>
      <div role="status">
        {pending ? (state?.paused ? 'Checking HTTPS activation…' : 'Loading authorities…') : notice instanceof Error ? notice.message : notice}
      </div>
      {notice instanceof Error && !state?.paused && <ErrorReportAction site="Certificates" failure={notice} label="CA change failed" />}
      {error && !state?.paused && (
        <Alert
          site="Certificates"
          failure={error}
          recovery={!state && (
            <Button ref={reload} disabled={pending} onClick={() => load('Authorities reloaded.')}>
              Reload
            </Button>
          )}
        />
      )}
      {state?.disabledReason && <Alert site="Certificates" tone="amber">{state.disabledReason}</Alert>}
      {state?.paused && (
        <Alert tone="amber">
          <div className="space-y-2">
            <p id={pauseId}>Managed HTTPS is paused. The saved trust settings below are inactive.</p>
            {state.change && (
              <p>
                Last change ({state.change.action}) · <span className="break-all">{state.change.fingerprint}</span>
              </p>
            )}
            {error && <p role="alert">{error.message}</p>}
            <Button ref={retry} loading={pending} onClick={recover}>
              Retry activation
            </Button>
            <ErrorReportAction site="Certificates" description={pauseId} failure={error ?? notice} />
          </div>
        </Alert>
      )}
      {state && !state.entries.length && <p>No additional outbound CAs.</p>}
      {state?.entries.map((e) => (
        <article
          key={e.fingerprint}
          className="space-y-3 rounded-lg border border-zinc-200 p-4 dark:border-zinc-700"
        >
          <Details entry={e} />
          <p className={muted}>
            Approved by {e.approver ?? 'former administrator'} · {new Date(e.created_at).toLocaleString()}
          </p>
          {Date.parse(e.validTo) <= Date.now() && <Alert site="Certificates">Expired. This CA is inactive.</Alert>}
          <Button
            disabled={pending || state.paused || !!state.disabledReason}
            onClick={(event) => {
              previous.current = event.currentTarget;
              setNotice('');
              setDialog(e);
            }}
          >
            Remove trust
          </Button>
        </article>
      ))}
      {dialog && (
        <TrustDialog
          remove={dialog === 'add' ? undefined : dialog}
          inspect={!!state?.inspectionEnabled}
          close={close}
        />
      )}
    </section>
  );
}

function TrustDialog({
  remove,
  inspect,
  close,
}: {
  remove?: Saved;
  inspect: boolean;
  close: (message?: string | Error) => void;
}) {
  const [flow] = useState(newId);
  const [operation] = useState(newId);
  const [source, setSource] = useState<'pem' | 'url'>('pem');
  const [value, setValue] = useState('');
  const [review, setReview] = useState<Review>();
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false),
    [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error>();
  const cancel = useRef<HTMLButtonElement>(null),
    summary = useRef<HTMLHeadingElement>(null);
  const pemInput = useRef<HTMLTextAreaElement>(null);
  const urlInput = useRef<HTMLInputElement>(null);
  const errorTarget = useRef<HTMLDivElement>(null);
  const warningId = useId();
  const errorId = useId();
  const focusSummary = useRef(false);
  useEffect(() => {
    if (error) (pemInput.current ?? urlInput.current ?? errorTarget.current)?.focus();
    else if (review && focusSummary.current) {
      focusSummary.current = false;
      summary.current?.focus();
    }
  }, [error, review]);
  const controller = useRef<AbortController | null>(null);
  const selected = remove ?? review?.entries.find((e) => e.fingerprint === review.fingerprint);
  const privateKey = /PRIVATE KEY/i.test(value);
  useEffect(() => {
    if (remove) cancel.current?.focus();
  }, [remove]);
  function reset() {
    controller.current?.abort();
    if (review)
      void api(path + '/select', { body: { flow, review: review.review, cancel: true } }).catch(() => {});
    setReview(undefined);
    setError(undefined);
    setAck(false);
    setBusy(false);
  }
  function dismiss() {
    if (!saving) {
      reset();
      close();
    }
  }
  async function check(fingerprint?: string) {
    if (busy) return;
    setError(undefined);
    setAck(false);
    setBusy(true);
    const request = new AbortController();
    controller.current = request;
    if (!fingerprint) setReview(undefined);
    else setReview({ ...review!, fingerprint, token: undefined });
    try {
      const result = await api<Review>(path + (fingerprint ? '/select' : '/review'), {
        signal: request.signal,
        body: fingerprint ? { flow, review: review?.review, fingerprint } : { flow, [source]: value },
      });
      if (request.signal.aborted) return;
      focusSummary.current = !fingerprint;
      setReview(fingerprint ? { ...review!, ...result } : result);
    } catch (e: any) {
      if (!request.signal.aborted) {
        setReview(undefined);
        setError(e);
      }
    } finally {
      if (!request.signal.aborted) setBusy(false);
    }
  }
  async function save() {
    if (!selected || saving) return;
    setSaving(true);
    setError(undefined);
    try {
      await api(path + (remove ? '' : '/confirm'), {
        method: remove ? 'DELETE' : 'POST',
        body: {
          operation,
          fingerprint: selected.fingerprint,
          ...(!remove && { flow, review: review?.review, token: review?.token, acknowledged: ack }),
        },
      });
      close(remove ? 'Outbound CA removed.' : 'Outbound CA trusted.');
    } catch (e: any) {
      if (e.status === 503 || e.status === 409) {
        close(e);
        return;
      }
      setSaving(false);
      setError(e);
      setAck(false);
    }
  }
  return (
    <Dialog
      open
      title={remove ? 'Remove outbound trust?' : 'Trust a CA'}
      onClose={dismiss}
      footer={
        <>
          <Button ref={cancel} disabled={saving} onClick={dismiss}>
            Cancel
          </Button>
          <Button
            variant={remove ? 'danger' : 'primary'}
            disabled={busy || (!remove && (!ack || !review?.token))}
            loading={saving}
            onClick={save}
          >
            {remove ? 'Remove trust' : 'Trust this CA'}
          </Button>
        </>
      }
    >
      <div className="space-y-4 text-sm">
        {!remove && (
          <>
            {inspect ? (
              <Tabs
                value={source}
                tabs={[
                  { value: 'pem', label: 'Paste certificate' },
                  { value: 'url', label: 'Inspect URL' },
                ]}
                onChange={(v) => {
                  if (!saving && v !== source) {
                    reset();
                    setSource(v);
                    setValue('');
                  }
                }}
              />
            ) : (
              <p>URL inspection is disabled. Paste your IT-approved CA.</p>
            )}
            <label className="block space-y-2">
              <span className="font-medium">
                {source === 'pem' ? 'Public CA certificate (PEM)' : 'Public HTTPS URL'}
              </span>
              {source === 'pem' ? (
                <Textarea
                  ref={pemInput}
                  rows={5}
                  value={value}
                  disabled={saving}
                  spellCheck={false}
                  aria-invalid={privateKey || !!error}
                  aria-describedby={privateKey ? warningId : error ? errorId : undefined}
                  className="font-mono text-xs"
                  onChange={(e) => {
                    reset();
                    setValue(e.target.value);
                  }}
                />
              ) : (
                <Input
                  ref={urlInput}
                  type="url"
                  aria-invalid={!!error}
                  aria-describedby={error ? errorId : undefined}
                  value={value}
                  disabled={saving}
                  placeholder="https://service.example"
                  onChange={(e) => {
                    reset();
                    setValue(e.target.value);
                  }}
                />
              )}
            </label>
            {privateKey ? (
              <Alert site="Certificates" messageId={warningId}>Remove the private key. Only paste a public certificate.</Alert>
            ) : (
              <p className={muted}>
                {source === 'pem'
                  ? 'Paste one certificate without a private key.'
                  : 'Switchboard checks the TLS chain on port 443 from the server. It sends no HTTP request and ignores paths and queries.'}
              </p>
            )}
            <Button loading={busy} disabled={saving || privateKey || !value.trim()} onClick={() => check()}>
              {source === 'pem' ? 'Review certificate' : 'Inspect chain'}
            </Button>
            <div role="status">
              {busy
                ? 'Checking certificate…'
                : review
                  ? selected
                    ? 'Review the selected CA.'
                    : 'No eligible CA supplied.'
                  : ''}
            </div>
            {review && !selected && <ErrorReportAction site="Certificates" label="No eligible CA supplied" />}
            {review && (
              <div className="space-y-3">
                <h3 ref={summary} tabIndex={-1} className="font-semibold">
                  {source === 'pem' ? 'Certificate summary' : 'Certificate inspection results'}
                </h3>
                {source === 'url' && (
                  <fieldset disabled={saving} className="min-w-0 space-y-2">
                    <legend className="font-medium">Unverified peer chain</legend>
                    {review.entries.map((e) => (
                      <label key={e.fingerprint} className="flex items-start gap-2 [overflow-wrap:anywhere] py-1">
                        <input
                          type="radio"
                          name="issuer"
                          className="mt-1 shrink-0"
                          disabled={!!e.reason}
                          checked={selected?.fingerprint === e.fingerprint}
                          onChange={() => check(e.fingerprint)}
                        />
                        <span>
                          {e.subject} · {e.reason ?? (e.intermediate ? 'Intermediate CA' : 'Root CA')}
                        </span>
                      </label>
                    ))}
                  </fieldset>
                )}
                {source === 'url' && <p className={muted}>{fallback}</p>}
              </div>
            )}
          </>
        )}
        {selected && (
          <>
            <Details entry={selected} />
            <Alert tone="amber">
              {scope}{' '}
              {remove
                ? 'Connections relying on this CA may fail. Other trusted paths can still verify.'
                : selected.intermediate
                  ? 'This intermediate becomes a trust anchor in its own right.'
                  : ''}
            </Alert>
            {!remove && (
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={ack}
                  disabled={busy || saving}
                  onChange={(e) => setAck(e.target.checked)}
                />
                I compared this fingerprint with the one supplied by my IT team.
              </label>
            )}
          </>
        )}
        {error && (
          <div ref={errorTarget} tabIndex={-1}>
            <Alert site="Certificates" messageId={errorId} failure={error} />
          </div>
        )}
      </div>
    </Dialog>
  );
}
