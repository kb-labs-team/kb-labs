"""HTTP server that closes its client and upstream sockets during fixture teardown."""
import socket
import threading
from http.server import ThreadingHTTPServer


def _shutdown(sock):
    try:
        sock.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass
    try:
        sock.close()
    except OSError:
        pass


class ManagedProxyServer(ThreadingHTTPServer):
    daemon_threads = False
    block_on_close = True

    def __init__(self, *args, **kwargs):
        self._guard = threading.Lock()
        self._closing = False
        self._clients = set()
        self._upstreams = set()
        super().__init__(*args, **kwargs)

    def get_request(self):
        client, address = super().get_request()
        with self._guard:
            self._clients.add(client)
        return client, address

    def shutdown_request(self, request):
        try:
            super().shutdown_request(request)
        finally:
            with self._guard:
                self._clients.discard(request)

    def track_upstream(self, connection):
        with self._guard:
            if self._closing:
                connection.close()
                raise OSError("proxy is closing")
            self._upstreams.add(connection)

    def connect_upstream(self, connection):
        # getresponse() may detach connection.sock while its response still reads
        # from that socket. Keep the actual socket until the response is consumed.
        connection.connect()
        sock = connection.sock
        if sock is None:
            connection.close()
            raise OSError("upstream socket is unavailable")
        try:
            self.track_upstream(sock)
        except OSError:
            _shutdown(sock)
            connection.close()
            raise
        return sock

    def release_upstream(self, connection):
        with self._guard:
            self._upstreams.discard(connection)

    def close_connections(self):
        with self._guard:
            self._closing = True
            clients = tuple(self._clients)
            upstreams = tuple(self._upstreams)
        for client in clients:
            _shutdown(client)
        for connection in upstreams:
            sock = getattr(connection, "sock", connection)
            if sock is not None:
                _shutdown(sock)
            if hasattr(connection, "close"):
                connection.close()
