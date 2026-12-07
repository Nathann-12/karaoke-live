"""Check that a burst of delayed packets still produces continuous separated audio."""
import asyncio, struct
import numpy as np
from websockets.asyncio.client import connect
import hd_engine as hd

class FakeModel:
    def separate(self, audio):
        return audio * .25

async def main():
    port = 46249
    server = asyncio.create_task(hd.serve_audio(FakeModel(), port=port))
    await asyncio.sleep(.2)
    try:
        async with connect(f'ws://127.0.0.1:{port}', origin=hd.ORIGIN, max_size=None) as sock:
            assert await sock.recv() == 'ready:hd'
            audio = np.ones((2, hd.PACKET_FRAMES), np.float32).tobytes()
            outputs=[]
            async def receive():
                while len(outputs) < 2 * hd.STEP_PACKETS:
                    msg = await sock.recv()
                    if msg:
                        frame=struct.unpack_from('<i',msg)[0]
                        data=np.frombuffer(msg, dtype='<f4', offset=4).reshape(4,2,hd.PACKET_FRAMES)
                        assert np.all(data[2] == .25)
                        outputs.append(frame)
            receiver = asyncio.create_task(receive())
            for i in range(hd.WINDOW_PACKETS + hd.STEP_PACKETS):
                await sock.send(hd.INPUT.pack(i*hd.PACKET_FRAMES,4)+audio)
                if i % 30 == 29: await asyncio.sleep(.02)
            await asyncio.wait_for(receiver, 10)
            assert all(b-a==hd.PACKET_FRAMES for a,b in zip(outputs,outputs[1:]))
            print(f'Burst delivery: {len(outputs)} contiguous processed packets')
    finally:
        server.cancel()
        try: await server
        except asyncio.CancelledError: pass

if __name__=='__main__': asyncio.run(main())
