import asyncio, os, tempfile
import numpy as np
from websockets.asyncio.client import connect
import six_engine as six

class FakeModel:
    def separate(self,audio): return np.zeros((6,2,six.MODEL_SAMPLES),np.float32)

async def main():
    with tempfile.TemporaryDirectory() as folder:
        os.environ['KARAOKE_LOG_DIR']=folder
        server=asyncio.create_task(six.serve_six(FakeModel(),port=46243));await asyncio.sleep(.2)
        try:
            async with connect('ws://127.0.0.1:46243',origin=six.ORIGIN,max_size=None) as socket:
                assert await socket.recv()=='ready:six'
                async def read():
                    while True:
                        msg=await socket.recv()
                        if isinstance(msg,str) and msg.startswith('performance:'):
                            assert float(msg.split(':')[1])>=0
                            return
                reader=asyncio.create_task(read())
                audio=np.zeros((2,512),np.float32).tobytes()
                for i in range(six.WINDOW_PACKETS):
                    await socket.send(six.INPUT.pack(i*512,4)+audio)
                    if i%30==29: await asyncio.sleep(.01)
                await asyncio.wait_for(reader,8)
                print('Six-stem performance status reaches client: OK')
        finally:
            server.cancel()
            try: await server
            except asyncio.CancelledError: pass
if __name__=='__main__': asyncio.run(main())
