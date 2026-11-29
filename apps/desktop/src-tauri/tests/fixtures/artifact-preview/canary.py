from socketserver import TCPServer, BaseRequestHandler

class Connection(BaseRequestHandler):
    def handle(self):
        self.request.settimeout(0.5)
        print("TCP connection", flush=True)
        try:
            data = self.request.recv(4096)
            print(data.split(b"\r\n")[0].decode("ascii", "replace"), flush=True)
            self.request.sendall(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
        except TimeoutError:
            print("no HTTP request", flush=True)

with TCPServer(("127.0.0.1", 49387), Connection) as server:
    print("listening", flush=True)
    server.serve_forever()
