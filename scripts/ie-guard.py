"""Run one finite private FLAC endurance campaign in an isolated process group."""
import os
import pathlib
import shutil
import signal
import subprocess
import time

def health():
    mem = int(pathlib.Path('/proc/meminfo').read_text().split('MemAvailable:')[1].split()[0])
    temp = int(pathlib.Path('/sys/class/thermal/thermal_zone0/temp').read_text())
    swap = sum(int(x.split()[1]) for x in pathlib.Path('/proc/vmstat').read_text().splitlines() if x.startswith('pswp'))
    if mem < 1048576 or temp >= 75000 or shutil.disk_usage('.').free < 5 * 2**30:
        raise RuntimeError(('resource guard', mem, temp))
    return swap

swap = health()
start = previous = time.monotonic()
env = dict(os.environ,GF_IE='1',GF_PRIVATE='1',GF_MEASURE='1',GF_SECONDS='3600')
for test in ('GF_SCENARIO','GF_DAY','GF_LIBRARY'):
    env.pop(test,None)
child = subprocess.Popen(['node','scripts/night.mjs','audio'], env=env, start_new_session=True)
try:
    while child.poll() is None:
        try:
            child.wait(timeout=2)
        except subprocess.TimeoutExpired:
            now = time.monotonic()
            value = health()
            if now-start > 4050 or (value-swap)/(now-previous) > 256:
                raise RuntimeError(('deadline or swap guard', now-start, value-swap, now-previous))
            previous,swap = now,value
finally:
    if child.poll() is None:
        os.killpg(child.pid,signal.SIGTERM)
        child.wait(timeout=15)
raise SystemExit(child.returncode)
