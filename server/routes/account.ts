import { requestOrigin } from '../request-origin.ts';
import { Hono } from 'hono';
import { type Env, endSession, requireBrowserOrigin, sessionCookie, loginAllowed, loginFailed, loginSucceeded, requireFullAccess, requireUser, startSession } from '../auth.ts';
import { HttpError, badRequest } from '../http.ts';
import {
  acceptInvite, checkLogin, createToken, deleteOtherSessions, deleteSession, deleteToken, inviteUser, inviteAllowsUsername, listTokens, setPassword, updateToken,
} from '../users.ts';
import { verifyPassword } from '../crypto.ts';
import { one } from '../db.ts';
import { type AccessInput, checkAccess, deleteClientRole, listClientRoles, saveClientRole } from '../client-roles.ts';
import { callbackUrl, config } from '../config.ts';
import { runningBuild } from '../updates/releases.ts';

export const account = new Hono<Env>();

account.get('/info', (c) => {
  const build = runningBuild();
  return c.json({
    publicUrl: config.publicUrl,
    callbackUrl: callbackUrl(),
    localManagement: !requestOrigin.getStore(),
    build: { version: build.version, mode: build.mode, platform: process.platform },
  });
});

account.post('/auth/login', requireBrowserOrigin, async (c) => {
  const { username, password } = await c.req.json<{ username?: string; password?: string }>();
  if (typeof username !== 'string' || typeof password !== 'string') throw badRequest('Username and password are required');
  const key = `${username.trim().toLowerCase()}|${c.req.header('x-forwarded-for')?.split(',')[0] ?? ''}`;
  if (!loginAllowed(key)) throw new HttpError(429, 'Too many attempts. Try again in a few minutes.');
  const user = username && password ? checkLogin(username, password) : undefined;
  if (!user) {
    loginFailed(key);
    throw new HttpError(401, 'Wrong username or password');
  }
  loginSucceeded(key);
  startSession(c, user.id);
  return c.json(user);
});

account.post('/auth/logout', requireBrowserOrigin, (c) => {
  const cookie = sessionCookie(c);
  if (cookie) deleteSession(cookie);
  endSession(c);
  return c.json({ ok: true });
});

account.get('/auth/invite/:token', (c) => {
  const user = inviteUser(c.req.param('token'));
  if (!user) throw badRequest('This link is invalid or has expired');
  return c.json({ username: user.username, hasPassword: user.hasPassword, allowUsername: inviteAllowsUsername(c.req.param('token')) });
});

account.post('/auth/invite', requireBrowserOrigin, async (c) => {
  const { token, password, username } = await c.req.json<{ token: string; password: string; username?: string }>();
  if (typeof token !== 'string' || typeof password !== 'string' || (username !== undefined && typeof username !== 'string')) throw badRequest('Invalid account details');
  const user = acceptInvite(token, password, username);
  startSession(c, user.id);
  return c.json(user);
});

account.use('/me', requireUser);
account.use('/me/*', requireUser);
account.use('/client-roles', requireUser, requireFullAccess);
account.use('/client-roles/*', requireUser, requireFullAccess);
account.use('/tokens', requireUser, requireFullAccess);
account.use('/tokens/*', requireUser, requireFullAccess);

account.get('/me', (c) => {
  const token = c.get('token');
  return c.json({ ...c.get('user'), token: token ? { id: token.id, name: token.name, connectionIds: token.connectionIds } : undefined });
});

account.put('/me/password', requireFullAccess, async (c) => {
  const { current, password } = await c.req.json<{ current: string; password: string }>();
  const user = c.get('user');
  const row = one<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = ?', user.id);
  if (!verifyPassword(current ?? '', row?.password_hash ?? null)) throw badRequest('Your current password is not correct');
  setPassword(user.id, password ?? '');
  deleteOtherSessions(user.id, c.get('sessionToken'));
  return c.json({ ok: true });
});

account.get('/tokens', (c) => c.json(listTokens(c.get('user').id)));

account.get('/client-roles', (c) => c.json(listClientRoles(c.get('user').id)));
account.post('/client-roles', async (c) => c.json(saveClientRole(c.get('user').id, await c.req.json()), 201));
account.put('/client-roles/:id', async (c) => c.json(saveClientRole(c.get('user').id, await c.req.json(), c.req.param('id'))));
account.delete('/client-roles/:id', (c) => {
  deleteClientRole(c.get('user').id, c.req.param('id'));
  return c.json({ ok: true });
});

account.post('/tokens', async (c) => {
  const body = await c.req.json<AccessInput & { name: string; expiresInDays?: number | null }>();
  const user = c.get('user');
  const { connectionIds, roleId } = checkAccess(user.id, body);
  return c.json(createToken(user.id, body.name ?? '', connectionIds, body.expiresInDays, { roleId }), 201);
});

account.patch('/tokens/:id', async (c) => {
  const body = await c.req.json<AccessInput & { name?: string }>();
  const user = c.get('user');
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Invalid token update');
  const access = 'connectionIds' in body || 'roleId' in body ? checkAccess(user.id, body) : {};
  return c.json(updateToken(user.id, c.req.param('id'), { name: body.name, ...access }));
});

account.delete('/tokens/:id', (c) => {
  deleteToken(c.get('user').id, c.req.param('id'));
  return c.json({ ok: true });
});
