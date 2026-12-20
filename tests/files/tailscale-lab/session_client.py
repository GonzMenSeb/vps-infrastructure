import socket
import sys
import time

sock = socket.create_connection((sys.argv[1], 9000), timeout=10)
tick = 0
try:
    while True:
        tick += 1
        sock.sendall(("tick %d\n" % tick).encode())
        time.sleep(0.5)
except OSError:
    open("/tmp/broken", "w").write("broken\n")
