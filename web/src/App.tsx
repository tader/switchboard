import { finishReturn, hasReturn } from './recovery';
import { PageBoundary } from './components/PageBoundary';
import { ActivityRetention } from './pages/ActivityRetention';
import { ConnectionPolicies } from './pages/ConnectionPolicies';
import { Certificates } from './pages/Certificates';
import { Updates } from './pages/Updates';
import { Credentials } from './pages/Credentials';
import { Suspense, lazy, useEffect, useState } from 'react';

// The guides need a Markdown renderer and syntax highlighting; load them only when opened.
const ConnectionView = lazy(() => import('./pages/ConnectionView'));
const Docs = lazy(() => import('./pages/Docs').then((m) => ({ default: m.Docs })));
import { Navigate, Route, Routes, useLocation } from 'react-router';
import { api, clearReports, type Info, type User, unauthorized } from './api';
import { SessionCtx } from './auth';
import { Layout } from './components/Layout';
import { Spinner } from './components/ui';
import { Login } from './pages/Login';
import { Invite } from './pages/Invite';
import { Connections } from './pages/Connections';
import { Console } from './pages/Console';
import { Tokens } from './pages/Tokens';
import { Plugins } from './pages/Plugins';
import { Users } from './pages/Users';
import { Authorize } from './pages/Authorize';
import { Activity } from './pages/Activity';
import { Peers } from './pages/Peers';


export function App() {
  const [user, updateUser] = useState<User | null | undefined>();
  const [info, setInfo] = useState<Info>({ publicUrl: location.origin, callbackUrl: `${location.origin}/oauth/callback` });
  const loc = useLocation();
  const [signedOutReturn, setSignedOutReturn] = useState(false);
  const setUser = (next: User | null) => {
    setSignedOutReturn(false);
    clearReports();
    updateUser(next);
  };
  useEffect(() => {
    if (loc.pathname !== '/connections') {
      finishReturn();
      setSignedOutReturn(false);
    }
  }, [loc.pathname]);

  useEffect(() => {
    api<User>('/me').then(updateUser, () => updateUser(null));
    api<Info>('/info').then(setInfo, () => {});
    const off = () => {
      // Remember only that sign-in failed. Session reset drops the handle and any result.
      if (hasReturn()) setSignedOutReturn(true);
      clearReports();
      updateUser(null);
    };
    unauthorized.addEventListener('401', off);
    return () => unauthorized.removeEventListener('401', off);
  }, []);

  if (loc.pathname === '/invite') return <Invite onDone={setUser} />;
  if (user === undefined) {
    return (
      <div className="flex h-dvh items-center justify-center">
        <Spinner className="size-5" />
      </div>
    );
  }
  if (!user) return <Login onDone={setUser} recovery={loc.pathname === '/connections' && (signedOutReturn || hasReturn())} />;

  const admin = user.role === 'admin';
  if (loc.pathname === '/oauth/authorize') {
    return (
      <SessionCtx.Provider value={{ user, info, setUser }}>
        <Authorize />
      </SessionCtx.Provider>
    );
  }
  return (
    <SessionCtx.Provider value={{ user, info, setUser }}>
      <Layout>
        <PageBoundary key={loc.pathname}><Routes>
          <Route path="/" element={<Navigate to="/connections" replace />} />
          <Route path="/connections" element={<Connections />} />
          <Route path="/credentials" element={<Credentials />} />
          <Route path="/connections/:connectionId/views/:viewId" element={
            <Suspense fallback={<Spinner className="size-5" />}><ConnectionView /></Suspense>
          } />
          <Route path="/console" element={<Console />} />
          <Route path="/activity" element={<Activity />} />
          <Route
            path="/docs/*"
            element={
              <Suspense fallback={<div className="flex justify-center py-24"><Spinner className="size-5" /></div>}>
                <Docs />
              </Suspense>
            }
          />
          <Route path="/tokens" element={<Tokens />} />
          <Route path="/peers" element={<Peers />} />
          <Route path="/admin/peers" element={<Navigate to={`/peers${loc.search}`} replace />} />
          {admin && <Route path="/admin/plugins" element={<Plugins />} />}
          {admin && <Route path="/admin/plugins/:pluginId/connections/:serviceId/policies" element={<ConnectionPolicies />} />}
          {admin && info.localManagement !== false && <Route path="/admin/updates" element={<Updates />} />}
          {admin && <Route path="/admin/certificates" element={<Certificates />} />}
          {admin && <Route path="/admin/activity-retention" element={<ActivityRetention />} />}
          {admin && <Route path="/admin/users" element={<Users />} />}
          <Route path="*" element={<Navigate to="/connections" replace />} />
        </Routes></PageBoundary>
      </Layout>
    </SessionCtx.Provider>
  );
}
