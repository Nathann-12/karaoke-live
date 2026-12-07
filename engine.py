"""Local audio engine for the karaoke playback prototype."""

import asyncio
import hashlib
import struct
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.request import urlopen

import numpy as np
import onnxruntime as ort
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed
from diagnostics import Diagnostics, parse_telemetry


SOURCES = ("drums", "bass", "vocals")
HOP = 128
PACKET_FRAMES = 512
PACKET_HEADER = struct.Struct("<i")
INPUT_HEADER = struct.Struct("<iI")
INPUT_BYTES = INPUT_HEADER.size + 2 * PACKET_FRAMES * 4
HOST = "127.0.0.1"
PORT = 46237
EXTENSION_ORIGIN = "chrome-extension://dndhieblpnknchfanhinnjnckjidjemb"
STORE_ORIGIN = "chrome-extension://dmggpjnbifimniagmkmkniojfjebhipm"
MODEL_URL = "https://github.com/sweetspotsoundsystem/StemgenRT-5.8/releases/download/v0.7.0/independent.onnx"
MODEL_DIGEST = "0a49388dd2a47986ab9a161c8764c22853b4d601c188ac052eb530f076d513c7"
MODEL_BYTES = 31_946_241


def prepare_models(directory):
    directory.mkdir(parents=True, exist_ok=True)
    branches = [directory / f"{source}.onnx" for source in SOURCES]
    if all(branch.is_file() for branch in branches):
        return branches

    from onnx import TensorProto, checker, helper, load_model_from_string, save
    from onnx.utils import Extractor

    parent_path = directory / "independent.onnx"
    if parent_path.is_file():
        model_bytes = parent_path.read_bytes()
    else:
        print("Downloading StemgenRT model (32 MB)...", flush=True)
        with urlopen(MODEL_URL, timeout=60) as response:
            model_bytes = response.read(MODEL_BYTES + 1)
    if len(model_bytes) != MODEL_BYTES or hashlib.sha256(model_bytes).hexdigest() != MODEL_DIGEST:
        raise ValueError("The StemgenRT model file failed its integrity check.")
    if not parent_path.is_file():
        temporary = parent_path.with_suffix(".tmp")
        temporary.write_bytes(model_bytes)
        temporary.replace(parent_path)

    model = load_model_from_string(model_bytes)
    join = next(node for node in model.graph.node if "separated_chunk" in node.output)
    if join.op_type != "Concat" or len(join.input) != 4:
        raise ValueError("The model does not contain the expected four stem outputs.")
    known_values = {value.name for value in model.graph.value_info}
    for tensor in join.input[:3]:
        if tensor not in known_values:
            value = helper.make_tensor_value_info(tensor, TensorProto.FLOAT, [1, 1, 2, HOP])
            model.graph.value_info.append(value)
    extractor = Extractor(model)
    for source, tensor, path in zip(SOURCES, join.input[:3], branches):
        states = [value.name for value in model.graph.input if value.name.startswith(source + "_")]
        outputs = [tensor, *("next_" + name for name in states)]
        branch = extractor.extract_model(["audio_chunk", *states], outputs)
        checker.check_model(branch)
        temporary = path.with_suffix(".tmp")
        save(branch, temporary)
        temporary.replace(path)
    return branches


class Stem:
    def __init__(self, model):
        options = ort.SessionOptions()
        options.intra_op_num_threads = 1
        options.inter_op_num_threads = 1
        options.add_session_config_entry("session.intra_op.allow_spinning", "0")
        options.add_session_config_entry("session.inter_op.allow_spinning", "0")
        options.add_session_config_entry("mlas.disable_kleidiai", "1")
        self.session = ort.InferenceSession(str(model), sess_options=options, providers=["CPUExecutionProvider"])
        self.state_shapes = {node.name: node.shape for node in self.session.get_inputs() if node.name != "audio_chunk"}
        self.output_names = [self.session.get_outputs()[0].name, *("next_" + name for name in self.state_shapes)]
        self.reset()

    def reset(self):
        self.states = {name: np.zeros(shape, dtype=np.float32) for name, shape in self.state_shapes.items()}

    def run(self, audio):
        stem, *states = self.session.run(self.output_names, {"audio_chunk": audio, **self.states})
        self.states = dict(zip(self.state_shapes, states))
        return stem[0, 0]


class KaraokeCleanup:
    """Attenuate residual vocal energy in bins identified by the singing model."""

    def __init__(self):
        self.window = np.sqrt(np.hanning(2 * PACKET_FRAMES + 1)[:-1]).astype(np.float32)
        self.reset()

    def reset(self):
        self.original = np.zeros((2, PACKET_FRAMES), dtype=np.float32)
        self.stems = np.zeros((4, 2, PACKET_FRAMES), dtype=np.float32)
        self.tail = np.zeros_like(self.original)
        self.vocals_only = False

    def push(self, original, stems, vocals_only):
        delayed = self.stems
        if self.vocals_only or vocals_only:
            previous_voice = delayed[2] if self.vocals_only else np.zeros_like(self.original)
            next_voice = stems[2] if vocals_only else np.zeros_like(original)
            voice = np.concatenate((previous_voice, next_voice), axis=1)
            mixture = np.concatenate((self.original, original), axis=1)
            voice_bins = np.fft.rfft(voice * self.window, axis=1)
            residual_bins = np.fft.rfft((mixture - voice) * self.window, axis=1)
            voice_power = np.square(np.abs(voice_bins)).sum(axis=0)
            residual_power = np.square(np.abs(residual_bins)).sum(axis=0)
            # Apply the same spectral gain to both channels to preserve stereo.
            gain = 1 - 0.8 * voice_power / (voice_power + residual_power + 1e-12)
            cleaned = np.fft.irfft(residual_bins * gain, axis=1) * self.window
            if self.vocals_only:
                delayed[2] = self.original - (self.tail + cleaned[:, :PACKET_FRAMES])
            self.tail = cleaned[:, PACKET_FRAMES:]
        else:
            self.tail.fill(0)
        self.original = original
        self.stems = stems
        self.vocals_only = vocals_only
        return delayed


class Separator:
    def __init__(self, models):
        self.stems = [Stem(model) for model in models]
        self.workers = ThreadPoolExecutor(max_workers=len(self.stems), thread_name_prefix="stem")
        self.cleanup = KaraokeCleanup()
        self.reset()

    def reset(self):
        for stem in self.stems:
            stem.reset()
        self.previous = np.zeros((2, HOP), dtype=np.float32)
        self.expected_frame = None
        self.mask = 0
        self.cleanup.reset()

    def process(self, frame, audio, mask):
        if frame != self.expected_frame:
            self.reset()
        selected = [index for index in range(len(self.stems)) if mask & (1 << index)]
        for index in selected:
            if not self.mask & (1 << index):
                self.stems[index].reset()
        self.mask = mask
        original = np.concatenate((self.previous, audio[:, :-HOP]), axis=1)
        output = np.zeros((4, 2, PACKET_FRAMES), dtype=np.float32)
        for offset in range(0, PACKET_FRAMES, HOP):
            span = slice(offset, offset + HOP)
            chunk = np.ascontiguousarray(audio[None, :, span])
            pending = [self.workers.submit(self.stems[index].run, chunk) for index in selected]
            for index, item in zip(selected, pending):
                output[index, :, span] = item.result()
            if mask == 7:
                drums, bass, vocals = output[:3, :, span]
                output[3, :, span] = self.previous - ((drums + bass) + vocals)
            self.previous = chunk[0]
        self.expected_frame = frame + PACKET_FRAMES
        output = self.cleanup.push(original, output, mask == 4)
        return PACKET_HEADER.pack(frame - HOP - PACKET_FRAMES) + output.tobytes()


async def run_server(separator):
    active = False

    async def handle(socket):
        nonlocal active
        if active:
            await socket.close(1013, "Another tab is using the mixer")
            return
        active = True
        log = None
        try:
            log = Diagnostics('standard')
            log.event('session_start')
            perf_total = 0.0
            perf_count = 0
            last_perf = time.perf_counter()
            separator.reset()
            await socket.send("ready")
            print("Chrome connected.", flush=True)
            async for packet in socket:
                if isinstance(packet, str):
                    telemetry = parse_telemetry(packet)
                    if telemetry:
                        client_event = telemetry.pop('event')
                        log.event('client_' + client_event, **telemetry)
                    continue
                if not isinstance(packet, bytes) or len(packet) != INPUT_BYTES:
                    log.event('invalid_packet')
                    await socket.close(1003, "Invalid audio packet")
                    return
                frame, mask = INPUT_HEADER.unpack_from(packet)
                audio = np.frombuffer(packet, dtype="<f4", offset=INPUT_HEADER.size).reshape(2, PACKET_FRAMES)
                if frame < 0 or mask > 7 or not np.isfinite(audio).all():
                    log.event('invalid_audio')
                    await socket.close(1003, "Invalid audio samples")
                    return
                if separator.expected_frame is not None and frame != separator.expected_frame:
                    log.event('input_discontinuity', frame=frame, expected_frame=separator.expected_frame)
                started = time.perf_counter()
                stems = await asyncio.to_thread(separator.process, frame, audio, mask)
                perf_total += time.perf_counter() - started
                perf_count += 1
                if time.perf_counter() - last_perf >= 2:
                    log.event('inference', inference_ms=round(perf_total * 1000 / perf_count, 1))
                    perf_total = 0.0
                    perf_count = 0
                    last_perf = time.perf_counter()
                await socket.send(stems)
        except ConnectionClosed:
            pass
        finally:
            active = False
            if log is not None:
                log.event('session_end')
            print("Chrome disconnected.", flush=True)

    async with serve(handle, HOST, PORT, origins=(EXTENSION_ORIGIN, STORE_ORIGIN), compression=None, max_size=INPUT_BYTES, max_queue=4):
        print("Karaoke is ready. Open a YouTube video and click the Chrome extension.", flush=True)
        await asyncio.Future()


if __name__ == "__main__":
    ort.disable_telemetry_events()
    model_dir = Path(__file__).with_name(".runtime") / "stemgenrt-v0.7.0"
    separator = Separator(prepare_models(model_dir))
    separator.process(0, np.zeros((2, PACKET_FRAMES), dtype=np.float32), 7)
    try:
        asyncio.run(run_server(separator))
    except KeyboardInterrupt:
        pass
    finally:
        separator.workers.shutdown()
