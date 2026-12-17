"""Bridge aex control, Portal and host-authorized services over vsock."""
import json
import os
import socket
import subprocess
import threading


def copy_stream(source, dest):
    """Copy one direction until EOF, preserving HTTP half-close semantics."""
    try:
        while data := source.recv(65536):
            dest.sendall(data)
    except OSError:
        pass
    finally:
        try:
            dest.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def bridge(client, server):
    """Keep both sockets open until both streams have finished."""
    with server:
        sender = threading.Thread(target=copy_stream, args=(client, server), daemon=True)
        sender.start()
        copy_stream(server, client)
        sender.join()


def command(client):
    """Run a host command with the supplied guest environment. No provider keys cross this channel."""
    request = json.loads(client.makefile("rb").readline(131072))
    if request["command"] == "true":
        # Receiving this request already proves translated Python is ready.
        client.sendall(b'{"code":0,"out":"","err":""}\n')
        return
    result = subprocess.run(
        request["command"], shell=True, env={**os.environ, **request["env"]},
        stdin=subprocess.DEVNULL, capture_output=True, timeout=30,
    )
    reply = {"code": result.returncode, "out": result.stdout.decode(errors="replace"),
             "err": result.stderr.decode(errors="replace")}
    client.sendall(json.dumps(reply).encode() + b"\n")


def portal(client):
    """Expose only the Portal port to the controller."""
    bridge(client, socket.create_connection(("127.0.0.1", 8082)))


def model(client):
    """Forward the guest's loopback model URL to the host broker."""
    with socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM) as sock:
        sock.connect((2, 3003))
        bridge(client, sock)


def handle(client, handler):
    """Isolate a disconnected caller or a failed health check to one connection."""
    with client:
        try:
            handler(client)
        except (OSError, ValueError, subprocess.TimeoutExpired):
            return


def serve(family, address, handler):
    """Open a fixed endpoint. Only the host can issue control or Portal requests."""
    sock = socket.socket(family, socket.SOCK_STREAM)
    sock.bind(address)
    sock.listen(32)

    def accept():
        """Dispatch each host connection independently of agent traffic."""
        while True:
            client, peer = sock.accept()
            if family == socket.AF_VSOCK and peer[0] != 2:
                client.close()
                continue
            threading.Thread(target=handle, args=(client, handler), daemon=True).start()

    threading.Thread(target=accept, daemon=True).start()


serve(socket.AF_INET, ("127.0.0.1", 8083), model)
serve(socket.AF_VSOCK, (socket.VMADDR_CID_ANY, 3002), portal)
serve(socket.AF_VSOCK, (socket.VMADDR_CID_ANY, 3001), command)
threading.Event().wait()
