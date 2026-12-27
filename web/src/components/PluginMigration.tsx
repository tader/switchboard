import type { PluginInfo, PluginMigration, PluginPlan } from '../api';
import { Badge, Button, CopyField, Dialog } from './ui';

export interface AppliedChanges {
  plugins: PluginInfo[];
  backupId?: string;
  migrated?: number;
}

const actions = {
  review: 'Check after update',
  local: 'Automatic migration',
  host: 'Check offline migration',
  reconnect: 'May need sign-in',
  blocked: 'Update blocked',
};

function guide() {
  return (
    <a
      className="underline underline-offset-2"
      href="/docs/guides/plugin-upgrades"
      target="_blank"
      rel="noopener noreferrer"
    >
      Plugin upgrade guide (opens in a new tab)
    </a>
  );
}

function count(n: number, noun: string) {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

export function MigrationImpact({
  plan,
  migration,
  open,
  onClose,
  onBack,
  onNext,
}: {
  plan: PluginPlan;
  migration: PluginMigration;
  open: boolean;
  onClose: () => void;
  onBack: () => void;
  onNext: () => void;
}) {
  const { services, blocked } = migration;
  return (
    <Dialog
      size="lg"
      open={open}
      title="Review connection impact"
      onClose={onClose}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button onClick={onBack}>Back</Button>
          {!blocked && (
            <Button variant="primary" onClick={onNext}>
              Review permissions
            </Button>
          )}
        </div>
      }
    >
      <div className="space-y-4 text-sm">
        {blocked ? (
          <p role="alert" className="font-medium">
            Resolve the blocked items or update other plugins separately. No changes have been applied.
          </p>
        ) : (
          <p>
            Before applying changes, Switchboard will back up the database, plugins, plugin data and persistent storage. Keep
            a separate backup of your encryption key, private storage and external data.
          </p>
        )}
        {services.length ? (
          <ul className="divide-y divide-zinc-200 rounded-xl border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
            {services.map((s) => {
              const plugin = plan.changes.find((c) => c.id === s.plugin);
              return (
                <li key={JSON.stringify([s.plugin, s.service])} className="space-y-1 px-3 py-2 [overflow-wrap:anywhere]">
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <strong>
                      {plugin?.name ?? s.plugin}
                      {s.service !== s.plugin && ` · ${s.service}`}
                    </strong>
                    <Badge tone={s.action === 'blocked' ? 'red' : 'neutral'}>{actions[s.action]}</Badge>
                  </div>
                  <p className="text-xs text-zinc-600 dark:text-zinc-400">
                    {plugin?.fromVersion && `${plugin.fromVersion} → ${plugin.version} · `}
                    {count(s.count, 'connection')} · {count(s.owners, 'owner')}
                  </p>
                  {!!s.ownerNames?.length && (
                    <details>
                      <summary className="cursor-pointer">Affected users</summary>
                      {s.ownerNames.join(', ')}
                    </details>
                  )}
                  <p>{s.reason}</p>
                </li>
              );
            })}
          </ul>
        ) : (
          <p>No affected connections found.</p>
        )}
        {services.some((s) => s.action === 'host') && (
          <p>
            Check the plugin guide before updating. For supported transfers, schedule downtime to stop Switchboard after the
            update and run the offline migration with a reviewed transition file. Keep the original connections until you
            verify access.
          </p>
        )}
        {guide()}
      </div>
    </Dialog>
  );
}

export function MigrationResult({
  result,
  migration,
  onClose,
}: {
  result: AppliedChanges;
  migration?: PluginMigration;
  onClose: () => void;
}) {
  const pending = migration?.services.filter((s) => s.action !== 'local') ?? [];
  return (
    <Dialog
      open
      title="Plugin changes applied"
      onClose={onClose}
      footer={
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      }
    >
      <div className="space-y-4 text-sm">
        {result.migrated !== undefined && <p>{count(result.migrated, 'connection')} migrated automatically.</p>}
        {!!pending.length && (
          <div>
            <h3 className="font-semibold">Next steps</h3>
            <ul className="list-disc space-y-1 pl-5 [overflow-wrap:anywhere]">
              {pending.map((s) => (
                <li key={JSON.stringify([s.plugin, s.service])}>
                  {s.service} · {actions[s.action]} ({count(s.count, 'connection')})
                </li>
              ))}
            </ul>
          </div>
        )}
        <p>Verify read access and saved calls before resuming writes.</p>
        {result.backupId && (
          <div className="space-y-2">
            <h3 className="font-semibold">Restore the previous version</h3>
            <p>
              Stop Switchboard and preview the backup using the original encryption key. Restoring replaces later changes and
              may require renewed approvals.
            </p>
            <CopyField multiline value={`node server/plugins/upgrade-backup.ts ${result.backupId}`} />
            <p>
              Check the preview before repeating the command with <code>--apply</code>.
            </p>
          </div>
        )}
        {guide()}
      </div>
    </Dialog>
  );
}
