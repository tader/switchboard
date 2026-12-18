import { useState } from 'react';
import { matchesSearch } from '../list-state';
import { api, type ApiToken, type ClientRole, type Connection } from '../api';
import { cx } from '../lib';
import { Alert, Button, Checkbox, Dialog, FormField, Input, Select } from './ui';

function ConnectionPicker({
  connections,
  selected,
  setSelected,
}: {
  connections: Connection[];
  selected: string[];
  setSelected: (v: string[]) => void;
}) {
  const [query, setQuery] = useState('');
  const visible = connections.filter((c) => matchesSearch(query, c.name, c.serviceName, c.account?.label));
  return (
    <div className="space-y-2">
      {connections.length > 0 && (
        <Input
          aria-label="Search available connections"
          placeholder="Search connections…"
          className="placeholder:text-zinc-600! dark:placeholder:text-zinc-400!"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      )}
      {connections.length ? (
        <div className="scrollbar-thin max-h-56 overflow-y-auto rounded-lg ring-1 ring-zinc-200 dark:ring-zinc-800">
          {visible.map((c, i) => (
            <label
              key={c.id}
              className={cx(
                'flex cursor-pointer items-center gap-3 px-3 py-2 hover:bg-zinc-50 dark:hover:bg-zinc-800/50',
                i > 0 && 'border-t border-zinc-100 dark:border-zinc-800',
              )}
            >
              <Checkbox
                checked={selected.includes(c.id)}
                onChange={(v) => setSelected(v ? [...selected, c.id] : selected.filter((x) => x !== c.id))}
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px]">{c.account?.label ?? c.name}</span>
                <span className="block truncate text-xs text-zinc-600 dark:text-zinc-400">
                  {c.serviceName}
                  {c.account?.label && c.account.label !== c.name && (
                    <>
                      {' '}
                      · <code className="font-mono">{c.name}</code>
                    </>
                  )}
                </span>
              </span>
            </label>
          ))}
          {!visible.length && <p className="p-3 text-xs text-zinc-600 dark:text-zinc-400">No connections match your search.</p>}
        </div>
      ) : (
        <Alert tone="amber">You have no connections yet.</Alert>
      )}
    </div>
  );
}

export function useAccess(roles: ClientRole[], token?: ApiToken) {
  const [choice, setChoice] = useState(token?.roleId ?? (token?.connectionIds === null ? 'all' : 'selected'));
  const [selected, setSelected] = useState(token?.connectionIds ?? []);
  const role = roles.find((r) => r.id === choice);
  const individual = choice === 'selected';
  const full = choice === 'all';
  return {
    choice,
    setChoice,
    selected,
    setSelected,
    roles,
    role,
    valid: full || (individual ? selected.length > 0 : !!role),
    // Explicitly overwrite both fields from any OAuth query parameters.
    grant: {
      roleId: individual || full ? undefined : choice,
      connectionIds: individual ? selected : full ? null : undefined,
    },
  };
}

export function AccessPicker({
  connections,
  access,
  onCreated,
}: {
  connections: Connection[];
  access: ReturnType<typeof useAccess>;
  onCreated: (role: ClientRole) => void;
}) {
  const [creating, setCreating] = useState(false);
  const { choice, setChoice, role, roles, selected, setSelected } = access;
  return (
    <div className="space-y-3">
      <FormField label="Access" htmlFor="client-access">
        <Select id="client-access" value={choice} onChange={(e) => setChoice(e.target.value)}>
          <option value="selected">Selected connections</option>
          {!!roles.length && (
            <optgroup label="Client roles">
              {roles.map((r) => (
                <option key={r.id} value={r.id}>
                  Role · {r.name}
                </option>
              ))}
            </optgroup>
          )}
          {!role && choice !== 'selected' && choice !== 'all' && (
            <option value={choice} disabled>
              Role unavailable
            </option>
          )}
          <option value="all">Everything</option>
        </Select>
      </FormField>
      {choice === 'all' && <Alert tone="amber">Full access to all current and future connections and account management.</Alert>}
      {choice === 'selected' && (
        <>
          <ConnectionPicker connections={connections} selected={selected} setSelected={setSelected} />
          {!!connections.length && (
            <div className="flex items-center justify-between gap-2 text-xs">
              <span>{selected.length} selected</span>
              <Button size="sm" onClick={() => setCreating(true)}>
                {selected.length ? 'Save as role' : 'New role'}
              </Button>
            </div>
          )}
        </>
      )}
      {role && (
        <div className="space-y-2">
          <p className="text-[13px]">Changes to this role apply to this client automatically.</p>
          <ul className="max-h-44 overflow-auto rounded-lg bg-zinc-50 px-3 py-2 text-[13px] dark:bg-zinc-800">
            {role.connectionIds.map((id) => {
              const c = connections.find((c) => c.id === id);
              return (
                <li key={id} className="break-all py-0.5">
                  {c ? (
                    <>
                      {c.name} <span className="text-zinc-600 dark:text-zinc-300">· {c.serviceName}</span>
                    </>
                  ) : (
                    id
                  )}
                </li>
              );
            })}
            {!role.connectionIds.length && <li>No connections</li>}
          </ul>
        </div>
      )}
      {creating && (
        <RoleDialog
          connections={connections}
          initialIds={selected}
          onClose={() => setCreating(false)}
          onSaved={(r) => {
            onCreated(r);
            setChoice(r.id);
            setCreating(false);
          }}
        />
      )}
    </div>
  );
}

export function RoleDialog({
  connections,
  role,
  initialIds,
  clients,
  onSaved,
  onClose,
}: {
  connections: Connection[];
  role?: ClientRole;
  initialIds?: string[];
  clients?: ApiToken[];
  onSaved: (role: ClientRole) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(role?.name ?? '');
  const [selected, setSelected] = useState(role?.connectionIds ?? initialIds ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | Error>('');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const body = { name, connectionIds: selected };
      onSaved(role ? await api(`/client-roles/${role.id}`, { method: 'PUT', body }) : await api('/client-roles', { body }));
    } catch (err: any) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open title={role ? 'Edit client role' : 'New client role'} onClose={onClose}>
      <form className="space-y-5" onSubmit={submit}>
        <FormField label="Role name" htmlFor="role-name">
          <Input
            autoFocus
            required
            maxLength={80}
            id="role-name"
            placeholder="e.g. Daily briefing"
            className="placeholder:text-zinc-600! dark:placeholder:text-zinc-400!"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </FormField>
        <ConnectionPicker connections={connections} selected={selected} setSelected={setSelected} />
        {role && !selected.length && <Alert tone="amber">This role will have no connection access.</Alert>}
        {!!clients?.length && (
          <Alert tone="amber">
            Changes apply immediately to {clients.length} {clients.length === 1 ? 'token' : 'tokens'}.
            <div className="max-h-20 overflow-auto break-words">{clients.map((t) => t.name).join(', ')}</div>
          </Alert>
        )}
        {error && <Alert site="Tokens" failure={error} />}
        <div className="flex items-center justify-end gap-2">
          <span className="mr-auto text-xs">{selected.length} selected</span>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" loading={busy} disabled={!name.trim() || (!role && !selected.length)}>
            {role ? 'Save' : 'Create role'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
