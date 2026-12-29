"""Low-priority serial synthetic recovery measurements on Linux."""
from pathlib import Path
import os
import signal
import subprocess
import time
import shutil
import sys

def field(file, key):
    return next(int(line.split()[1]) for line in Path(file).read_text().splitlines() if line.split()[0]==key)

def health():
    return (field('/proc/meminfo','MemAvailable:'),
            int(Path('/sys/class/thermal/thermal_zone0/temp').read_text()),
            shutil.disk_usage('.').free,
            field('/proc/vmstat','pswpin')+field('/proc/vmstat','pswpout'))

def run(n):
    print('start',n,health(),flush=True)
    t=time.monotonic()
    swap=health()[3]
    peak=0
    p=subprocess.Popen(['node','--experimental-transform-types','scripts/bench-account.mjs','--history'],
                       env=dict(os.environ,GF_ROWS=str(n)),start_new_session=True)
    try:
        while p.poll() is None:
            rows=subprocess.check_output(['ps','-eo','pid=,ppid=,rss='],text=True)
            tree={p.pid}
            rows=[list(map(int,row.split())) for row in rows.splitlines()]
            for _ in range(10):
                tree.update(pid for pid,parent,_ in rows if parent in tree)
            peak=max(peak,sum(size for pid,_,size in rows if pid in tree))
            mem,temp,free,sw=health()
            if mem<1048576 or temp>75000 or free<5*2**30 or sw-swap>2048 or time.monotonic()-t>720:
                raise RuntimeError(('resource guard',mem,temp,free,sw-swap))
            swap=sw
            time.sleep(2)
        if p.returncode:
            raise RuntimeError(p.returncode)
    finally:
        if p.poll() is None:
            os.killpg(p.pid,signal.SIGTERM)
            p.wait(timeout=10)
        print('end',n,'max sampled RSS KiB',peak,health(),flush=True)

for size in map(int,sys.argv[1:]):
    m,c,f,_=health()
    if m<1900000 or c>73000 or f<6*2**30:
        sys.exit('BLOCKED before next size')
    run(size)
