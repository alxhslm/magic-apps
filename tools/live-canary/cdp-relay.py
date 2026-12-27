#!/usr/bin/env python3
"""Forwards TCP connections to Chromium's loopback-only DevTools server.

Chromium 156 binds remote debugging to loopback and nothing else; `--remote-debugging-address`
no longer exists. A Docker port publish arrives on the container's bridge interface instead, so
this relay listens there and connects each accepted connection to Chromium on 127.0.0.1. It
carries bytes in both directions and does not read them, so websocket upgrades and the Host
header Chromium echoes into `webSocketDebuggerUrl` pass through unchanged.
"""

import argparse
import asyncio

CHUNK_SIZE = 65536


async def pipe(reader, writer):
    """Copies one direction until it ends, then closes the destination."""
    try:
        while True:
            chunk = await reader.read(CHUNK_SIZE)
            if not chunk:
                break
            writer.write(chunk)
            await writer.drain()
    except OSError:
        pass
    finally:
        try:
            writer.close()
        except OSError:
            pass


async def handle(client_reader, client_writer, upstream_host, upstream_port):
    try:
        upstream_reader, upstream_writer = await asyncio.open_connection(
            upstream_host, upstream_port
        )
    except OSError:
        client_writer.close()
        return
    await asyncio.gather(
        pipe(client_reader, upstream_writer),
        pipe(upstream_reader, client_writer),
    )


async def serve(listen_host, listen_port, upstream_host, upstream_port):
    server = await asyncio.start_server(
        lambda reader, writer: handle(reader, writer, upstream_host, upstream_port),
        listen_host,
        listen_port,
    )
    print(
        f'cdp-relay: listening on {listen_host}:{listen_port} -> {upstream_host}:{upstream_port}',
        flush=True,
    )
    async with server:
        await server.serve_forever()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--listen', default='0.0.0.0')
    parser.add_argument('--listen-port', type=int, default=9223)
    parser.add_argument('--upstream', default='127.0.0.1')
    parser.add_argument('--upstream-port', type=int, default=9222)
    args = parser.parse_args()
    asyncio.run(serve(args.listen, args.listen_port, args.upstream, args.upstream_port))


if __name__ == '__main__':
    main()
