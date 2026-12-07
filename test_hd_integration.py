"""Exercise real streaming timing using a local MUSDB excerpt, without audio devices."""
import asyncio, os, struct, subprocess, tempfile, time
from pathlib import Path
import numpy as np
from websockets.asyncio.client import connect
import hd_engine as hd

async def main():
    port = 46248
    model = hd.MDX(hd.prepare_model())
    await asyncio.to_thread(model.separate, np.zeros((2, hd.WINDOW_PACKETS*hd.PACKET_FRAMES), np.float32))
    server = asyncio.create_task(hd.serve_audio(model, port=port))
    await asyncio.sleep(.3)
    source = Path(os.environ.get('KARAOKE_MUSDB_SAMPLE') or Path(tempfile.gettempdir())/'karaoke-musdb-benchmark'/'sample.stem.mp4')
    raw = subprocess.check_output(['ffmpeg','-v','error','-i',str(source),'-map','0:a:0','-t','6',
                                   '-ar','44100','-ac','2','-f','f32le','-'])
    samples = np.frombuffer(raw, np.float32).reshape(-1, 2).T
    results=[]
    try:
        async with connect(f'ws://127.0.0.1:{port}', origin=hd.ORIGIN, max_size=None) as sock:
            assert await sock.recv() == 'ready:hd'
            t0 = time.perf_counter()
            async def receive():
                async for msg in sock:
                    if isinstance(msg, bytes) and msg:
                        frame = struct.unpack_from('<i',msg)[0]
                        results.append((frame, time.perf_counter()-t0, len(msg)))
            reader = asyncio.create_task(receive())
            for frame in range(0,samples.shape[1]-hd.PACKET_FRAMES,hd.PACKET_FRAMES):
                await asyncio.sleep(max(0,t0+frame/44100-time.perf_counter()))
                audio=np.ascontiguousarray(samples[:,frame:frame+hd.PACKET_FRAMES])
                await sock.send(hd.INPUT.pack(frame,4)+audio.tobytes())
            await asyncio.sleep(1.0)
            reader.cancel()
            try: await reader
            except asyncio.CancelledError: pass
    finally:
        server.cancel()
        try: await server
        except asyncio.CancelledError: pass
    frames=[x[0] for x in results]
    assert len(frames)>=3*hd.STEP_PACKETS, len(frames)
    assert all(b-a==hd.PACKET_FRAMES for a,b in zip(frames,frames[1:])), 'missing/duplicate frames'
    assert all(size==4+4*2*hd.PACKET_FRAMES*4 for _,_,size in results)
    margins=[(frame+110250)/44100-arrival for frame,arrival,_ in results]
    print(f'Packets {len(frames)}; contiguous frames {frames[0]}..{frames[-1]}; minimum playback margin {min(margins)*1000:.0f} ms')
    assert min(margins)>0, 'audio would miss its playback deadline'

if __name__=='__main__': asyncio.run(main())
