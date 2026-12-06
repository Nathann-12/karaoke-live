import asyncio
import os
import tempfile
import unittest
from websockets.asyncio.client import connect
import six_engine as six


class SlowModel:
    def __init__(self):
        self.ready = False
        self.recommended_delay_ms = 5500

    def warm_for_live(self):
        import time
        time.sleep(.2)
        self.ready = True
        self.recommended_delay_ms = 14000

    def release_idle(self):
        pass


class WarmupTest(unittest.IsolatedAsyncioTestCase):
    async def test_server_prepares_model_before_ready_and_reports_final_settings(self):
        with tempfile.TemporaryDirectory() as folder:
            os.environ['KARAOKE_LOG_DIR'] = folder
            model = SlowModel()
            server = asyncio.create_task(six.serve_six(model, port=46246))
            await asyncio.sleep(.1)
            try:
                async with connect('ws://127.0.0.1:46246', origin=six.ORIGIN) as socket:
                    self.assertEqual(await socket.recv(), 'loading:six')
                    self.assertEqual(await socket.recv(), 'ready:six')
                    self.assertTrue(model.ready)
                    self.assertEqual(await socket.recv(), 'delay:14000')
            finally:
                server.cancel()
                try:
                    await server
                except asyncio.CancelledError:
                    pass


if __name__ == '__main__':
    unittest.main()
