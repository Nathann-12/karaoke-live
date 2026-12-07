"""An inference failure must close the stream and allow the next connection."""
import asyncio
import contextlib
import os
import tempfile

import numpy as np
from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosedError

import hd_engine as hd
import six_engine as six


class BrokenModel:
    def separate(self, audio):
        raise RuntimeError('simulated inference failure')


async def check_reconnect(server_fn, protocol, label, port):
    server = asyncio.create_task(server_fn(BrokenModel(), port=port))
    try:
        await asyncio.sleep(0.2)
        url = f'ws://127.0.0.1:{port}'
        async with connect(url, origin=protocol.ORIGIN) as client:
            assert await client.recv() == label
            audio = np.zeros((2, protocol.PACKET_FRAMES), np.float32).tobytes()
            for i in range(protocol.WINDOW_PACKETS):
                await client.send(protocol.INPUT.pack(i * protocol.PACKET_FRAMES, 4) + audio)
            try:
                async with asyncio.timeout(5):
                    while True:
                        await client.recv()
            except ConnectionClosedError as error:
                assert error.rcvd.code == 1011, error
        async with connect(url, origin=hd.STORE_ORIGIN) as client:
            assert await asyncio.wait_for(client.recv(), 2) == label
    finally:
        server.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await server


async def main():
    with tempfile.TemporaryDirectory() as folder:
        os.environ['KARAOKE_LOG_DIR'] = folder
        await check_reconnect(hd.serve_audio, hd, 'ready:hd', 46250)
        await check_reconnect(six.serve_six, six, 'ready:six', 46251)
    print('HD and six-stem servers reconnect after a failed inference')


if __name__ == '__main__':
    asyncio.run(main())
