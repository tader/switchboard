#!/usr/bin/env python3
"""Build a self-contained ustar runtime; run after npm ci and web build.
Node must be an official verified Node 24 binary for the target architecture.
"""
import argparse, hashlib, json, os, pathlib, shutil, subprocess, tarfile, tempfile
p = argparse.ArgumentParser()
p.add_argument('--node', required=True); p.add_argument('--arch', choices=['arm64', 'x64'], required=True)
p.add_argument('--platform', choices=['darwin', 'win32'], default='darwin')
p.add_argument('--revision', required=True); p.add_argument('--output', required=True)
a = p.parse_args()
if len(a.revision) != 40 or any(c not in '0123456789abcdef' for c in a.revision): raise SystemExit('Invalid revision')
root = pathlib.Path(__file__).resolve().parent.parent
out = pathlib.Path(a.output).resolve(); out.mkdir(parents=True, exist_ok=True)
version = json.loads((root / 'package.json').read_text())['version']
with tempfile.TemporaryDirectory(prefix='switchboard-runtime-') as tmp:
    stage = pathlib.Path(tmp) / 'runtime'; stage.mkdir()
    for name in ['server', 'plugins', 'docs', 'updater', 'shared']:
        ignore = shutil.ignore_patterns("native-sweep.node") if name == "updater" else None
        shutil.copytree(root / name, stage / name, symlinks=False, ignore=ignore)
    if a.platform == 'win32':
        for addon in ['preview_store.node', 'retention_sweep.node']:
            adapter = pathlib.Path('native/activity-preview-store/build/Release') / addon
            if not (root / adapter).is_file(): raise SystemExit(f'Build {addon} on the matching runner first')
            target = stage / adapter
            target.parent.mkdir(parents=True, exist_ok=True); shutil.copy2(root / adapter, target)
    if a.platform == 'darwin':
        headers = pathlib.Path(a.node).resolve().parent.parent / 'include/node'
        subprocess.run(['clang', '-bundle', '-undefined', 'dynamic_lookup', '-O2', '-Wall', '-Wextra',
                        '-arch', 'x86_64' if a.arch == 'x64' else 'arm64', '-mmacosx-version-min=14.0',
                        '-I', str(headers), str(root / 'native/retention-sweep/sweep.c'),
                        '-o', str(stage / 'updater/native-sweep.node')], check=True)
    shutil.copytree(root / 'web/dist', stage / 'web/dist')
    for name in ['package.json', 'package-lock.json']:
        shutil.copy2(root / name, stage / name)
    subprocess.run([shutil.which('npm.cmd' if os.name == 'nt' else 'npm'), 'ci', '--omit=dev', '--ignore-scripts'], cwd=stage, check=True, stdout=subprocess.DEVNULL)
    # CLI entry-point links are unnecessary: end-user releases never run npm/builds.
    for link in list((stage / 'node_modules').rglob('*')):
        if link.is_symlink(): link.unlink()
    (stage / 'bin').mkdir(); shutil.copy2(a.node, stage / ('bin/node.exe' if a.platform == 'win32' else 'bin/node')); os.chmod(stage / ('bin/node.exe' if a.platform == 'win32' else 'bin/node'), 0o755)
    license_dir = stage / 'licenses'; license_dir.mkdir()
    for name in ['LICENSE', 'LICENSE.md']:
        if (root / name).exists(): shutil.copy2(root / name, license_dir / 'Switchboard-LICENSE')
    node_license = pathlib.Path(a.node).resolve().parent / 'LICENSE' if a.platform == 'win32' else pathlib.Path(a.node).resolve().parent.parent / 'LICENSE'
    if not node_license.exists(): raise SystemExit('Node distribution LICENSE is required')
    shutil.copy2(node_license, license_dir / 'Node-LICENSE')
    preview_capability = {'activityPreviewStore': 1}
    (stage / 'build-info.json').write_text(json.dumps({'version': version, 'revision': a.revision, 'protocol': 1, 'platform': a.platform, 'arch': a.arch, **preview_capability}))
    node = str(stage / ('bin/node.exe' if a.platform == 'win32' else 'bin/node'))
    subprocess.run([node, '-e', "const b = require('./build-info.json'); if (b.platform !== process.platform || b.arch !== process.arch) throw Error('Wrong runtime target')"], cwd=stage, check=True)
    subprocess.run([node, 'server/plugins/sandbox/check-runtime.ts'], cwd=stage, check=True)
    # Exercise the staged runtime and its production dependencies in isolation.
    # This directory is removed before the release archive is assembled.
    with tempfile.TemporaryDirectory(dir=stage, prefix='probe-') as probe:
        tests = []
        for feature in ['isolation', 'permissions', 'host-api', 'resources']:
            filename = f'plugin-{feature}.test.ts'
            shutil.copy2(root / 'test' / filename, pathlib.Path(probe) / filename)
            tests.append(str(pathlib.Path(probe).relative_to(stage) / filename))
        subprocess.run([node, '--test', '--test-concurrency=1', '--test-timeout=60000', *tests],
                       cwd=stage, check=True, env={**os.environ, 'SWITCHBOARD_DATA_DIR': str(pathlib.Path(tmp) / 'probe-data')})
    # Actual independent dependency-resolution/startup check on the matching runner.
    subprocess.run([str(stage / ('bin/node.exe' if a.platform == 'win32' else 'bin/node')), '--input-type=module', '-e', "await import('./updater/engine.ts');await import('hono');console.log('Independent runtime imports passed')"], cwd=stage, check=True)
    if a.platform == 'darwin':
        subprocess.run([str(stage / 'bin/node'), '--input-type=module', '-e',
                        "if ((await import('./updater/native-retention.ts')).nativeRetentionVersion !== 3) process.exit(1)"],
                       cwd=stage, check=True)
    if a.platform == 'win32':
        subprocess.run([str(stage / 'bin/node.exe'), '--input-type=module', '-e',
                        "if (!(await import('./updater/retention-sweep.ts')).desktopSweep?.childIdentity) process.exit(1)"],
                       cwd=stage, check=True)
        # Exercise the packaged binary, not the build-tree copy, before advertising readiness.
        subprocess.run([str(stage / 'bin/node.exe'), '--input-type=module', '-e', "const {createRequire}=await import('node:module');createRequire(import.meta.url)('./native/activity-preview-store/build/Release/preview_store.node');console.log('Packaged preview adapter loaded')"], cwd=stage, check=True)
    archive = out / f'switchboard-runtime-{a.platform}-{a.arch}.tar.gz'
    with tarfile.open(archive, 'w:gz', format=tarfile.USTAR_FORMAT) as tar:
        for child in sorted(stage.iterdir()): tar.add(child, arcname=child.name, recursive=True)
    manifest = {'origin': 'tader/switchboard', 'version': version, 'revision': a.revision, 'protocol': 1, 'platform': a.platform, 'arch': a.arch, 'archive': archive.name, 'sha256': hashlib.sha256(archive.read_bytes()).hexdigest(), **preview_capability}
    (out / f'runtime-{a.platform}-{a.arch}.json').write_text(json.dumps(manifest, indent=2) + '\n')
    print(archive)
