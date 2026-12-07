"""Experimental six-stem streamed Demucs backend (verified DirectML / OpenVINO / CPU, 44.1 kHz)."""
import asyncio
import gc
import hashlib
import os
import threading
import time
from collections import deque
from pathlib import Path
from urllib.request import urlopen

import numpy as np
import onnxruntime as ort
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

from diagnostics import Diagnostics, parse_telemetry
from hd_engine import ALLOWED_ORIGINS, HEADER, INPUT, INPUT_BYTES, ORIGIN, PACKET_FRAMES
from six_core import (
    FastSpectrogram,
    MODEL_SAMPLES,
    crossfade_window,
    disable_windows_ecoqos,
    extract_core_model,
    make_self_test_signal,
    verify_stems_output,
)

WINDOW_PACKETS = 672
EDGE_PACKETS = 84
STEP_PACKETS = WINDOW_PACKETS - 2 * EDGE_PACKETS
FAST_LEFT_PACKETS = 392
FAST_STEP_PACKETS = 216
FAST_RIGHT_PACKETS = WINDOW_PACKETS - FAST_LEFT_PACKETS - FAST_STEP_PACKETS
XFADE_PACKETS = 16
MODEL_URL = 'https://huggingface.co/StemSplitio/htdemucs-6s-onnx/resolve/main/htdemucs_6s_fp16weights.onnx'
MODEL_SHA256 = '7ce55792e2231c93fbf92de95f5fd5b3a5e6c89f7db690dfd693e8f1dce56869'
STEM_ORDER = [0, 1, 3, 2, 4, 5]  # drums, bass, vocals, other, guitar, piano
DML_MAX_WARM_SECONDS = 4.5


class SixWindow:
    def __init__(self, left_packets=EDGE_PACKETS, step_packets=STEP_PACKETS, left_pad_start=False):
        self.left_packets = left_packets
        self.step_packets = step_packets
        self.left_pad_start = left_pad_start
        self.blocks = deque()
        self.expected = None
        self.first = 0

    def push(self, frame, audio):
        if frame != self.expected:
            self.blocks.clear()
            if self.left_pad_start and self.left_packets > 0:
                zero = np.zeros((2, PACKET_FRAMES), np.float32)
                for _ in range(self.left_packets):
                    self.blocks.append(zero)
                self.first = frame - self.left_packets * PACKET_FRAMES
            else:
                self.first = frame
        self.blocks.append(audio.copy())
        self.expected = frame + PACKET_FRAMES
        if len(self.blocks) < WINDOW_PACKETS:
            return None
        result = (self.first + self.left_packets * PACKET_FRAMES, np.concatenate(self.blocks, axis=1))
        for _ in range(self.step_packets):
            self.blocks.popleft()
        self.first += self.step_packets * PACKET_FRAMES
        return result


def prepare_model():
    path = Path(__file__).with_name('.runtime') / 'demucs' / 'htdemucs_6s_fp16weights.onnx'
    path.parent.mkdir(parents=True, exist_ok=True)
    if not path.exists() or hashlib.sha256(path.read_bytes()).hexdigest() != MODEL_SHA256:
        print('Downloading six-stem model (136 MB)...', flush=True)
        with urlopen(MODEL_URL, timeout=180) as response:
            data = response.read(150_000_000)
        if hashlib.sha256(data).hexdigest() != MODEL_SHA256:
            raise ValueError('Six-stem model integrity check failed')
        temp = path.with_suffix('.tmp')
        temp.write_bytes(data)
        temp.replace(path)
    return path


def prepare_core_model(full_path=None):
    full_path = Path(full_path) if full_path is not None else prepare_model()
    core_path = full_path.with_name('htdemucs_6s_core.onnx')
    try:
        return extract_core_model(full_path, core_path, source_digest=MODEL_SHA256)
    except Exception as error:
        marker = core_path.with_suffix('.meta')
        if core_path.is_file() and marker.is_file() and marker.read_text(encoding='utf8').strip().startswith('v2:'):
            return core_path
        print(f'Core extraction unavailable ({error}); using full ONNX graph.', flush=True)
        return full_path


class SixModel:
    def __init__(self, path, backend=None):
        available = max(1, os.cpu_count() or 1)
        try:
            requested = int(os.environ.get('KARAOKE_CPU_THREADS', '4'))
        except ValueError:
            requested = 4
        self.threads = max(1, min(available, requested, 8))
        self.last_silent = False
        self.backend_name = 'ort:full'
        self.left_packets = EDGE_PACKETS
        self.step_packets = STEP_PACKETS
        self.left_pad_start = False
        self.recommended_delay_ms = 14000
        self.deadline_ms = round(STEP_PACKETS * PACKET_FRAMES * 1000 / 44100)
        self._core = False
        self._ov_request = None
        self._ov_outputs = None
        self._spectro = None
        self._core_path = None
        self._dml_device_id = None
        self._lock = threading.RLock()
        self.session = None

        path_obj = Path(path)
        legacy_full = os.environ.get('KARAOKE_SIX_LEGACY_FULL') == '1'
        if not legacy_full and path_obj.is_file():
            if path_obj.name == 'htdemucs_6s_fp16weights.onnx':
                candidate = prepare_core_model(path_obj)
                if candidate.name == 'htdemucs_6s_core.onnx' and candidate.is_file():
                    path_obj = candidate
            if path_obj.name == 'htdemucs_6s_core.onnx' and path_obj.is_file():
                disable_windows_ecoqos()
                self._core = True
                self._core_path = path_obj
                self._spectro = FastSpectrogram(4096, 1024, MODEL_SAMPLES, workers=min(2, self.threads))
                requested_backend = (backend or os.environ.get('KARAOKE_SIX_BACKEND', 'auto')).strip().lower()
                self._init_core_backend(path_obj, requested_backend)
                return

        self._init_ort_cpu(path, is_core=False)

    def _cpu_session_options(self):
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = self.threads
        opts.inter_op_num_threads = 1
        opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        opts.enable_mem_pattern = True
        opts.enable_cpu_mem_arena = False
        opts.add_session_config_entry('session.intra_op.allow_spinning', '0')
        opts.add_session_config_entry('session.inter_op.allow_spinning', '0')
        return opts

    def _init_ort_cpu(self, path, is_core):
        opts = self._cpu_session_options()
        self._ov_request = None
        self._ov_outputs = None
        self.session = ort.InferenceSession(str(path), sess_options=opts, providers=['CPUExecutionProvider'])
        self._core = is_core
        self.backend_name = 'ort:cpu' if is_core else 'ort:full'
        self.left_packets = EDGE_PACKETS
        self.step_packets = STEP_PACKETS
        self.left_pad_start = bool(is_core)
        self.recommended_delay_ms = 14000
        self.deadline_ms = round(STEP_PACKETS * PACKET_FRAMES * 1000 / 44100)

    def _run_core_raw(self, x, z):
        if self._ov_request is not None:
            res = self._ov_request.infer({'mix': x, 'spec_in': z})
            spec_out = res[self._ov_outputs[0]]
            wave_out = res[self._ov_outputs[1]]
        else:
            spec_out, wave_out = self.session.run(['spec_out', 'wave_out'], {'mix': x, 'spec_in': z})
        stems_f = self._spectro.inverse(spec_out.reshape(6, 4, 2048, 336)).reshape(1, 6, 2, MODEL_SAMPLES)
        return (wave_out + stems_f)[0][STEM_ORDER]

    def _self_test_current_backend(self, max_warm_seconds=None):
        test_mix = make_self_test_signal(MODEL_SAMPLES)
        x = np.ascontiguousarray(test_mix[None], dtype=np.float32)
        z = self._spectro.forward(x)
        # Cold pass (compiles GPU shaders / warms caches), then timed warm pass.
        stems = self._run_core_raw(x, z)
        ok, reason = verify_stems_output(test_mix, stems)
        if not ok:
            return False, reason, 0.0
        t0 = time.perf_counter()
        stems = self._run_core_raw(x, z)
        warm_s = time.perf_counter() - t0
        ok, reason = verify_stems_output(test_mix, stems)
        if not ok:
            return False, reason, warm_s
        if max_warm_seconds is not None and warm_s > max_warm_seconds:
            return False, f'too slow ({warm_s:.2f}s > {max_warm_seconds:.2f}s)', warm_s
        return True, reason, warm_s

    def _try_dml(self, core_path, device_id, enforce_speed):
        if 'DmlExecutionProvider' not in ort.get_available_providers():
            return False, 'DirectML provider unavailable'
        try:
            opts = ort.SessionOptions()
            opts.enable_mem_pattern = False
            opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
            opts.inter_op_num_threads = 1
            self._ov_request = None
            self._ov_outputs = None
            self.session = ort.InferenceSession(
                str(core_path),
                sess_options=opts,
                providers=[('DmlExecutionProvider', {'device_id': device_id}), 'CPUExecutionProvider'],
            )
            if 'DmlExecutionProvider' not in self.session.get_providers():
                self.session = None
                return False, 'DirectML did not attach'
            ok, reason, warm_s = self._self_test_current_backend(
                max_warm_seconds=DML_MAX_WARM_SECONDS if enforce_speed else None
            )
            if not ok:
                self.session = None
                return False, reason
            self.backend_name = f'dml:{device_id}'
            self._dml_device_id = device_id
            if warm_s < 1.0:
                self.left_packets = FAST_LEFT_PACKETS
                self.step_packets = FAST_STEP_PACKETS
                self.left_pad_start = True
                self.recommended_delay_ms = 5500
            elif warm_s < 2.6:
                self.left_packets = EDGE_PACKETS
                self.step_packets = STEP_PACKETS
                self.left_pad_start = True
                self.recommended_delay_ms = 10500
            else:
                self.left_packets = EDGE_PACKETS
                self.step_packets = STEP_PACKETS
                self.left_pad_start = True
                self.recommended_delay_ms = 14000
            self.deadline_ms = round(self.step_packets * PACKET_FRAMES * 1000 / 44100)
            print(f'Six-stem backend: {self.backend_name} (verified, warm {warm_s:.2f}s, delay {self.recommended_delay_ms}ms, step {self.step_packets})', flush=True)
            return True, reason
        except Exception as error:
            self.session = None
            return False, str(error)

    def _try_openvino(self, core_path):
        try:
            import openvino as ov
        except ImportError:
            return False, 'openvino not installed'
        try:
            core = ov.Core()
            cfg = {
                'PERFORMANCE_HINT': 'LATENCY',
                'INFERENCE_NUM_THREADS': self.threads,
                'NUM_STREAMS': 1,
                'ENABLE_HYPER_THREADING': False,
                'INFERENCE_PRECISION_HINT': 'f32',
            }
            compiled = core.compile_model(core.read_model(str(core_path)), 'CPU', cfg)
            self.session = None
            self._ov_request = compiled.create_infer_request()
            self._ov_outputs = (compiled.output(0), compiled.output(1))
            ok, reason, warm_s = self._self_test_current_backend()
            if not ok:
                self._ov_request = None
                self._ov_outputs = None
                return False, reason
            self.backend_name = 'openvino:cpu'
            self.left_packets = EDGE_PACKETS
            self.step_packets = STEP_PACKETS
            self.left_pad_start = True
            self.recommended_delay_ms = 10500 if warm_s < 2.6 else 14000
            self.deadline_ms = round(self.step_packets * PACKET_FRAMES * 1000 / 44100)
            print(f'Six-stem backend: {self.backend_name} ({self.threads} threads, verified, warm {warm_s:.2f}s, delay {self.recommended_delay_ms}ms)', flush=True)
            return True, reason
        except Exception as error:
            self._ov_request = None
            self._ov_outputs = None
            return False, str(error)

    def _init_core_backend(self, core_path, requested):
        if requested in ('dml:0', 'dml:1'):
            dev = int(requested.split(':')[1])
            ok, reason = self._try_dml(core_path, dev, enforce_speed=False)
            if ok:
                return
            print(f'Requested {requested} rejected ({reason}); falling back.', flush=True)
        elif requested == 'dml':
            for dev in (0, 1):
                ok, reason = self._try_dml(core_path, dev, enforce_speed=False)
                if ok:
                    return
                print(f'DirectML device {dev} skipped ({reason}).', flush=True)
        elif requested == 'openvino':
            ok, reason = self._try_openvino(core_path)
            if ok:
                return
            print(f'OpenVINO CPU unavailable ({reason}); falling back to ORT CPU.', flush=True)
        elif requested == 'cpu':
            self._init_ort_cpu(core_path, is_core=True)
            print(f'Six-stem backend: {self.backend_name} ({self.threads} threads)', flush=True)
            return
        else:  # 'auto'
            for dev in (0, 1):
                ok, reason = self._try_dml(core_path, dev, enforce_speed=True)
                if ok:
                    return
                print(f'DirectML device {dev} skipped ({reason}).', flush=True)
            ok, reason = self._try_openvino(core_path)
            if ok:
                return
            print(f'OpenVINO CPU skipped ({reason}); using ORT CPU.', flush=True)

        self._init_ort_cpu(core_path, is_core=True)
        print(f'Six-stem backend: {self.backend_name} ({self.threads} threads)', flush=True)

    def release_idle(self):
        """Release DirectML GPU VRAM while no client is connected so HD mode and browser share VRAM cleanly."""
        with self._lock:
            if self._dml_device_id is not None and self.session is not None:
                self.session = None
                gc.collect()

    def ensure_loaded(self):
        """Re-attach the verified DirectML session on demand (runs while initial audio window buffers)."""
        with self._lock:
            if self.session is not None or self._ov_request is not None:
                return
            if self._dml_device_id is not None and self._core_path is not None:
                opts = ort.SessionOptions()
                opts.enable_mem_pattern = False
                opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
                opts.inter_op_num_threads = 1
                sess = ort.InferenceSession(
                    str(self._core_path),
                    sess_options=opts,
                    providers=[('DmlExecutionProvider', {'device_id': self._dml_device_id}), 'CPUExecutionProvider'],
                )
                if 'DmlExecutionProvider' not in sess.get_providers():
                    raise RuntimeError('DirectML provider unavailable on re-attach')
                self.session = sess

    def warm_for_live(self):
        """Warm a re-created GPU session before accepting a real-time stream."""
        with self._lock:
            try:
                self.ensure_loaded()
                if not self._core:
                    return
                ok, reason, warm_s = self._self_test_current_backend()
                if not ok:
                    raise RuntimeError('Six-stem model verification failed: ' + reason)
            except Exception as error:
                if self.backend_name.startswith('dml:') and self._core_path is not None:
                    self._fallback_to_cpu_runtime(str(error))
                    ok, reason, warm_s = self._self_test_current_backend()
                    if not ok:
                        raise RuntimeError('Six-stem fallback verification failed: ' + reason)
                else:
                    raise
            if self.backend_name.startswith('dml:') and warm_s < 1.0:
                self.left_packets, self.step_packets = FAST_LEFT_PACKETS, FAST_STEP_PACKETS
                self.recommended_delay_ms = 5500
            else:
                self.left_packets, self.step_packets = EDGE_PACKETS, STEP_PACKETS
                self.recommended_delay_ms = 10500 if warm_s < 2.6 else 14000
            self.left_pad_start = True
            self.deadline_ms = round(self.step_packets * PACKET_FRAMES * 1000 / 44100)

    def _fallback_to_cpu_runtime(self, reason):
        with self._lock:
            print(f'Six-stem backend {self.backend_name} runtime error ({reason}); switching to CPU.', flush=True)
            self._dml_device_id = None
            ok, _ = self._try_openvino(self._core_path)
            if not ok:
                self._init_ort_cpu(self._core_path, is_core=True)

    def separate(self, audio):
        with self._lock:
            x = np.ascontiguousarray(audio[None, :, :MODEL_SAMPLES], dtype=np.float32)
            self.last_silent = bool(np.max(np.abs(x)) <= 1e-5)
            if self.last_silent:
                return np.zeros((6, 2, MODEL_SAMPLES), np.float32)
            self.ensure_loaded()
            if not self._core:
                stems = self.session.run(['stems'], {'mix': x})[0][0]
                return stems[STEM_ORDER]
            z = self._spectro.forward(x)
            try:
                stems = self._run_core_raw(x, z)
                if not np.isfinite(stems).all():
                    raise ValueError('non-finite separation output')
                return stems
            except Exception as error:
                if self.backend_name.startswith('dml:') and self._core_path is not None:
                    self._fallback_to_cpu_runtime(str(error))
                    return self._run_core_raw(x, z)
                raise


async def serve_six(model, port=46239):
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
            if hasattr(model, 'warm_for_live'):
                try:
                    await socket.send('loading:six')
                    await asyncio.to_thread(model.warm_for_live)
                except Exception as error:
                    print(f'Six-stem warmup failed: {error}', flush=True)
                    await socket.close(1011, 'Six-stem warmup failed')
                    return
            left_packets = int(getattr(model, 'left_packets', EDGE_PACKETS))
            step_packets = int(getattr(model, 'step_packets', STEP_PACKETS))
            left_pad_start = bool(getattr(model, 'left_pad_start', False))
            stream = SixWindow(left_packets=left_packets, step_packets=step_packets, left_pad_start=left_pad_start)
            queue = asyncio.Queue(maxsize=2)
            generation = 0
            log = Diagnostics('six')
            backend = getattr(model, 'backend_name', None)
            log.event('session_start', backend=backend)

            async def worker():
                prev_tail = None
                expected_start = None
                begin = left_packets * PACKET_FRAMES
                step_samples = step_packets * PACKET_FRAMES
                xfade_samples = XFADE_PACKETS * PACKET_FRAMES
                while True:
                    item_gen, start, window = await queue.get()
                    if item_gen != generation:
                        prev_tail = None
                        expected_start = None
                        queue.task_done()
                        continue
                    started = time.perf_counter()
                    stems = await asyncio.to_thread(model.separate, window)
                    inference_ms = round((time.perf_counter() - started) * 1000, 1)
                    if item_gen != generation:
                        prev_tail = None
                        expected_start = None
                        queue.task_done()
                        continue
                    log.event(
                        'inference',
                        frame=start,
                        inference_ms=inference_ms,
                        queue_depth=queue.qsize(),
                        silence=getattr(model, 'last_silent', False),
                        backend=getattr(model, 'backend_name', None),
                    )
                    await socket.send('performance:' + str(inference_ms))
                    chunk = stems[:, :, begin:begin + step_samples]
                    if expected_start == start and prev_tail is not None:
                        chunk = crossfade_window(prev_tail, chunk, xfade_samples)
                    tail_end = begin + step_samples + xfade_samples
                    prev_tail = stems[:, :, begin + step_samples:tail_end].copy() if tail_end <= stems.shape[2] else None
                    expected_start = start + step_samples
                    for i in range(step_packets):
                        if item_gen != generation:
                            prev_tail = None
                            expected_start = None
                            break
                        span = slice(i * PACKET_FRAMES, (i + 1) * PACKET_FRAMES)
                        await socket.send(HEADER.pack(start + i * PACKET_FRAMES) + np.ascontiguousarray(chunk[:, :, span]).tobytes())
                    queue.task_done()

            async def run_worker():
                try:
                    await worker()
                except ConnectionClosed:
                    pass
                except Exception as error:
                    log.event('inference_failed', error_type=type(error).__name__)
                    await socket.close(1011, 'Six-stem inference failed')

            task = asyncio.create_task(run_worker())
            await socket.send('ready:six')
            delay_ms = int(getattr(model, 'recommended_delay_ms', 14000))
            deadline_ms = int(getattr(model, 'deadline_ms', round(step_packets * PACKET_FRAMES * 1000 / 44100)))
            await socket.send('delay:' + str(delay_ms))
            await socket.send('deadline:' + str(deadline_ms))
            async for packet in socket:
                if isinstance(packet, str):
                    telemetry = parse_telemetry(packet)
                    if telemetry:
                        client_event = telemetry.pop('event')
                        log.event('client_' + client_event, **telemetry)
                    continue
                if not isinstance(packet, bytes) or len(packet) != INPUT_BYTES:
                    log.event('invalid_packet')
                    await socket.close(1003, 'Invalid audio packet')
                    break
                frame, mask = INPUT.unpack_from(packet)
                audio = np.frombuffer(packet, dtype='<f4', offset=INPUT.size).reshape(2, PACKET_FRAMES)
                if frame < 0 or mask > 63 or not np.isfinite(audio).all():
                    log.event('invalid_audio')
                    await socket.close(1003, 'Invalid audio samples')
                    break
                await socket.send(b'')
                if stream.expected is not None and frame != stream.expected:
                    log.event('input_discontinuity', frame=frame, expected_frame=stream.expected)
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
                        log.event('processor_overload', queue_depth=queue.qsize())
                        await socket.close(1013, 'CPU cannot keep up')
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
                if hasattr(model, 'release_idle'):
                    await asyncio.to_thread(model.release_idle)
            finally:
                active = False
                if log is not None:
                    log.event('session_end')

    async with serve(handle, '127.0.0.1', port, origins=ALLOWED_ORIGINS, compression=None, max_size=INPUT_BYTES, max_queue=16):
        print('Six-stem mixer ready.', flush=True)
        await asyncio.Future()


if __name__ == '__main__':
    ort.disable_telemetry_events()
    disable_windows_ecoqos()
    entry_model = prepare_model() if os.environ.get('KARAOKE_SIX_LEGACY_FULL') == '1' else prepare_core_model()
    model = SixModel(entry_model)
    if not model._core:
        print('Warming up six-stem model...', flush=True)
        model.separate(np.full((2, WINDOW_PACKETS * PACKET_FRAMES), 1e-4, np.float32))
    else:
        model.release_idle()
    try:
        asyncio.run(serve_six(model))
    except KeyboardInterrupt:
        pass
