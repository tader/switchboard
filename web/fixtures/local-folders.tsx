import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Button } from '../src/components/ui';
import { LocalFolders, type DraftTransport } from '../src/owner-console/LocalFolders';
import { RecipientConnection } from '../src/owner-console/RecipientConnection';
import '../src/index.css';

let lastMutation: string | null = null;
const transport: DraftTransport = {
  async browse(_draft, handle) {
    if (handle === 'start') return {
      label: 'Locations',
      children: [{ label: 'Project files', handle: 'project' }, { label: 'Reference files', handle: 'reference' }],
    };
    return {
      label: handle === 'project' ? '/Users/owner/Documents/Project files' : '/Users/owner/Documents/Reference files',
      parent: 'start', children: [], selection: handle,
    };
  },
  async save(_draft, revision, mutation, rows) {
    lastMutation = mutation;
    return {
      revision: String(Number(revision) + 1),
      revocationPending: true,
      rows: rows.map(row => {
        const rootId = 'rootId' in row ? row.rootId : row.selection;
        const folder = rootId === 'project' ? 'Project files' : rootId === 'reference' ? 'Reference files' : 'Team documents';
        return { rootId, label: row.label, write: row.write, location: `/Users/owner/Documents/${folder}` };
      }),
    };
  },
};

function Fixture() {
  const [active, setActive] = useState(true);
  const [generation, setGeneration] = useState(0);
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const recipient = useRef<HTMLHeadingElement>(null);

  return <main className="mx-auto max-w-2xl space-y-6 p-4">
    <h1 className="text-xl font-semibold">Local folders interaction fixture</h1>
    <div className="flex flex-wrap gap-2">
      <Button onClick={() => setActive(false)}>End private session</Button>
      <Button onClick={() => window.setTimeout(() => setActive(false), 5000)}>End private session in 5 seconds</Button>
      <Button onClick={() => { setGeneration(generation + 1); setActive(true); setConfirmed(null); lastMutation = null; }}>Reopen fixture session</Button>
      <Button onClick={() => setConfirmed(lastMutation)}>Confirm revocation as owner</Button>
    </div>
    <LocalFolders key={generation} active={active} revocationConfirmed={confirmed} transport={transport} draft={{
      id: String(generation), revision: '1', browseHandle: 'start',
      rows: [{ rootId: 'original', label: 'Team documents', location: '/Users/owner/Documents/Team documents', write: true }],
    }} />
    <section className="space-y-2" aria-labelledby="recipients">
      <h2 id="recipients" tabIndex={-1} ref={recipient} className="text-lg font-semibold">Imported connections</h2>
      <p role="status">{dismissed ? 'Dismissed from your connections.' : ''}</p>
      {!dismissed && <RecipientConnection id="import-a" label="Recipient A · Team documents" outcome="source_unavailable"
        dismiss={async id => { if (id !== 'import-a') throw new Error('Invalid imported connection'); }}
        onDismissed={() => {
          setDismissed(true);
          requestAnimationFrame(() => recipient.current?.focus());
        }} />}
      <p>Recipient B · Team documents · Access unchanged</p>
    </section>
  </main>;
}

createRoot(document.getElementById('root')!).render(<Fixture />);
