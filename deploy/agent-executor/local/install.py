#!/usr/bin/env python3
"""Install current-user macOS executor and rewire the existing console, without sudo."""
import argparse
import datetime
import os
from pathlib import Path
import plistlib
import secrets
import hashlib
import shutil
import subprocess
import sys
import time

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--data-dir', default=str(Path.home() / '.voxloom'))
parser.add_argument('--binary', default=str(Path(__file__).resolve().parents[3] / 'dist/voxloom'))
parser.add_argument('--dry-run', action='store_true')
args = parser.parse_args()
if sys.platform != 'darwin' or os.getuid() == 0:
    parser.error('Run as your ordinary macOS login user, without sudo.')
root = Path(args.data_dir).expanduser().resolve()
binary = Path(args.binary).expanduser().resolve()
if not binary.is_file() or not os.access(binary, os.X_OK):
    parser.error('Build the executable first (bun run compile).')
agent_dir = Path.home() / 'Library/LaunchAgents'
console_path = agent_dir / 'com.voxloom.console.plist'
if not console_path.is_file():
    parser.error('The console LaunchAgent must already be installed.')
with console_path.open('rb') as file:
    console = plistlib.load(file)
executor_root = root / 'local-executor'
link_dir = root / 'control/local-link'
secret_path = root / 'control/local-executor-secret'
if len(os.fsencode(str(link_dir / 'executor.sock'))) >= 104:
    parser.error('Data directory is too long for a macOS Unix socket.')
environment = dict(console.get('EnvironmentVariables', {}))
environment.pop('VOXLOOM_EXECUTOR_LINK_GROUP', None)
environment.update(VOXLOOM_EXECUTOR_MODE='local', VOXLOOM_EXECUTOR_LINK_DIR=str(link_dir),
                   VOXLOOM_EXECUTOR_LINK_GROUP_GID=str(os.getgid()),
                   VOXLOOM_EXECUTOR_SECRET_FILE=str(secret_path))
# Local self-use can pin installed native CLIs without copying personal login files.
native_copies = []
for prefix, command in (('A1', 'a1'), ('GH', 'gh')):
    key = 'VOXLOOM_' + prefix + '_BINARY'
    if key not in environment:
        found = shutil.which(command)
        if found:
            cli = Path(found).resolve()
            snapshot = root / 'local-tools' / command / command
            native_copies.append((cli, snapshot))
            environment[key] = str(snapshot)
            environment['VOXLOOM_' + prefix + '_SHA256'] = hashlib.sha256(cli.read_bytes()).hexdigest()
console['EnvironmentVariables'] = environment
executor_environment = {key: value for key, value in environment.items()
                        if key in ('PATH', 'VOXLOOM_CODING_EXECUTOR', 'VOXLOOM_DWS_BINARY', 'VOXLOOM_DWS_SHA256')}
executor_environment.update(HOME=str(Path.home()), VOXLOOM_EXECUTOR_MODE='local', VOXLOOM_CODING_EXECUTOR='runtime')
logs = Path.home() / 'Library/Logs/voxloom'
label = 'com.voxloom.local-executor'
executor_environment.update(VOXLOOM_LAUNCHD_STDOUT=str(logs / 'local-executor.out.log'),
                            VOXLOOM_LAUNCHD_STDERR=str(logs / 'local-executor.err.log'))
executor_path = agent_dir / (label + '.plist')
executor = dict(Label=label, ProgramArguments=[str(binary), 'agent-executor', '--data-dir', str(executor_root),
                 '--link', str(link_dir / 'executor.sock'), '--secret-file', str(secret_path)],
                EnvironmentVariables=executor_environment, WorkingDirectory=str(Path.home()),
                RunAtLoad=True, KeepAlive=True, ThrottleInterval=3,
                StandardOutPath=str(logs / 'local-executor.out.log'),
                StandardErrorPath=str(logs / 'local-executor.err.log'))
print('Local self-use: current-user Console + separate current-user executor; no OS user boundary.')
print('Executor data:', executor_root)
print('Link:', link_dir / 'executor.sock')
if args.dry_run:
    print('Dry run: no files or services changed.')
    sys.exit(0)
for source, target in native_copies:
    parent = target.parent
    parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if parent.is_symlink() or parent.stat().st_uid != os.getuid() or target.is_symlink():
        parser.error('Native CLI snapshot must be owned by the login user, without symlinks.')
    temp = target.with_name(target.name + '.install-tmp')
    shutil.copyfile(source, temp)
    temp.chmod(0o700)
    temp.replace(target)
for directory in (executor_root, link_dir, logs):
    directory.mkdir(parents=True, exist_ok=True)
    if directory.is_symlink() or directory.stat().st_uid != os.getuid():
        parser.error('Directories must belong to the login user and not be symlinks.')
    if directory != logs:
        directory.chmod(0o750 if directory == link_dir else 0o700)
os.chown(link_dir, -1, os.getgid())
if secret_path.is_symlink():
    parser.error('Secret must not be a symlink.')
if not secret_path.exists():
    fd = os.open(secret_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w') as file:
        file.write(secrets.token_hex(32) + '\n')
elif not secret_path.is_file() or secret_path.stat().st_uid != os.getuid():
    parser.error('Secret must be a regular file owned by the login user.')
secret_path.chmod(0o600)
stamp = datetime.datetime.now().strftime('%Y%m%d%H%M%S')
backup = console_path.with_name(console_path.name + '.bak.local.' + stamp)
backup.write_bytes(console_path.read_bytes())
for path, document in ((console_path, console), (executor_path, executor)):
    temp = path.with_suffix('.plist.local-tmp')
    with temp.open('wb') as file:
        plistlib.dump(document, file)
    temp.chmod(0o600)
    temp.replace(path)
domain = 'gui/' + str(os.getuid())
for service in (label, console['Label']):
    subprocess.run(['launchctl', 'bootout', domain + '/' + service], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
for path in (console_path, executor_path):
    # launchd can finish bootout asynchronously; allow it to release the old registration.
    for attempt in range(6):
        result = subprocess.run(['launchctl', 'bootstrap', domain, str(path)], capture_output=True, text=True)
        if result.returncode == 0:
            break
        if attempt == 5:
            sys.exit('Could not start ' + str(path) + ': ' + result.stderr.strip())
        time.sleep(1)
print('Started. Console backup:', backup)
print('The old system executor remains installed; this console now uses the local connection.')
