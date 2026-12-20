import socket
import sys
import time

sock = None
for _ in range(60):
    try:
        sock = socket.create_connection((sys.argv[1], 9000), timeout=2)
        break
    except OSError:
        time.sleep(1)
if sock is None:
    open("/tmp/broken", "w").write("never connected\n")
    sys.exit(1)
sock.settimeout(10)
tick = 0
try:
    while True:
        tick += 1
        sock.sendall(("tick %d\n" % tick).encode())
        time.sleep(0.5)
except OSError:
    open("/tmp/broken", "w").write("broken\n")
