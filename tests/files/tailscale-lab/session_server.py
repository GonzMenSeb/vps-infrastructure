import socket

server = socket.socket()
server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
server.bind(("0.0.0.0", 9000))
server.listen(1)
conn, _ = server.accept()
with open("/tmp/recv.txt", "a", buffering=1) as out:
    for line in conn.makefile():
        out.write(line)
