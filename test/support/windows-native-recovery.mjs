import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const providerId = "fixture-native-folder";
const rootId = "fixture-root";
const revision = "fixture-revision";
const connectionId = "fixture-connection";
const changeId = "fixture-change";
const mode = process.env.FIXTURE_NATIVE_RECOVERY_PHASE;

async function core() {
  const { initKey, encrypt } = await import("../../server/crypto.ts");
  const database = await import("../../server/db.ts");
  const { plugins } = await import("../../server/plugins/manager.ts");
  const { createUser, createSession } = await import("../../server/users.ts");
  const { recoverFolderAccessChange } = await import("../../server/folder-root-access.ts");
  initKey();
  database.initDb();
  const { db, one, run } = database;
  const getFence = () => one("SELECT generation,worker_process FROM plugin_retirement_fences WHERE plugin_id = ?", providerId);
  if (mode === "probe-live") {
    const { workerProcessRetired } = await import("../../server/plugins/worker-process.ts");
    const fence = getFence();
    assert.equal(fence.generation, process.env.FIXTURE_PREVIOUS_GENERATION);
    assert.equal(workerProcessRetired(fence.worker_process), false);
    // Model restored access after volume dismount by making the old-format
    // proof fully reopenable while its publishing process is still alive.
    const publisher = JSON.parse(fence.worker_process);
    const proofDir = join(process.env.SWITCHBOARD_DATA_DIR, "worker-process-proofs");
    const id = "1".repeat(64), token = "2".repeat(64);
    const proofPath = join(proofDir, id);
    await mkdir(proofDir);
    await writeFile(proofPath, token);
    const proofFile = await open(proofPath, constants.O_RDONLY | 0x10000000);
    try {
      const info = await proofFile.stat({ bigint: true });
      assert.equal(await proofFile.readFile("utf8"), token);
      assert.equal(workerProcessRetired(JSON.stringify({
        platform: "win32", format: 1, pid: publisher.pid, id, token,
        device: String(info.dev), inode: String(info.ino), created: String(info.birthtimeNs),
      })), false);
    } finally {
      await proofFile.close();
    }
    db.close();
    await report({});
    return;
  }
  let originalProof;
  if (process.env.FIXTURE_INVALID_PROOF === "1") {
    originalProof = getFence().worker_process;
    const invalid = { ...JSON.parse(originalProof), boot: "0".repeat(64) };
    run("UPDATE plugin_retirement_fences SET worker_process = ? WHERE plugin_id = ?", JSON.stringify(invalid), providerId);
  }
  await plugins.start();
  let result;
  if (mode === "publish") {
    assert.ok(plugins.service(providerId));
    const owner = createUser("folder-owner", "user");
    const binding = await globalThis.fixtureFolderBinding();
    const now = Date.now();
    run(`INSERT INTO connections(id,user_id,service_id,method_id,name,config_enc,credentials_enc,created_at,updated_at)
      VALUES(?,?,?,'fixture','folder',?,?,?,?)`, connectionId, owner.id, providerId, encrypt({}), encrypt(binding), now, now);
    run(`INSERT INTO folder_connection_settings(connection_id,revision,allow_write,display_label,provider_id,root_id,peer_write_history)
      VALUES(?,?,1,'Project files',?,?,0)`, connectionId, revision, providerId, rootId);
    const { Hono } = await import("hono");
    const { api } = await import("../../server/routes/connections.ts");
    const { HttpError } = await import("../../server/http.ts");
    const app = new Hono();
    app.onError((error, c) => c.json({ error: error.message }, error instanceof HttpError ? error.status : 500));
    app.route("/api", api);
    const reply = await app.request(`http://owning.invalid/api/connections/${connectionId}/contracts/v1/call`, {
      method: "POST",
      headers: {
        "content-type": "application/json", "sec-fetch-site": "same-origin", origin: "http://owning.invalid",
        cookie: "switchboard_session=" + createSession(owner.id),
      },
      body: JSON.stringify({
        operation: "filesystem.files.replace", idempotencyKey: "fixture-replace",
        arguments: { rootId, path: ["target.txt"], data: Buffer.from("after").toString("base64") },
      }),
    });
    const body = await reply.json();
    assert.equal(reply.status, 202, JSON.stringify(body));
    assert.equal(body.status, "uncertain");
    const admission = one("SELECT id, provider_generation, receipt_key FROM folder_publication_admissions WHERE connection_id = ?", connectionId);
    assert.equal(admission.provider_generation, getFence().generation);
    assert.ok(one("SELECT 1 FROM contract_receipts WHERE connection = ? AND key = ?", connectionId, admission.receipt_key));
    // Seed only the owner-change link. Publication, admission, and used key
    // above are created by the actual contract handler.
    run(`INSERT INTO folder_access_changes(id,user_id,connection_id,label,kind,created_at,affected_revision,direct_only)
      VALUES(?,?,?,'Project files','disconnect',0,?,1)`, changeId, owner.id, connectionId, revision);
    run("INSERT INTO folder_access_change_admissions VALUES(?,?)", changeId, admission.id);
    run("DELETE FROM connections WHERE id = ?", connectionId);
    if (process.env.FIXTURE_ABRUPT === "1") {
      const proof = JSON.parse(getFence().worker_process);
      assert.equal(proof.platform, "win32");
      assert.equal(proof.format, 2);
      assert.equal(proof.pid, process.pid);
      const exitWhenRequested = once(process, "message");
      await new Promise((ok, fail) => process.send({ pid: process.pid, generation: admission.provider_generation, key: admission.receipt_key },
        error => error ? fail(error) : ok()));
      assert.equal((await exitWhenRequested)[0], "exit-without-dispose");
      process.exit(91);
    }
    await plugins.stop();
    assert.equal(getFence(), undefined, "native worker must acknowledge retirement");
    result = { generation: admission.provider_generation, key: admission.receipt_key };
  } else {
    const change = one("SELECT user_id FROM folder_access_changes WHERE id = ?", changeId);
    const recovery = await recoverFolderAccessChange(change.user_id, changeId, revision, () => {});
    const fenced = process.env.FIXTURE_EXPECT_PENDING === "1";
    assert.equal(recovery.state, fenced ? "pending" : "confirmed");
    const settlement = one("SELECT state FROM folder_publication_settlements");
    assert.equal(settlement?.state, fenced ? undefined : "completed");
    assert.ok(one("SELECT 1 FROM contract_receipts WHERE connection = ? AND key = ?", connectionId, process.env.FIXTURE_RECEIPT_KEY));
    assert.equal(Boolean(getFence()), true);
    if (fenced) {
      assert.equal(getFence().generation, process.env.FIXTURE_PREVIOUS_GENERATION);
      assert.equal(plugins.service(providerId), undefined);
      assert.equal(one("SELECT count(*) n FROM folder_publication_admissions").n, 1);
    } else {
      assert.notEqual(getFence().generation, process.env.FIXTURE_PREVIOUS_GENERATION);
      assert.equal(one("SELECT count(*) n FROM folder_publication_admissions").n, 0);
    }
    await plugins.stop();
    if (originalProof) {
      run("UPDATE plugin_retirement_fences SET worker_process = ? WHERE plugin_id = ?", originalProof, providerId);
    }
    result = { state: recovery.state };
  }
  db.close();
  await report(result);
}

async function report(result) {
  await new Promise((ok, fail) => process.send({ pid: process.pid, ...result }, error => error ? fail(error) : ok()));
  process.disconnect();
}

async function start(env, phase, expectedExit = 0, onReady) {
  const child = fork(fileURLToPath(import.meta.url), [], {
    env: { ...process.env, ...env, FIXTURE_NATIVE_RECOVERY_PHASE: phase },
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  const exited = once(child, "exit");
  let deadline;
  const timeout = new Promise((_, reject) => {
    deadline = setTimeout(() => reject(Error(`Fixture ${phase} timed out`)), 30000);
  });
  try {
    const result = await Promise.race([
      once(child, "message").then(([value]) => value),
      exited.then(() => { throw Error(`Fixture ${phase} exited before reporting`); }),
      timeout,
    ]);
    assert.equal(result.pid, child.pid);
    if (onReady) await Promise.race([onReady(result, child), timeout]);
    // libuv waits for the original Windows process handle, independently of
    // any PID lookup or later PID reuse.
    assert.deepEqual(await Promise.race([exited, timeout]), [expectedExit, null]);
    return result;
  } finally {
    clearTimeout(deadline);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
}

async function install(dir, provider, binary) {
  const pluginDir = join(dir, "plugins", providerId);
  const native = join(pluginDir, "native");
  await mkdir(join(native, "modules"), { recursive: true });
  await cp(join(provider, "native"), native, { recursive: true });
  await copyFile(join(provider, "package.json"), join(pluginDir, "package.json"));
  await copyFile(binary, join(native, "modules", "fixture.node"));
  const sha256 = createHash("sha256").update(await readFile(binary)).digest("hex");
  await writeFile(join(native, "manifest.json"), JSON.stringify({ protocolVersion: 1, targets: [{
    platform: "win32", arch: process.arch, runtime: "win32", napiVersion: 8, module: "modules/fixture.node", sha256,
  }] }));
  await writeFile(join(pluginDir, "plugin.json"), JSON.stringify({
    id: providerId, name: "Native recovery fixture", version: "1.0.0",
    retirementMustSucceed: true, nativeWorkerThreadsOnly: true,
  }));
  await writeFile(join(pluginDir, "index.js"), `
    import { spawnNativeFolderWorker } from "./native/client.ts";
    import { folderPublicationRecovery } from "./native/publication-recovery.ts";
    import { replaceWindowsFile } from "./native/windows/publication.ts";
    import spec from ${JSON.stringify(new URL("../../server/contracts/filesystem-v1.json", import.meta.url).href)} with { type: "json" };
    const operation = "filesystem.files.replace";
    export default async () => {
      const options = { roots: [process.env.FIXTURE_ROOT], privatePaths: [] };
      const worker = await spawnNativeFolderWorker(options);
      globalThis.fixtureFolderBinding = async () => {
        const draft = "fixture";
        const opened = await worker.invoke("folders.open", { draft });
        const page = await worker.invoke("folders.browse", { draft, location: opened.location });
        const folder = await worker.invoke("folders.browse", { draft, location: page.children[0].location });
        const prepared = await worker.invoke("folders.prepare", { draft, selection: folder.selection, allowWrite: false });
        await worker.invoke("folders.release", { draft, pin: prepared.pin });
        await worker.invoke("folders.closeDraft", { draft });
        return prepared.binding;
      };
      const recovery = folderPublicationRecovery(options);
      return {
        async dispose() { await worker.close(); },
        reconcileFolderPublication: recovery,
        services: [{
          id: ${JSON.stringify(providerId)}, name: "Native fixture",
          authMethods: [{ id: "fixture", name: "Fixture", folderDataPlane: true,
            connect() { throw Error("Fixture uses a seeded binding"); }, authorize() {} }],
          contracts: {
            version: 1,
            available: () => [operation],
            operations: {
              [operation]: {
                category: "filesystem", readOnly: false,
                authorize() {},
                inputSchema: { ...spec.operations[operation].input, definitions: spec.definitions },
                outputSchema: { ...spec.operations[operation].output, definitions: spec.definitions },
                invoke(args, ctx) {
                  return replaceWindowsFile({
                    async invoke(name, input) {
                      const result = await worker.invoke(name, input);
                      if (result === "published") throw Error("fixture dropped completed native reply");
                      return result;
                    }
                  }, ctx, { rootId: args.rootId, revision: ctx.connection.managedFolder.revision,
                    name: args.path[0], bytes: Buffer.from(args.data, "base64") });
                }
              }
            }
          }
        }]
      };
    };
  `);
}

if (mode) {
  await core();
} else {
  assert.equal(process.platform, "win32");
  assert.equal(process.argv.length, 4, "usage: node test/support/windows-native-recovery.mjs <provider checkout> <compiled addon>");
  const provider = resolve(process.argv[2]);
  const binary = resolve(process.argv[3]);
  const sid = execFileSync("whoami.exe", ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" })
    .match(/S-1-(?:\d+-)+\d+/)?.[0];
  assert.ok(sid);
  for (const abrupt of [false, true]) {
    const scratch = await mkdtemp(join(tmpdir(), "installed-native-recovery-"));
    try {
      const data = join(scratch, "data");
      const root = join(scratch, "folder");
      const staging = join(root, ".switchboard-staging");
      const target = join(root, "target.txt");
      await mkdir(staging, { recursive: true });
      await writeFile(target, "before");
      execFileSync("icacls.exe", [staging, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`]);
      execFileSync("icacls.exe", [target, "/inheritance:r", "/grant:r", `*${sid}:F`]);
      await install(data, provider, binary);
      const env = {
        SWITCHBOARD_DATA_DIR: data, SWITCHBOARD_BUILTIN_PLUGINS_DIR: join(scratch, "no-builtins"),
        SWITCHBOARD_WATCH_PLUGINS: "false", SWITCHBOARD_PUBLIC_URL: "http://owning.invalid",
        SWITCHBOARD_SHARED_CONTRACTS: "1", FIXTURE_ROOT: root, FIXTURE_ABRUPT: abrupt ? "1" : "0",
      };
      const recoveryEnv = old => ({
        ...env, FIXTURE_PREVIOUS_GENERATION: old.generation, FIXTURE_RECEIPT_KEY: old.key,
      });
      const old = await start(env, "publish", abrupt ? 91 : 0, abrupt ? async (publishing, child) => {
        await start(recoveryEnv(publishing), "probe-live");
        child.send("exit-without-dispose");
      } : undefined);
      assert.equal(await readFile(target, "utf8"), "after");
      const installed = await stat(target, { bigint: true });
      const evidence = await readdir(staging);
      assert.equal(evidence.length, 1);
      if (abrupt) {
        await start({ ...recoveryEnv(old), FIXTURE_EXPECT_PENDING: "1", FIXTURE_INVALID_PROOF: "1" }, "recover");
      }
      const fresh = await start(recoveryEnv(old), "recover");
      assert.equal(fresh.state, "confirmed");
      const unchanged = await stat(target, { bigint: true });
      assert.equal(unchanged.ino, installed.ino);
      assert.equal(unchanged.ctimeNs, installed.ctimeNs);
      assert.equal(await readFile(target, "utf8"), "after");
      assert.deepEqual(await readdir(staging), evidence);
      console.log(abrupt ? "Windows kernel retirement proof settled the original admission after an abrupt exit" :
        "Windows acknowledged restart settled the real native rename without another effect");
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
}
