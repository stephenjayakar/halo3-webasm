#!/usr/bin/env python3
"""Exercise the private room service lifetime without touching a running server."""

import socket
from pathlib import Path
from tempfile import TemporaryDirectory

from serve import Halo3Handler, Halo3Server


def check_port(port):
    with socket.create_connection(("127.0.0.1", port), 3) as client:
        client.sendall(b"GET / HTTP/1.0\r\n\r\n")
        assert b" 404 " in client.recv(256)


def main():
    with TemporaryDirectory() as temp, Halo3Server(("127.0.0.1", 0), Halo3Handler) as server:
        marker = Path(temp) / "revision"
        marker.write_bytes(b"first")
        server.room_files += (marker,)
        assert server.rooms is None
        with server.room_endpoint() as first:
            child = server.rooms
            check_port(first)
            marker.write_bytes(b"updated")
            # A guest joining an active room must get the original instance.
            with server.room_endpoint() as joined:
                assert joined == first and server.rooms is child
                check_port(joined)
            assert server.room_users == 1
            assert child.poll() is None
        assert server.room_users == 0
        with server.room_endpoint() as second:
            assert child.poll() == 0 and server.rooms is not child
            current = server.rooms
            check_port(second)
        # An empty server need not restart on every connection.
        with server.room_endpoint() as same:
            assert same == second and server.rooms is current
        # Exercise failure cleanup before the next room opens.
        try:
            with server.room_endpoint():
                raise ConnectionAbortedError()
        except ConnectionAbortedError:
            assert server.room_users == 0
        marker.write_bytes(b"third")
        with server.room_endpoint() as third:
            assert current.poll() == 0 and server.rooms is not current
            last = server.rooms
            check_port(third)
    assert last.poll() == 0
    print("PASS active room preserved, idle revision reloaded, failed handshake released, clean exit")


if __name__ == "__main__":
    main()
