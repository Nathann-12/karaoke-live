"""Experimental MDX karaoke streaming engine, local to this computer."""
import asyncio
import hashlib
import struct
import time
from collections import deque
from pathlib import Path
from urllib.request import urlopen

import numpy as np
from scipy import signal
import onnxruntime as ort
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed
from diagnostics import Diagnostics, parse_telemetry

PACKET_FRAMES = 512
WINDOW_PACKETS = 135
EDGE_PACKETS = 16
STEP_PACKETS = WINDOW_PACKETS - 2 * EDGE_PACKETS
INPUT = struct.Struct('<iI')
HEADER = struct.Struct('<i')
INPUT_BYTES = INPUT.size + 2 * PACKET_FRAMES * 4
ORIGIN = 'chrome-extension://dndhieblpnknchfanhinnjnckjidjemb'
STORE_ORIGIN = 'chrome-extension://dmggpjnbifimniagmkmkniojfjebhipm'
ALLOWED_ORIGINS = (ORIGIN, STORE_ORIGIN)
URL = 'https://huggingface.co/lissette/uvr/resolve/main/MDX-Net/UVR-MDX-NET-Inst_HQ_3.onnx'
DIGEST = '317554b07fe1ea5279a77f2b1520a41ea4b93432560c4ffd08792c30fddf9adc'

class WindowStream:
    def __init__(self):
        self.blocks = deque()
        self.expected = None
        self.first = 0

    def push(self, frame, audio):
        if frame != self.expected:
            self.blocks.clear()
            self.first = frame
        self.blocks.append(audio.copy())
        self.expected = frame + PACKET_FRAMES
        if len(self.blocks) < WINDOW_PACKETS:
            return None
        window = np.concatenate(self.blocks, axis=1)
        start = self.first + EDGE_PACKETS * PACKET_FRAMES
        for _ in range(STEP_PACKETS):
            self.blocks.popleft()
        self.first += STEP_PACKETS * PACKET_FRAMES
        return start, window

def prepare_model():
    path = Path(__file__).with_name('.runtime') / 'mdx' / 'inst-hq3.onnx'
    path.parent.mkdir(parents=True, exist_ok=True)
    if not path.exists() or hashlib.sha256(path.read_bytes()).hexdigest() != DIGEST:
        print('Downloading the karaoke model (67 MB)...', flush=True)
        with urlopen(URL, timeout=120) as response:
            data = response.read(70_000_000)
        if hashlib.sha256(data).hexdigest() != DIGEST:
            raise ValueError('Downloaded model failed its integrity check')
        tmp = path.with_suffix('.tmp')
        tmp.write_bytes(data)
        tmp.replace(path)
    return path

class MDX:
    def __init__(self, model):
        providers = ort.get_available_providers()
        if 'DmlExecutionProvider' not in providers:
            raise RuntimeError('DirectML GPU runtime missing; run Start Karaoke HD.cmd')
        options = ort.SessionOptions()
        options.enable_mem_pattern = False
        options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        self._lock = threading.Lock()
        self.session = ort.InferenceSession(str(model), sess_options=options, providers=['DmlExecutionProvider', 'CPUExecutionProvider'])
        if 'DmlExecutionProvider' not in self.session.get_providers():
            raise RuntimeError('DirectML GPU runtime unavailable; falling back is disabled for real-time HD')
        self.win = signal.windows.hann(6144, sym=False).astype(np.float32)
        self.total = 1024 * 255
        self.input_name = self.session.get_inputs()[0].name

    def separate(self, audio):
        with self._lock:
            padded = np.zeros((2, self.total), np.float32)
            padded[:, :audio.shape[1]] = audio
            _, _, spec = signal.stft(padded, fs=44100, window=self.win, nperseg=6144,
                                      noverlap=5120, boundary='zeros', padded=False, axis=-1)
            spec *= self.win.sum()
            x = np.stack([spec[0].real, spec[0].imag, spec[1].real, spec[1].imag])[None, :, :3072, :256]
            y = self.session.run(None, {self.input_name: np.ascontiguousarray(x, dtype=np.float32)})[0][0]
            outspec = np.zeros((2, 3073, 256), np.complex64)
            outspec[0, :3072] = y[0] + 1j * y[1]
            outspec[1, :3072] = y[2] + 1j * y[3]
            _, accompaniment = signal.istft(outspec / self.win.sum(), fs=44100, window=self.win,
                                             nperseg=6144, noverlap=5120, boundary=True)
            return audio - accompaniment[:, :audio.shape[1]]

async def serve_audio(model, port=46238):
    active = False
    async def handle(socket):
        nonlocal active
        if active:
            await socket.close(1013, 'Another tab is using the mixer')
            return
        active = True
        task = None
        log = None
        try:
            log = Diagnostics('hd')
            log.event('session_start')
            stream = WindowStream()
            queue = asyncio.Queue(maxsize=2)
            generation = 0
            async def worker():
                while True:
                    item_gen, start, window = await queue.get()
                    if item_gen != generation:
                        queue.task_done()
                        continue
                    started = time.perf_counter()
                    vocal = await asyncio.to_thread(model.separate, window)
                    if item_gen != generation:
                        queue.task_done()
                        continue
                    log.event('inference',frame=start,inference_ms=round((time.perf_counter()-started)*1000,1),queue_depth=queue.qsize())
                    begin = EDGE_PACKETS * PACKET_FRAMES
                    for i in range(STEP_PACKETS):
                        if item_gen != generation:
                            break
                        span = slice(begin + i * PACKET_FRAMES, begin + (i + 1) * PACKET_FRAMES)
                        stems = np.zeros((4, 2, PACKET_FRAMES), np.float32)
                        stems[2] = vocal[:, span]
                        await socket.send(HEADER.pack(start + i * PACKET_FRAMES) + stems.tobytes())
                    queue.task_done()
            async def run_worker():
                try:
                    await worker()
                except ConnectionClosed:
                    pass
                except Exception as error:
                    log.event('inference_failed', error_type=type(error).__name__)
                    await socket.close(1011, 'HD inference failed')

            task = asyncio.create_task(run_worker())
            await socket.send('ready:hd')
            async for packet in socket:
                if isinstance(packet,str):
                    telemetry=parse_telemetry(packet)
                    if telemetry:
                        client_event=telemetry.pop('event')
                        log.event('client_'+client_event,**telemetry)
                    continue
                if not isinstance(packet, bytes) or len(packet) != INPUT_BYTES:
                    log.event('invalid_packet')
                    await socket.close(1003, 'Invalid audio packet')
                    break
                frame, mask = INPUT.unpack_from(packet)
                audio = np.frombuffer(packet, dtype='<f4', offset=INPUT.size).reshape(2, PACKET_FRAMES)
                if frame < 0 or mask > 7 or not np.isfinite(audio).all():
                    log.event('invalid_audio')
                    await socket.close(1003, 'Invalid audio samples')
                    break
                await socket.send(b'')
                if stream.expected is not None and frame != stream.expected:
                    log.event('input_discontinuity',frame=frame,expected_frame=stream.expected)
                    generation += 1
                    while not queue.empty():
                        try:
                            queue.get_nowait()
                            queue.task_done()
                        except asyncio.QueueEmpty:
                            break
                ready = stream.push(frame, audio)
                if ready:
                    if queue.full() or task.done():
                        log.event('processor_overload',queue_depth=queue.qsize())
                        await socket.close(1013, 'GPU cannot keep up')
                        break
                    queue.put_nowait((generation, ready[0], ready[1]))
        except ConnectionClosed:
            pass
        finally:
            try:
                if task is not None:
                    task.cancel()
                    try:
                        await task
                    except (asyncio.CancelledError, ConnectionClosed):
                        pass
                lock = getattr(model, '_lock', None)
                if lock is not None:
                    def _sync_idle():
                        with lock:
                            return None
                    await asyncio.to_thread(_sync_idle)
            finally:
                active = False
                if log is not None:
                    log.event('session_end')
    async with serve(handle, '127.0.0.1', port, origins=ALLOWED_ORIGINS, compression=None, max_size=INPUT_BYTES, max_queue=16):
        print('HD karaoke ready. Open YouTube and start the extension.', flush=True)
        await asyncio.Future()

if __name__ == '__main__':
    ort.disable_telemetry_events()
    separator = MDX(prepare_model())
    separator.separate(np.zeros((2, WINDOW_PACKETS * PACKET_FRAMES), np.float32))
    try:
        asyncio.run(serve_audio(separator))
    except KeyboardInterrupt:
        pass
