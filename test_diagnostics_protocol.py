import asyncio, json, os, tempfile
from pathlib import Path
from websockets.asyncio.client import connect
import hd_engine as hd

async def main():
    with tempfile.TemporaryDirectory() as folder:
        os.environ['KARAOKE_LOG_DIR']=folder
        server=asyncio.create_task(hd.serve_audio(object(),port=46241))
        await asyncio.sleep(.2)
        try:
            async with connect('ws://127.0.0.1:46241',origin=hd.ORIGIN) as sock:
                assert await sock.recv()=='ready:hd'
                await sock.send(json.dumps({'type':'telemetry','event':'audio','coverage':.8,'signal':True,'audio':'secret','title':'private'}))
                await asyncio.sleep(.2)
        finally:
            server.cancel()
            try: await server
            except asyncio.CancelledError: pass
        files=list(Path(folder).glob('*.jsonl'))
        assert len(files)==1
        entries=[json.loads(x) for x in files[0].read_text(encoding='utf8').splitlines()]
        assert any(x['event']=='client_audio' and x['coverage']==.8 for x in entries)
        assert 'secret' not in str(entries) and 'private' not in str(entries)
        print('WebSocket diagnostics recorded without audio or titles: OK')
if __name__=='__main__': asyncio.run(main())
