import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ApiError, api, folderAccessChange, folderMutationReceipt, type Connection, type FolderAccessChange, type Service } from '../api';
import { Alert, Button, Checkbox, FormField, Input, useConfirm } from './ui';

interface Draft {
  draftId: string;
  location: string;
  mutationId: string;
  saved?: { path?: string; allowWrite: boolean; revision: string; displayLabel?: string };
}

interface Page {
  name: string;
  path?: string;
  parent?: string;
  children: { name: string; location: string; selectable: boolean }[];
  selection?: string;
  nextCursor?: string;
}

type SaveResult = { status: 'connected'; connection: Connection; revision: string; accessChange?: FolderAccessChange };

const draftEndpoint = '/connection-folder-drafts';
const draftPath = (draft: Draft) => `${draftEndpoint}/${encodeURIComponent(draft.draftId)}`;
const cancelDraft = (draft: Draft) => api(draftPath(draft), { method: 'DELETE' }).catch(() => {});
const errorCode = (error: unknown) => error instanceof ApiError ? error.code ?? error.message : undefined;
const expired = (error: unknown) => ['folder_draft_expired', 'folder_draft_exhausted'].includes(errorCode(error) ?? '');
const invalidSelection = (error: unknown) => ['folder_selection_unavailable', 'Invalid folder selection'].includes(errorCode(error) ?? '');

export function FolderSettingsForm({ service, methodId, connection, onBack, onConnected, onAccessChange, onSaveLockChange }: {
  service: Service;
  methodId: string;
  connection?: Connection;
  onBack(): void;
  onConnected(connection: Connection): void;
  onAccessChange?(change: FolderAccessChange): void;
  onSaveLockChange(blocked: boolean): void;
}) {
  const confirm = useConfirm();
  const [draft, setDraft] = useState<Draft>();
  const [picker, setPicker] = useState(false);
  const [location, setLocation] = useState<string>();
  const [page, setPage] = useState<Page>();
  const [selection, setSelection] = useState<{ handle: string; path: string }>();
  const [allowWrite, setAllowWrite] = useState(false);
  const [name, setName] = useState(connection?.displayLabel ?? connection?.name ?? 'Folder');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<{ connection: Connection; change: FolderAccessChange }>();
  const [outcome, setOutcome] = useState<'unknown' | 'uncommitted'>();
  const intent = useRef<object | undefined>(undefined);
  const active = useRef(false);
  const inFlight = useRef(false);
  const liveDraft = useRef<Draft | undefined>(undefined);
  const choose = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const pendingHeading = useRef<HTMLHeadingElement>(null);
  const nameId = useId();
  const errorId = useId();

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      if (liveDraft.current && !intent.current) void cancelDraft(liveDraft.current);
      liveDraft.current = undefined;
    };
  }, []);

  useEffect(() => {
    if (picker) heading.current?.focus();
  }, [picker, location]);

  useEffect(() => {
    if (pending) pendingHeading.current?.focus();
  }, [pending?.change.id]);

  async function run(action: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (failure) {
      if (!active.current) return;
      if (expired(failure)) {
        const previous = liveDraft.current;
        liveDraft.current = undefined;
        setDraft(undefined);
        setSelection(undefined);
        setPage(undefined);
        setLocation(undefined);
        intent.current = undefined;
        setOutcome(undefined);
        onSaveLockChange(false);
        if (previous) await cancelDraft(previous);
        setError('Folder selection expired. Choose the folder again.');
      } else if (invalidSelection(failure)) {
        setError('Choose the folder again.');
      } else if (errorCode(failure) === 'folder_draft_busy') {
        setError('The earlier save is still being processed. Check its status again.');
      } else if (errorCode(failure) === 'folder_listing_limit') {
        setError('This location has too many folders to list. Choose another location.');
      } else if (failure instanceof ApiError && failure.status === 401) {
        setSelection(undefined);
        setPicker(false);
        setError('Sign in again before choosing a folder.');
      } else {
        const message = errorCode(failure);
        setError(message === 'folder_settings_conflict'
          ? 'Folder settings changed. Close this form and reopen it to load the latest settings.'
          : message === 'Invalid folder display name'
            ? message : 'Could not complete the request. Try again.');
      }
    } finally {
      inFlight.current = false;
      if (active.current) setBusy(false);
    }
  }

  async function openDraft() {
    if (liveDraft.current) return liveDraft.current;
    const opened = await api<Draft>(draftEndpoint, { body: connection
      ? { connectionId: connection.id } : { serviceId: service.id, methodId } });
    if (!active.current) {
      void cancelDraft(opened);
      return;
    }
    liveDraft.current = opened;
    setDraft(opened);
    return opened;
  }

  async function browse(current: Draft, handle: string, cursor?: string) {
    const next = await api<Page>(`${draftPath(current)}/browse`, { body: { location: handle, cursor } });
    if (!active.current) return;
    setLocation(handle);
    setPage(previous => cursor && previous ? { ...next, children: [...previous.children, ...next.children] } : next);
  }

  useEffect(() => {
    if (!connection) return;
    void run(async () => {
      const current = await openDraft();
      if (current?.saved) {
        setAllowWrite(current.saved.allowWrite);
        if (current.saved.displayLabel) setName(current.saved.displayLabel);
      }
    });
  }, [connection]);

  function openPicker() {
    setPicker(true);
    setPage(undefined);
    void run(async () => {
      const current = await openDraft();
      if (current) await browse(current, current.location);
    });
  }

  function closePicker() {
    setPicker(false);
    setError('');
    requestAnimationFrame(() => choose.current?.focus());
  }

  function applyResult(result: SaveResult) {
    liveDraft.current = undefined;
    intent.current = undefined;
    setOutcome(undefined);
    onSaveLockChange(false);
    if (result.accessChange) onAccessChange?.(result.accessChange);
    if (result.accessChange?.state === 'pending') setPending({ connection: result.connection, change: result.accessChange });
    else onConnected(result.connection);
  }

  async function reconcile(mutationId: string) {
    const receipt = await folderMutationReceipt(mutationId);
    if (!active.current) return;
    if (receipt.state !== 'committed') {
      setOutcome(receipt.state);
      if (receipt.state === 'uncommitted') onSaveLockChange(false);
      return receipt.state;
    }
    const result = await api<Connection>(`/connections/${encodeURIComponent(receipt.connectionId)}`);
    if (active.current) applyResult({
      status: 'connected', connection: result, revision: receipt.revision, accessChange: receipt.accessChange,
    });
    return receipt.state;
  }

  async function checkPending() {
    if (!pending) return;
    const change = await folderAccessChange(pending.change.id);
    if (!active.current) return;
    onAccessChange?.(change);
    if (change.state === 'confirmed') onConnected(pending.connection);
  }

  async function renewMutation(current: Draft) {
    let next: { mutationId: string };
    try {
      next = await api(`${draftPath(current)}/mutation`, { method: 'POST' });
    } catch (failure) {
      if (!expired(failure)) throw failure;
      const state = await reconcile(current.mutationId);
      if (state === 'uncommitted') throw failure;
      if (state === 'unknown') setError('Could not end the earlier save. Check its status again.');
      return;
    }
    if (!active.current) return;
    const renewed = { ...current, mutationId: next.mutationId };
    liveDraft.current = renewed;
    setDraft(renewed);
    intent.current = undefined;
    setOutcome(undefined);
    onSaveLockChange(false);
  }

  async function send(body: object, current: Draft) {
    const endpoint = connection ? `/connections/${encodeURIComponent(connection.id)}/reconnect` : '/connections';
    try {
      const result = await api<SaveResult>(endpoint, { body });
      if (active.current) applyResult(result);
    } catch (failure) {
      if (!active.current) return;
      if (failure instanceof ApiError && failure.status < 500 && errorCode(failure) !== 'folder_draft_busy') {
        const code = errorCode(failure);
        if (invalidSelection(failure)) setSelection(undefined);
        if (code === 'folder_selection_unavailable' || code === 'folder_mutation_conflict') {
          // These rejections occur after the server arms the attempted payload.
          setOutcome('unknown');
          await reconcile(current.mutationId);
        } else {
          intent.current = undefined;
          setOutcome(undefined);
          onSaveLockChange(false);
        }
        throw failure;
      }
      setOutcome('unknown');
      await reconcile(current.mutationId);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!draft || (!selection && !draft.saved) || !name.trim() || pending || outcome) return;
    void run(async () => {
      if (connection && (selection || (draft.saved?.allowWrite && !allowWrite))) {
        const accepted = await confirm({
          title: `Change access for ${connection.displayLabel ?? connection.name}?`,
          message: selection ? 'Existing sharing does not extend to the replacement folder.' : 'Recipients with write access will lose it.',
          confirm: 'Save changes',
        });
        if (!accepted || !active.current) return;
      }
      const body = {
        service: service.id, method: methodId, config: {}, name: name.trim(),
        folderSettings: {
          draftId: draft.draftId, ...(selection ? { selection: selection.handle } : { keepCurrent: true }),
          allowWrite, mutationId: draft.mutationId, ...(draft.saved ? { expectedRevision: draft.saved.revision } : {}),
        },
      };
      intent.current = body;
      onSaveLockChange(true);
      await send(body, draft);
    });
  }

  if (picker) return <section className="space-y-3" onKeyDown={event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    if (!inFlight.current) closePicker();
  }}>
    <h3 ref={heading} tabIndex={-1} className="font-semibold [overflow-wrap:anywhere]">{page?.path ?? page?.name ?? 'Choose folder'}</h3>
    {busy && <p role="status">Loading folders…</p>}
    {error && <div role="alert"><Alert>{error}</Alert></div>}
    {!page && error && <Button disabled={busy} onClick={openPicker}>Try again</Button>}
    {page && <>
      {!page.selection && <p>Choose an eligible folder within this location.</p>}
      {page.parent && <Button disabled={busy} onClick={() => void run(() => browse(draft!, page.parent!))}>Up</Button>}
      {!page.children.length && !busy && <p>No folders here.</p>}
      <ul className="space-y-2">
        {page.children.map(child => <li key={child.location}>
          <Button className="h-auto min-h-9 max-w-full whitespace-normal text-left [overflow-wrap:anywhere]" disabled={busy}
            onClick={() => void run(() => browse(draft!, child.location))}>{child.name}</Button>
          {!child.selectable && <span className="ml-2 text-sm">Browse only</span>}
        </li>)}
      </ul>
      {page.nextCursor && location && <Button disabled={busy} onClick={() => void run(() => browse(draft!, location, page.nextCursor))}>Load more</Button>}
    </>}
    <div className="flex flex-wrap justify-end gap-2">
      <Button disabled={busy} onClick={closePicker}>Cancel</Button>
      <Button variant="primary" disabled={busy || !page?.selection} onClick={() => {
        if (!page?.selection) return;
        setSelection({ handle: page.selection, path: page.path ?? page.name });
        if (connection && selection?.handle !== page.selection) setAllowWrite(false);
        closePicker();
      }}>Use this folder</Button>
    </div>
  </section>;

  const locked = busy || !!outcome || !!pending;
  const path = selection?.path ?? draft?.saved?.path;
  return <form onSubmit={submit} className="space-y-4">
    <section aria-label="Host folder" aria-describedby={error ? errorId : undefined} className="space-y-2">
      <h3 className="text-sm font-medium">Host folder</h3>
      <p className="text-sm [overflow-wrap:anywhere]">{path ?? 'No folder selected'}</p>
      {draft?.saved && !path && <p>Folder unavailable</p>}
      <Button ref={choose} disabled={locked} onClick={openPicker}>Choose folder…</Button>
    </section>
    <label className="flex items-center gap-2"><Checkbox checked={allowWrite} disabled={locked} onChange={setAllowWrite} /> Allow write</label>
    <FormField label="Recipient-visible name" htmlFor={nameId}>
      <Input id={nameId} value={name} maxLength={120} required disabled={locked} onChange={event => setName(event.target.value)} />
    </FormField>
    {error && <div id={errorId} role="alert"><Alert>{error}</Alert></div>}
    {outcome === 'unknown' && <p role="status">The save could not be confirmed.</p>}
    {outcome === 'uncommitted' && <p role="status">The settings were not saved.</p>}
    {pending && <h3 ref={pendingHeading} tabIndex={-1} className="font-medium">Access change pending</h3>}
    {pending && <Button disabled={busy} onClick={() => void run(checkPending)}>Check access status</Button>}
    {outcome && draft && <div className="flex flex-wrap gap-2">
      {outcome === 'unknown' && <Button disabled={busy}
        onClick={() => void run(async () => { await reconcile(draft.mutationId); })}>Check save status</Button>}
      <Button disabled={busy} onClick={() => void run(() => renewMutation(draft))}>
        {outcome === 'unknown' ? 'End save attempt and edit' : 'Edit settings'}
      </Button>
    </div>}
    <div className="flex flex-wrap justify-between gap-2">
      <Button variant="ghost" disabled={busy || outcome === 'unknown'} onClick={onBack}>{pending ? 'Close' : connection ? 'Cancel' : 'Back'}</Button>
      <Button variant="primary" type="submit" disabled={locked || (!selection && !draft?.saved) || !name.trim()}>
        {busy && !outcome && !pending ? 'Working…' : connection ? 'Save changes' : 'Connect'}
      </Button>
    </div>
  </form>;
}
