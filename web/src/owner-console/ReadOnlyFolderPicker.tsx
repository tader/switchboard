import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Dialog } from '../components/ui';

export type FolderTarget = { serviceId: string; methodId: string } | { connectionId: string };

export interface FolderPage {
  name: string;
  parent?: string;
  selection?: string;
  children: { name: string; selectable: boolean; browseHandle: string }[];
  nextCursor?: string;
}

interface PickerOperations {
  openDraft: { input: FolderTarget; output: { draftId: string; browseHandle: string; canSave: boolean } };
  browse: { input: { draftId: string; browseHandle: string; cursor?: string }; output: FolderPage };
  cancelDraft: { input: { draftId: string }; output: { cancelled: boolean } };
}

export type PickerCall = <Operation extends keyof PickerOperations>(
  operation: Operation, input: PickerOperations[Operation]['input'],
) => Promise<PickerOperations[Operation]['output']>;

export function folderPickerAdapter(call: PickerCall) {
  return {
    async open(target: FolderTarget) {
      const draft = await call('openDraft', target);
      return {
        start: draft.browseHandle,
        browse: (browseHandle: string, cursor?: string) => call('browse', { draftId: draft.draftId, browseHandle, cursor }),
        cancel: () => call('cancelDraft', { draftId: draft.draftId }),
      };
    },
  };
}

const errors: Record<string, string> = {
  draft_expired: 'This folder browser expired. Close it and open it again.',
  invalid_handle: 'This location is no longer available. Return to the previous location or reopen the browser.',
  listing_limit: 'This location has too many entries to list. Try another location.',
  setup_unavailable: 'Folder browsing is unavailable on this peer.',
};

function errorMessage(error: unknown) {
  return error instanceof Error && Object.hasOwn(errors, error.message)
    ? errors[error.message] : 'Could not load folders. Try again.';
}

export function ReadOnlyFolderPicker({ adapter, target, onClose }: {
  adapter: ReturnType<typeof folderPickerAdapter>;
  target: FolderTarget;
  onClose(): void;
}) {
  type Draft = Awaited<ReturnType<typeof adapter.open>>;
  const draft = useRef<Draft>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const active = useRef(false);
  const pending = useRef(false);
  const [busy, setBusy] = useState(true);
  const [current, setCurrent] = useState<{ handle: string; page: FolderPage }>();
  const [error, setError] = useState('');

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; draft.current = null; };
  }, []);

  useEffect(() => { title.current?.focus(); }, [current?.handle]);

  async function run(operation: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await operation();
    } catch (failure) {
      if (active.current) setError(errorMessage(failure));
    } finally {
      pending.current = false;
      if (active.current) setBusy(false);
    }
  }

  async function browse(handle: string, cursor?: string) {
    const page = await draft.current!.browse(handle, cursor);
    if (!active.current) return;
    setCurrent(previous => ({
      handle,
      page: cursor && previous ? { ...page, children: [...previous.page.children, ...page.children] } : page,
    }));
  }

  useEffect(() => {
    void run(async () => {
      const opened = await adapter.open(target);
      if (!active.current) return;
      draft.current = opened;
      await browse(opened.start);
    });
  }, [adapter, target]);

  function close() {
    void run(async () => {
      if (draft.current) {
        try {
          await draft.current.cancel();
        } catch (failure) {
          if (!(failure instanceof Error) || failure.message !== 'draft_expired') throw failure;
        }
      }
      if (active.current) onClose();
    });
  }

  const page = current?.page;
  return <Dialog open title="Browse folders" onClose={close}
    footer={<Button disabled={busy} onClick={close}>Close</Button>}>
    {busy && <p role="status">Loading folders…</p>}
    {error && <div role="alert"><Alert>{error}</Alert></div>}
    {page && <div className="space-y-3">
      <h3 ref={title} tabIndex={-1} className="break-all font-semibold">{page.name}</h3>
      {!page.selection && <p>You can browse this location.</p>}
      {page.parent && <Button disabled={busy} onClick={() => void run(() => browse(page.parent!))}>Up</Button>}
      <ul className="space-y-2">
        {page.children.map(child => <li key={child.browseHandle} className="flex flex-wrap items-center gap-2">
          <Button className="h-auto max-w-full whitespace-normal break-all" disabled={busy}
            onClick={() => void run(() => browse(child.browseHandle))}>{child.name}</Button>
          {!child.selectable && <span>Browse only</span>}
        </li>)}
      </ul>
      {page.nextCursor && current && <Button disabled={busy}
        onClick={() => void run(() => browse(current.handle, page.nextCursor))}>Load more</Button>}
    </div>}
  </Dialog>;
}
