"""Real-time six-stem timing test from a local reference excerpt, no speakers."""
import asyncio, os, struct, subprocess, tempfile, time
from pathlib import Path
import numpy as np
from websockets.asyncio.client import connect
import six_engine as six

async def main():
    os.environ['KARAOKE_LOG_DIR']=tempfile.mkdtemp(prefix='karaoke-six-test-logs-')
    source=Path(os.environ.get('KARAOKE_MUSDB_SAMPLE') or Path(tempfile.gettempdir())/'karaoke-musdb-benchmark'/'sample.stem.mp4')
    raw=subprocess.check_output(['ffmpeg','-v','error','-i',str(source),'-map','0:a:0','-t','7',
                                 '-ar','44100','-ac','2','-f','f32le','-'])
    audio=np.frombuffer(raw,np.float32).reshape(-1,2).T.copy()
    model=six.SixModel(six.prepare_model())
    server=asyncio.create_task(six.serve_six(model,port=46240)); await asyncio.sleep(.2)
    frames=[]; times=[]
    try:
        async with connect('ws://127.0.0.1:46240',origin=six.ORIGIN,max_size=None) as sock:
            assert await asyncio.wait_for(sock.recv(), 5)=='loading:six'
            assert await asyncio.wait_for(sock.recv(), 120)=='ready:six'
            delay = int((await sock.recv()).removeprefix('delay:'))
            await sock.recv()  # inference deadline
            started=time.perf_counter()
            async def receive():
                async for msg in sock:
                    if isinstance(msg,bytes) and msg:
                        frames.append(struct.unpack_from('<i',msg)[0]); times.append(time.perf_counter()-started)
                        assert len(msg)==4+6*2*512*4
            reader=asyncio.create_task(receive())
            total=int(18*44100)//512
            for i in range(total):
                frame=i*512
                await asyncio.sleep(max(0,started+frame/44100-time.perf_counter()))
                idx=np.arange(frame,frame+512)%audio.shape[1]
                block=np.ascontiguousarray(audio[:,idx])
                await sock.send(six.INPUT.pack(frame,4)+block.tobytes())
            await asyncio.sleep(2)
            reader.cancel()
            try: await reader
            except asyncio.CancelledError: pass
    finally:
        server.cancel()
        try: await server
        except asyncio.CancelledError: pass
    assert len(frames)>=2*model.step_packets,len(frames)
    assert all(b-a==512 for a,b in zip(frames,frames[1:])), 'Missing packets'
    margin=min(frame/44100+delay/1000-arrival for frame,arrival in zip(frames,times))
    print(f'Processed {len(frames)} consecutive packets; minimum playback margin {margin:.2f} s')
    assert margin>0,'Deadline missed'

if __name__=='__main__': asyncio.run(main())
