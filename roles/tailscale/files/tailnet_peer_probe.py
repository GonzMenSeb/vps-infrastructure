import socket
import sys

host, port, timeout = sys.argv[1], int(sys.argv[2]), float(sys.argv[3])
try:
    infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
except socket.gaierror:
    print("resolve_failed")
    sys.exit(1)
for family, kind, proto, _, address in infos:
    sock = socket.socket(family, kind, proto)
    sock.settimeout(timeout)
    try:
        sock.connect(address)
    except OSError:
        continue
    finally:
        sock.close()
    print("ok")
    sys.exit(0)
print("unreachable")
sys.exit(1)
