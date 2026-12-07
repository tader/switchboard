import { useLayoutEffect, useRef, useState } from 'react';
import { Alert, Button, Dialog, Input } from '../components/ui';

export interface Location {
  label: string;
  parent?: string;
  children: { label: string; handle: string }[];
  selection?: string;
}

export type Folder = ({ rootId: string } | { selection: string }) & {
  label: string;
  location: string;
  write: boolean;
};

export interface Draft {
  id: string;
  revision: string;
  browseHandle: string;
  rows: Folder[];
}

type DesiredFolder = Omit<Extract<Folder, { rootId: string }>, "location">
  | Omit<Extract<Folder, { selection: string }>, "location">;

export interface DraftTransport {
  browse(draft: string, handle: string, signal: AbortSignal): Promise<Location>;
  save(draft: string, revision: string, mutation: string, rows: DesiredFolder[]): Promise<{ revision: string; rows: Folder[]; revocationPending: boolean }>;
}

function rowKey(row: Folder) {
  return 'rootId' in row ? row.rootId : row.selection;
}

export function LocalFolders({ draft, transport, active, revocationConfirmed }: {
  draft: Draft;
  transport: DraftTransport;
  active: boolean;
  revocationConfirmed: string | null;
}) {
  const [rows, setRows] = useState(draft.rows);
  const [revision, setRevision] = useState(draft.revision);
  const [saved, setSaved] = useState(draft.rows);
  const [handle, setHandle] = useState<string>();
  const [location, setLocation] = useState<Location>();
  const [picks, setPicks] = useState<Folder[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<string>();
  const [discard, setDiscard] = useState(false);
  const [reload, setReload] = useState(0);
  const mutation = useRef<{ id: string; payload: string }>(null);
  const chooser = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const locationHeading = useRef<HTMLHeadingElement>(null);
  const focusRow = useRef<string>(null);
  const dirty = JSON.stringify(rows) !== JSON.stringify(saved);

  useLayoutEffect(() => {
    if (active) return;
    setHandle(undefined);
    setLocation(undefined);
    setPicks([]);
    setRows([]);
    setSaved([]);
    mutation.current = null;
    heading.current?.focus();
  }, [active]);

  useLayoutEffect(() => {
    if (!active || !handle) return;
    const controller = new AbortController();
    setLocation(undefined);
    setError('');
    transport.browse(draft.id, handle, controller.signal).then(result => {
      if (!controller.signal.aborted) setLocation(result);
    }).catch(() => {
      if (!controller.signal.aborted) setError('Could not load folders. Try again.');
    });
    return () => controller.abort();
  }, [active, draft.id, handle, reload, transport]);

  useLayoutEffect(() => { locationHeading.current?.focus(); }, [location]);
  useLayoutEffect(() => {
    if (!focusRow.current) return;
    document.getElementById(focusRow.current)?.focus();
    focusRow.current = null;
  }, [rows]);

  const closePicker = () => {
    setHandle(undefined);
    setPicks([]);
    setError('');
    requestAnimationFrame(() => chooser.current?.focus());
  };

  const selectCurrent = () => {
    if (!location?.selection) return;
    const { selection, label } = location;
    if (rows.some(row => rowKey(row) === selection) || picks.some(row => rowKey(row) === selection)) return;
    setPicks([...picks, { selection, location: label, label: `Folder ${rows.length + picks.length + 1}`, write: false }]);
  };

  const save = async () => {
    const desiredRows = rows.map(({ location: _location, ...row }) => row);
    const payload = JSON.stringify([revision, desiredRows]);
    if (mutation.current?.payload !== payload) mutation.current = { id: crypto.randomUUID(), payload };
    const { id } = mutation.current;
    setBusy(true);
    setError('');
    try {
      const result = await transport.save(draft.id, revision, id, desiredRows);
      if (mutation.current?.id !== id) return;
      setRevision(result.revision);
      setRows(result.rows);
      setSaved(result.rows);
      setPending(result.revocationPending ? id : undefined);
      mutation.current = null;
    } catch {
      if (mutation.current?.id === id) setError('Could not confirm the save. Try again to check the same change.');
    } finally {
      setBusy(false);
    }
  };

  if (!active) return <section>
    <h2 tabIndex={-1} ref={heading} className="text-lg font-semibold">Private console disconnected</h2>
    <p>Reopen the private console, sign in again and reselect your folders.</p>
  </section>;

  const revocation = pending === undefined ? '' : pending === revocationConfirmed ? 'Revocation confirmed' : 'Revocation pending';
  return <section className="space-y-4">
    <h2 className="text-lg font-semibold">Local folders</h2>
    <Button ref={chooser} disabled={busy} onClick={() => setHandle(draft.browseHandle)}>Choose folders</Button>
    <ul className="space-y-3">
      {rows.map((row, i) => <li key={rowKey(row)} className="space-y-2 rounded-lg border border-zinc-300 p-3 dark:border-zinc-700">
        <p className="break-all">{row.location}</p>
        <label className="block">Recipient-visible name
          <Input id={`folder-name-${rowKey(row)}`} value={row.label} disabled={busy}
            onChange={event => setRows(rows.map((item, index) => index === i ? { ...item, label: event.target.value } : item))} />
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <label><input type="checkbox" checked={row.write} disabled={busy}
            aria-label={`Allow write for ${row.label}`}
            onChange={event => setRows(rows.map((item, index) => index === i ? { ...item, write: event.target.checked } : item))} /> Allow write</label>
          <Button aria-label={`Remove ${row.label}`} disabled={busy} onClick={() => {
            const adjacent = rows[i + 1] ?? rows[i - 1];
            if (adjacent) focusRow.current = `folder-name-${rowKey(adjacent)}`;
            else chooser.current?.focus();
            setRows(rows.filter((_, index) => index !== i));
          }}>Remove</Button>
        </div>
      </li>)}
    </ul>
    <div className="flex flex-wrap gap-2">
      <Button disabled={!dirty || busy || !rows.length || rows.some(row => !row.label.trim())} onClick={() => void save()}>{busy ? 'Saving changes…' : 'Save changes'}</Button>
      <Button disabled={!dirty || busy} onClick={() => setDiscard(true)}>Cancel</Button>
    </div>
    {!rows.length && <p>Keep at least one folder, or remove the connection.</p>}
    <p role="status">{revocation}</p>
    {!handle && error && <Alert tone="red">{error}</Alert>}
    <Dialog open={discard} onClose={() => setDiscard(false)} title="Discard changes?" footer={<>
      <Button onClick={() => setDiscard(false)}>Keep editing</Button>
      <Button onClick={() => { setRows(saved); setDiscard(false); setError(''); }}>Discard changes</Button>
    </>} />
    <Dialog open={!!handle} onClose={closePicker} title="Choose folders" footer={<>
      <Button onClick={closePicker}>Cancel</Button>
      <Button disabled={!picks.length} onClick={() => {
        focusRow.current = `folder-name-${rowKey(picks[0])}`;
        setRows([...rows, ...picks]);
        setHandle(undefined);
        setPicks([]);
      }}>Add folders ({picks.length})</Button>
    </>}>
      {error && <><Alert tone="red">{error}</Alert><Button onClick={() => setReload(reload + 1)}>Try again</Button></>}
      {!location && !error && <p role="status">Loading folders…</p>}
      {location && <div className="space-y-3">
        <h3 ref={locationHeading} tabIndex={-1} className="break-all font-semibold">{location.label}</h3>
        <div className="flex flex-wrap gap-2">
          {location.parent && <Button onClick={() => setHandle(location.parent)}>Up</Button>}
          <Button disabled={!location.selection || [...rows, ...picks].some(row => rowKey(row) === location.selection)} onClick={selectCurrent}>Add this folder</Button>
        </div>
        {!location.selection && <p>Choose an eligible folder within this location.</p>}
        <ul className="space-y-1">
          {location.children.map(child => <li key={child.handle}><Button className="h-auto min-h-9 max-w-full whitespace-normal break-all text-left" onClick={() => setHandle(child.handle)}>{child.label}</Button></li>)}
        </ul>
      </div>}
      <p className="mt-3" role="status">{picks.length} selected</p>
    </Dialog>
  </section>;
}
