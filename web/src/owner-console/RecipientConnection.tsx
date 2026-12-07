import { useState } from 'react';
import { Alert, Button, Dialog } from '../components/ui';

const outcomes = {
  source_unavailable: 'Source unavailable',
  peer_offline: 'Owning peer offline',
  access_reduced: 'Access reduced',
  access_ended: 'Access ended',
} as const;

export function RecipientConnection({ id, label, outcome, dismiss, onDismissed }: {
  id: string;
  label: string;
  outcome: keyof typeof outcomes;
  dismiss: (importedConnectionId: string) => Promise<void>;
  onDismissed: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const submit = async () => {
    setBusy(true);
    setFailed(false);
    try {
      await dismiss(id);
      onDismissed();
    } catch {
      setFailed(true);
      setBusy(false);
    }
  };

  return <div className="space-y-2">
    <h3 className="break-words font-medium">{label}</h3>
    <p>{outcomes[outcome]}</p>
    <Button onClick={() => { setFailed(false); setConfirm(true); }}>Dismiss from my connections</Button>
    <Dialog open={confirm} title="Dismiss from my connections?" onClose={() => { if (!busy) setConfirm(false); }}
      description="This removes the connection from your view." footer={<>
        <Button disabled={busy} onClick={() => setConfirm(false)}>Cancel</Button>
        <Button disabled={busy} onClick={() => void submit()}>{busy ? 'Dismissing…' : 'Dismiss'}</Button>
      </>}>
      {failed && <div role="alert"><Alert>Could not dismiss this connection. Try again.</Alert></div>}
    </Dialog>
  </div>;
}
