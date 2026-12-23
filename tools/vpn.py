#!/usr/bin/python3 -I
"""Root-owned entry point. Never accept a path, command or config body."""
import fcntl
import json
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import sys

CONFIG = Path('/etc/wireguard')
NAME = re.compile(r'[a-zA-Z0-9_][a-zA-Z0-9_=+.-]{0,14}')
ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'HOME': '/root', 'LC_ALL': 'C'}


def trusted(path, kind):
    info = path.lstat()
    return kind(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022


def profiles():
    if not trusted(CONFIG, stat.S_ISDIR):
        raise PermissionError
    return sorted(p.stem for p in CONFIG.glob('*.conf')
                  if NAME.fullmatch(p.stem) and trusted(p, stat.S_ISREG))


def active():
    return set(subprocess.check_output(
        ['/usr/bin/wg', 'show', 'interfaces'], env=ENV, timeout=5,
        stderr=subprocess.DEVNULL, text=True).split())


def quick(action, name):
    with subprocess.Popen(['/usr/bin/wg-quick', action, str(CONFIG / (name + '.conf'))],
                          env=ENV, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL, start_new_session=True) as proc:
        try:
            return proc.wait(timeout=40) == 0
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            return False


def switch(args, names):
    if args == ['list']:
        return ''
    if len(args) != 2 or args[0] not in ('on', 'off') or args[1] not in names:
        return '线路不可用'
    action, target = args
    before = active()
    if action == 'off':
        if target not in before:
            return ''
        ok = quick('down', target)
        return '' if target not in active() and ok else '关闭异常，请检查网络'
    if before == {target}:
        return ''
    if len(before) > 1 or before.difference(names):
        return '有其他 WireGuard 接口，请先检查'
    old = next(iter(before), None)
    if old:
        ok = quick('down', old)
        if active():
            return '原线路未关闭，已停止切换'
        if not ok:
            return restore(old)
    ok = quick('up', target)
    after = active()
    if ok and after == {target}:
        return ''
    if target in after:
        quick('down', target)
    if active():
        return '接口状态异常，请检查网络'
    return restore(old) if old else '开启失败'


def restore(old):
    ok = quick('up', old)
    if active() == {old} and ok:
        return '切换失败，已恢复原接口'
    return '恢复失败，请手动检查网络'


def main(args):
    os.chdir('/')
    os.umask(0o077)
    with open('/run/rin-shade-vpn.lock', 'a', encoding='ascii') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        names = profiles()
        error = switch(args, names)
        current = sorted(active().intersection(names))
        if len(current) > 1:
            error = '多个接口已开启，请逐一关闭'
        print(json.dumps(dict(names=names, current=current[0] if current else None, error=error)))


if __name__ == '__main__':
    if os.geteuid() != 0:
        sys.exit(1)
    try:
        main(sys.argv[1:])
    except (OSError, subprocess.SubprocessError):
        sys.exit(1)
