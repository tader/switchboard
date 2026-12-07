import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Button } from '../src/components/ui';
import { folderPickerAdapter, ReadOnlyFolderPicker, type PickerCall } from '../src/owner-console/ReadOnlyFolderPicker';
import '../src/index.css';

const target = { serviceId: 'fixture', methodId: 'folder' };
let activeDraft: string | undefined;
const call = (async (operation: string, input: { draftId?: string; browseHandle?: string; cursor?: string }) => {
  if (operation === 'openDraft') {
    activeDraft = crypto.randomUUID();
    return { draftId: activeDraft, browseHandle: 'h1', canSave: false };
  }
  if (!activeDraft || input.draftId !== activeDraft) throw new Error('draft_expired');
  if (operation === 'cancelDraft') {
    activeDraft = undefined;
    return { cancelled: true };
  }
  if (input.browseHandle === 'h1' && input.cursor === undefined) {
    return { name: 'Locations', children: [{ name: 'Documents', selectable: false, browseHandle: 'h2' }], nextCursor: 'c1' };
  }
  if (input.browseHandle === 'h1' && input.cursor === 'c1') {
    return { name: 'Locations', children: [{ name: 'Reference files', selectable: true, browseHandle: 'h3' }] };
  }
  if (input.cursor !== undefined) throw new Error('invalid_handle');
  if (input.browseHandle === 'h2') {
    return { name: 'Documents', parent: 'h1', children: [{ name: 'Project files', selectable: true, browseHandle: 'h4' }] };
  }
  if (input.browseHandle === 'h3') return { name: 'Reference files', parent: 'h1', selection: 's3', children: [] };
  if (input.browseHandle === 'h4') return { name: 'Project files', parent: 'h2', selection: 's4', children: [] };
  throw new Error('invalid_handle');
}) as PickerCall;
const adapter = folderPickerAdapter(call);

function Fixture() {
  const [open, setOpen] = useState(false);
  const [connected, setConnected] = useState(true);
  const opener = useRef<HTMLButtonElement>(null);
  const recovery = useRef<HTMLHeadingElement>(null);

  function disconnect() {
    activeDraft = undefined;
    setOpen(false);
    setConnected(false);
    requestAnimationFrame(() => recovery.current?.focus());
  }

  return <main className="mx-auto max-w-xl space-y-3 p-4">
    <h1 className="text-xl font-semibold">Folder browser fixture</h1>
    {connected ? <>
      <Button ref={opener} onClick={() => setOpen(true)}>Browse folders</Button>
      <Button onClick={() => window.setTimeout(disconnect, 3000)}>Disconnect in 3 seconds</Button>
    </> : <>
      <h2 tabIndex={-1} ref={recovery}>Folder browser disconnected</h2>
      <Button onClick={() => setConnected(true)}>Reconnect fixture</Button>
    </>}
    {connected && open && <ReadOnlyFolderPicker adapter={adapter} target={target} onClose={() => {
      setOpen(false);
      requestAnimationFrame(() => opener.current?.focus());
    }} />}
  </main>;
}

createRoot(document.getElementById('root')!).render(<Fixture />);
