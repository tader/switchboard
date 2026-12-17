import { createContext } from 'react';
import { sessionScope } from './api';

export const ReportOrigin = createContext<string | undefined>(undefined);
export type Report = { origin?: string; diagnostic?: string; page: string; session: number };
const pages: Record<string, string> = {
  '/connections': 'Connections',
  '/console': 'Console',
  '/credentials': 'Credentials',
  '/peers': 'Peers',
  '/tokens': 'API tokens',
  '/activity': 'Activity',
  '/invite': 'Invitation',
  '/oauth/authorize': 'Authorization',
  '/admin/plugins': 'Plugins',
  '/admin/updates': 'Server updates',
  '/admin/activity-retention': 'Activity retention',
  '/admin/certificates': 'Certificates',
  '/admin/users': 'Users',
};
export const requests = new EventTarget();
export function pageOrigin() {
  const policy = location.pathname.match(/^\/admin\/plugins\/([a-z0-9-]+)\/connections\/[^/]+\/policies$/);
  return policy
    ? 'plugin:' + policy[1]
    : (document.querySelector<HTMLElement>('[data-report-origin]')?.dataset.reportOrigin ?? 'core');
}
export function openReport(origin?: string, diagnostic?: string) {
  const path = location.pathname;
  const policy = path.startsWith('/admin/plugins/') && path.endsWith('/policies');
  const page = document.querySelector('dialog[data-reporting]')
    ? 'Issue reporting'
    : document.querySelector('[data-report-page="Sign-in"]')
      ? 'Sign-in'
      : policy
        ? 'Connection policies'
        : path.startsWith('/connections/')
          ? 'Connection view'
          : path.startsWith('/docs')
            ? 'Documentation'
            : (pages[path] ?? 'Switchboard');
  const current = origin ?? pageOrigin();
  requests.dispatchEvent(
    new CustomEvent<Report>('open', { detail: { origin: current, diagnostic, page, session: sessionScope() } }),
  );
}
