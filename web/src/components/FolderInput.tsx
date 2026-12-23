import { useEffect, useRef, useState } from 'react';
import { ArrowUp, Folder, LoaderCircle } from 'lucide-react';
import { api } from '../api';
import { Button, Dialog, Input } from './ui';

export type FolderFieldSource = { serviceId: string; methodId: string };
type Listing = { path: string; parent: string | null; roots: string[]; items: { name: string; path: string }[]; nextCursor?: string };

export function FolderInput({ id, fieldKey, source, value, required, onChange }: {
  id: string; fieldKey: string; source?: FolderFieldSource; value: string; required?: boolean; onChange(value: string): void;
}) {
  const [open, setOpen] = useState(false);
  const [listing, setListing] = useState<Listing>();
  const [location, setLocation] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  async function load(path?: string, cursor?: string) {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true); setError('');
    if (!cursor) setListing(undefined);
    try {
      const next = await api<Listing>('/connection-fields/folders', { body: { ...source, fieldKey, ...(path ? { path } : {}), ...(cursor ? { cursor } : {}) }, signal: controller.signal });
      setListing(previous => cursor && previous ? { ...next, items: [...previous.items, ...next.items] } : next);
      setLocation(next.path);
    } catch (error) { if (!controller.signal.aborted) setError(error instanceof Error ? error.message : 'Folders could not be loaded'); }
    finally { if (!controller.signal.aborted) setLoading(false); }
  }
  function close() { pending.current?.abort(); setLoading(false); setOpen(false); }
  return <>
    <div className="flex gap-2">
      <Input id={id} value={value} required={required} onChange={event => onChange(event.target.value)} placeholder="Choose a folder on this host" spellCheck={false} className="min-w-0 flex-1 font-mono" />
      <Button type="button" variant="secondary" disabled={!source} onClick={() => { setOpen(true); void load(value || undefined); }}>Browse…</Button>
    </div>
    <Dialog open={open} onClose={close} title="Choose a folder" description="Folders on the machine running Switchboard." footer={<>
      <Button type="button" variant="secondary" onClick={close}>Cancel</Button>
      <Button type="button" disabled={!listing || loading} onClick={() => { if (listing) onChange(listing.path); close(); }}>Share this folder</Button>
    </>}>
      <div className="flex gap-2">
        <Button type="button" variant="secondary" disabled={!listing?.parent || loading} aria-label="Parent folder" onClick={() => void load(listing?.parent ?? undefined)}><ArrowUp size={16} /></Button>
        <Input aria-label="Folder path" value={location} onChange={event => setLocation(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void load(location); } }} className="min-w-0 flex-1 font-mono" />
        <Button type="button" variant="secondary" disabled={loading} onClick={() => void load(location)}>Go</Button>
      </div>
      {listing && listing.roots.length > 1 && <div className="mt-2 flex flex-wrap gap-2">{listing.roots.map(root => <Button type="button" key={root} variant="ghost" disabled={loading} onClick={() => void load(root)}>{root}</Button>)}</div>}
      {error && <p role="alert" className="mt-3 text-sm text-red-600 dark:text-red-400">{error}</p>}
      <div aria-busy={loading} className="mt-3 max-h-80 overflow-y-auto rounded-lg border border-zinc-200 dark:border-zinc-800">
        {listing?.items.map(item => <button type="button" key={item.path} disabled={loading} onClick={() => void load(item.path)} className="flex w-full items-center gap-3 px-3 py-2 text-left text-sm hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-blue-500 dark:hover:bg-zinc-800"><Folder size={17} className="shrink-0 text-zinc-500" /><span className="min-w-0 break-all">{item.name}</span></button>)}
        {listing && !listing.items.length && !listing.nextCursor && <p className="px-3 py-6 text-center text-sm text-zinc-500">No subfolders</p>}
        {loading && <p role="status" className="flex items-center justify-center gap-2 px-3 py-6 text-sm text-zinc-500"><LoaderCircle size={16} className="animate-spin" />Loading folders…</p>}
        {listing?.nextCursor && <div className="p-2"><Button type="button" variant="secondary" disabled={loading} onClick={() => void load(listing.path, listing.nextCursor)}>Load more</Button></div>}
      </div>
    </Dialog>
  </>;
}
