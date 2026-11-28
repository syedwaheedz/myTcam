#!/usr/bin/env python3
"""Build the webOS .ipk without the LG SDK (pure Python stdlib).

    python3 tools/build-ipk.py            -> dist/com.mytcam.app_<version>_all.ipk

Equivalent with the official CLI:  ares-package webos webos/service -o dist
"""
import io, json, os, tarfile, time, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP_DIR = os.path.join(ROOT, 'webos')
SVC_DIR = os.path.join(APP_DIR, 'service')
DIST = os.path.join(ROOT, 'dist')

app = json.load(open(os.path.join(APP_DIR, 'appinfo.json')))
svc = json.load(open(os.path.join(SVC_DIR, 'services.json')))
APP_ID, VERSION = app['id'], app['version']
SVC_ID = svc['id']
assert SVC_ID.startswith(APP_ID + '.'), 'service id must start with the app id'

NOW = int(time.time())


def add_bytes(tar, name, data, mode=0o644):
    ti = tarfile.TarInfo(name)
    ti.size = len(data)
    ti.mtime = NOW
    ti.mode = mode
    ti.uid = ti.gid = 0
    ti.uname = ti.gname = 'root'
    tar.addfile(ti, io.BytesIO(data))


def add_dir(tar, name):
    ti = tarfile.TarInfo(name)
    ti.type = tarfile.DIRTYPE
    ti.mode = 0o755
    ti.mtime = NOW
    ti.uname = ti.gname = 'root'
    tar.addfile(ti)


def add_tree(tar, src, dest, skip_dirs=()):
    total = 0
    for base, dirs, files in os.walk(src):
        rel = os.path.relpath(base, src)
        if rel != '.' and rel.split(os.sep)[0] in skip_dirs:
            dirs[:] = []
            continue
        dirs[:] = sorted(d for d in dirs if not d.startswith('.') and d != 'node_modules')
        target = dest if rel == '.' else dest + '/' + rel.replace(os.sep, '/')
        add_dir(tar, target)
        for f in sorted(files):
            if f.startswith('.'):
                continue
            data = open(os.path.join(base, f), 'rb').read()
            add_bytes(tar, target + '/' + f, data)
            total += len(data)
    return total


def build():
    data_buf = io.BytesIO()
    with tarfile.open(fileobj=data_buf, mode='w:gz', format=tarfile.GNU_FORMAT) as tar:
        for d in ['.', './usr', './usr/palm', './usr/palm/applications', './usr/palm/services', './usr/palm/packages']:
            add_dir(tar, d)
        size = add_tree(tar, APP_DIR, './usr/palm/applications/' + APP_ID, skip_dirs=('service',))
        size += add_tree(tar, SVC_DIR, './usr/palm/services/' + SVC_ID)
        pkg = {
            'app': APP_ID, 'id': APP_ID, 'loc_name': app.get('title', APP_ID),
            'package_format_version': 2, 'vendor': app.get('vendor', ''),
            'version': VERSION, 'services': [SVC_ID]
        }
        add_dir(tar, './usr/palm/packages/' + APP_ID)
        pj = json.dumps(pkg, indent=2).encode()
        add_bytes(tar, './usr/palm/packages/' + APP_ID + '/packageinfo.json', pj)
        size += len(pj)

    control = (
        'Package: %s\nVersion: %s\nSection: misc\nPriority: optional\nArchitecture: all\n'
        'Installed-Size: %d\nMaintainer: %s\nDescription: %s\n'
        'webOS-Package-Format-Version: 2\nwebOS-Packager-Version: 2.0.0\n'
    ) % (APP_ID, VERSION, size, app.get('vendor', 'myT'), 'CP Plus / Dahua CCTV viewer for webOS')
    ctl_buf = io.BytesIO()
    with tarfile.open(fileobj=ctl_buf, mode='w:gz', format=tarfile.GNU_FORMAT) as tar:
        add_dir(tar, '.')
        add_bytes(tar, './control', control.encode())

    members = [('debian-binary', b'2.0\n'), ('control.tar.gz', ctl_buf.getvalue()), ('data.tar.gz', data_buf.getvalue())]
    out = io.BytesIO()
    out.write(b'!<arch>\n')
    for name, data in members:
        hdr = '%-16s%-12d%-6d%-6d%-8s%-10d`\n' % (name, NOW, 0, 0, '100644', len(data))
        assert len(hdr) == 60
        out.write(hdr.encode())
        out.write(data)
        if len(data) % 2:
            out.write(b'\n')
    os.makedirs(DIST, exist_ok=True)
    path = os.path.join(DIST, '%s_%s_all.ipk' % (APP_ID, VERSION))
    open(path, 'wb').write(out.getvalue())
    return path


if __name__ == '__main__':
    p = build()
    print('built', os.path.relpath(p, ROOT), os.path.getsize(p), 'bytes')
