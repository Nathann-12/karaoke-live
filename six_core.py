"""Core DSP, deterministic ONNX core extraction, EcoQoS opt-out, and numerical verification for 6-stem Demucs."""
import ctypes
import hashlib
import sys
from pathlib import Path

import numpy as np
from scipy import fft as sp_fft

MODEL_SAMPLES = 343980
NFFT = 4096
HOP = 1024
CORE_SCHEMA_VERSION = 'core-v1-nosplit'


def disable_windows_ecoqos():
    """Opt out of Windows 11 EcoQoS so hybrid CPUs do not throttle the live audio worker onto E-cores."""
    if sys.platform != 'win32':
        return False, False
    try:
        class _PowerThrottlingState(ctypes.Structure):
            _fields_ = [
                ('Version', ctypes.c_uint32),
                ('ControlMask', ctypes.c_uint32),
                ('StateMask', ctypes.c_uint32),
            ]
        k32 = ctypes.windll.kernel32
        k32.GetCurrentProcess.restype = ctypes.c_void_p
        handle = k32.GetCurrentProcess()
        state = _PowerThrottlingState(1, 1, 0)
        k32.SetProcessInformation.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]
        k32.SetProcessInformation.restype = ctypes.c_int
        ok_qos = bool(k32.SetProcessInformation(handle, 4, ctypes.byref(state), ctypes.sizeof(state)))
        k32.SetPriorityClass.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
        k32.SetPriorityClass.restype = ctypes.c_int
        ok_prio = bool(k32.SetPriorityClass(handle, 0x00008000))  # ABOVE_NORMAL_PRIORITY_CLASS
        return ok_qos, ok_prio
    except Exception:
        return False, False


class FastSpectrogram:
    """HTDemucs-compatible complex-as-channels STFT/ISTFT using float32 contiguous SciPy FFT."""

    def __init__(self, nfft=NFFT, hop=HOP, length=MODEL_SAMPLES, workers=2):
        if nfft % hop:
            raise ValueError('nfft must be a multiple of hop')
        self.nfft = nfft
        self.hop = hop
        self.length = length
        self.workers = workers
        self.freq_bins = nfft // 2
        self.frames = -(-length // hop)
        self.pad = hop // 2 * 3
        self._right = self.pad + self.frames * hop - length
        self._total_frames = 1 + (length + self.pad + self._right) // hop
        self._blocks = nfft // hop
        self.window = (0.5 * (1.0 - np.cos(2.0 * np.pi * np.arange(nfft) / nfft))).astype(np.float32)
        self._scale = np.float32(1.0 / np.sqrt(nfft))
        self._iscale = np.float32(np.sqrt(nfft))
        self._offset = nfft // 2 + self.pad
        env = np.zeros(self.nfft + self.hop * (self._total_frames - 1), dtype=np.float32)
        env3 = env.reshape(self._total_frames + self._blocks - 1, self.hop)
        w2 = (self.window * self.window).reshape(self._blocks, self.hop)
        for k in range(self._blocks):
            env3[k:k + self._total_frames] += w2[k]
        self._inv_env = (1.0 / env[self._offset:self._offset + self.length]).astype(np.float32)

    def forward(self, mix):
        """[B, C, L] float32 -> [B, 2C, F, T] float32 CaC spectrogram."""
        b, c, n = mix.shape
        if n != self.length:
            raise ValueError(f'expected {self.length} samples, got {n}')
        x = np.pad(mix, [(0, 0), (0, 0), (self.pad, self._right)], mode='reflect')
        x = np.pad(x, [(0, 0), (0, 0), (self.nfft // 2, self.nfft // 2)], mode='reflect')
        start = 2 * self.hop
        span = start + (self.frames - 1) * self.hop + self.nfft
        frames = np.lib.stride_tricks.sliding_window_view(x[..., start:span], self.nfft, axis=-1)[..., ::self.hop, :]
        z = sp_fft.rfft(frames * self.window, axis=-1, workers=self.workers)
        z = np.swapaxes(z[..., :self.freq_bins], -1, -2)
        out = np.empty((b, 2 * c, self.freq_bins, self.frames), dtype=np.float32)
        out[:, 0::2] = z.real * self._scale
        out[:, 1::2] = z.imag * self._scale
        return out

    def inverse(self, spec):
        """[..., 2C, F, T] float32 CaC spectrogram -> [..., C, L] float32 waveform."""
        lead = spec.shape[:-3]
        c2, f, t = spec.shape[-3:]
        if (f, t) != (self.freq_bins, self.frames):
            raise ValueError(f'expected {self.freq_bins}x{self.frames}, got {f}x{t}')
        flat = spec.reshape(-1, c2, f, t)
        planes = flat.shape[0] * (c2 // 2)
        z = np.zeros((planes, self._total_frames, f + 1), dtype=np.complex64)
        re = flat[:, 0::2].reshape(planes, f, t)
        im = flat[:, 1::2].reshape(planes, f, t)
        z[:, 2:2 + t, :f] = np.swapaxes(re, 1, 2) + 1j * np.swapaxes(im, 1, 2)
        y = sp_fft.irfft(z, n=self.nfft, axis=-1, workers=self.workers)
        y *= (self._iscale * self.window)
        out = np.zeros((planes, self.nfft + self.hop * (self._total_frames - 1)), dtype=np.float32)
        out3 = out.reshape(planes, self._total_frames + self._blocks - 1, self.hop)
        for k in range(self._blocks):
            out3[:, k:k + self._total_frames] += y[:, :, k * self.hop:(k + 1) * self.hop]
        wav = out[:, self._offset:self._offset + self.length] * self._inv_env
        return wav.reshape(*lead, c2 // 2, self.length)


def make_self_test_signal(samples=MODEL_SAMPLES):
    """Deterministic stereo harmonic signal for warm-up and numerical backend validation."""
    t = np.arange(samples, dtype=np.float32) / 44100.0
    env = (0.5 + 0.5 * np.sin(2.0 * np.pi * 0.5 * t)).astype(np.float32)
    left = (0.10 * np.sin(2.0 * np.pi * 110.0 * t)
            + 0.08 * np.sin(2.0 * np.pi * 440.0 * t)
            + 0.06 * np.sin(2.0 * np.pi * 1320.0 * t)) * env
    right = (0.10 * np.sin(2.0 * np.pi * 110.0 * t + 0.3)
             + 0.08 * np.sin(2.0 * np.pi * 554.37 * t)
             + 0.06 * np.sin(2.0 * np.pi * 1760.0 * t)) * env
    return np.stack([left, right], axis=0).astype(np.float32)


def verify_stems_output(test_mix, stems):
    """Verify separated stems are finite, bounded in amplitude, and approximately sum to the mixture."""
    if not isinstance(stems, np.ndarray) or stems.shape != (6, 2, test_mix.shape[1]):
        return False, f'unexpected shape {getattr(stems, "shape", None)}'
    if not np.isfinite(stems).all():
        return False, 'non-finite values in output'
    in_peak = float(np.max(np.abs(test_mix)))
    out_peak = float(np.max(np.abs(stems)))
    if in_peak <= 1e-6:
        return True, 'ok'
    peak_ratio = out_peak / in_peak
    if peak_ratio < 0.10 or peak_ratio > 3.0:
        return False, f'peak ratio out of bounds ({peak_ratio:.2f})'
    in_rms = float(np.sqrt(np.mean(test_mix.astype(np.float64) ** 2)))
    recon_rms = float(np.sqrt(np.mean((stems.sum(axis=0).astype(np.float64) - test_mix.astype(np.float64)) ** 2)))
    recon_rel = recon_rms / (in_rms + 1e-8)
    if recon_rel > 0.40:
        return False, f'mixture reconstruction error too high ({recon_rel:.3f})'
    return True, f'ok (peak_ratio={peak_ratio:.2f}, recon_rel={recon_rel:.3f})'


def crossfade_window(prev_tail, chunk, fade_samples):
    """Apply a smooth Hann cross-fade from prev_tail into the start of chunk."""
    if prev_tail is None or fade_samples <= 0:
        return chunk
    n = min(fade_samples, prev_tail.shape[-1], chunk.shape[-1])
    if n <= 0:
        return chunk
    fade_in = (0.5 - 0.5 * np.cos(np.pi * np.arange(n, dtype=np.float32) / n))[None, None, :]
    blended = chunk.copy()
    blended[:, :, :n] = prev_tail[:, :, :n] * (1.0 - fade_in) + chunk[:, :, :n] * fade_in
    return blended


def extract_core_model(full_path, core_path, source_digest=None):
    """Strip brute-force in-graph STFT/ISTFT, unpack FP16 weights to FP32, and replace Split with Slice."""
    full_path = Path(full_path)
    core_path = Path(core_path)
    marker = core_path.with_suffix('.meta')
    expected_meta = f'{CORE_SCHEMA_VERSION}:{source_digest or full_path.stat().st_size}'
    if core_path.is_file() and marker.is_file() and marker.read_text(encoding='utf8').strip() == expected_meta:
        return core_path

    import onnx
    from onnx import TensorProto, helper, numpy_helper, shape_inference
    from onnx.utils import Extractor

    model = onnx.load(str(full_path))

    # Unpack FP16 weight initializers and remove WeightFp16Cast_* nodes so core is pure FP32.
    init_map = {init.name: init for init in model.graph.initializer}
    fp32_inits = {}
    used_fp16 = set()
    kept_nodes = []
    for node in model.graph.node:
        if node.op_type == 'Cast' and node.name.startswith('WeightFp16Cast_') and node.input[0] in init_map:
            used_fp16.add(node.input[0])
            arr = numpy_helper.to_array(init_map[node.input[0]]).astype(np.float32)
            fp32_inits[node.output[0]] = numpy_helper.from_array(arr, name=node.output[0])
        else:
            kept_nodes.append(node)
    if fp32_inits:
        new_inits = [i for i in model.graph.initializer if i.name not in used_fp16]
        new_inits.extend(fp32_inits.values())
        del model.graph.initializer[:]
        model.graph.initializer.extend(new_inits)
        del model.graph.node[:]
        model.graph.node.extend(kept_nodes)

    # Locate the denormalized spectrogram output tensor immediately before /Pad_2 -> real_istft.
    producers = {out: node for node in model.graph.node for out in node.output}
    cur = '/Pad_2_output_0'
    spec_out = None
    for _ in range(12):
        node = producers.get(cur)
        if node is None:
            break
        if node.op_type == 'Add':
            spec_out = node.output[0]
            break
        cur = node.input[0]
    if spec_out is None:
        raise ValueError('Could not locate spectrogram output tensor in HT-Demucs ONNX graph')

    known = {v.name for v in model.graph.value_info} | {v.name for v in model.graph.input} | {v.name for v in model.graph.output}
    for name, shape in (
        ('/Cast_1_output_0', [1, 4, 2048, 336]),
        (spec_out, [1, 6, 4, 2048, 336]),
        ('/Add_4_output_0', [1, 6, 2, MODEL_SAMPLES]),
    ):
        if name not in known:
            model.graph.value_info.append(helper.make_tensor_value_info(name, TensorProto.FLOAT, shape))

    sub = Extractor(model).extract_model(['mix', '/Cast_1_output_0'], [spec_out, '/Add_4_output_0'])
    rename = {'/Cast_1_output_0': 'spec_in', spec_out: 'spec_out', '/Add_4_output_0': 'wave_out'}
    for vi in list(sub.graph.input) + list(sub.graph.output) + list(sub.graph.value_info):
        if vi.name in rename:
            vi.name = rename[vi.name]
    for node in sub.graph.node:
        for i, name in enumerate(node.input):
            if name in rename:
                node.input[i] = rename[name]
        for i, name in enumerate(node.output):
            if name in rename:
                node.output[i] = rename[name]

    # Replace Split with Slice to avoid DirectML's multi-output 4D Split numerical bug.
    sub = shape_inference.infer_shapes(sub)
    shapes = {}
    for vi in list(sub.graph.input) + list(sub.graph.output) + list(sub.graph.value_info):
        if vi.type.HasField('tensor_type') and vi.type.tensor_type.HasField('shape'):
            shapes[vi.name] = [d.dim_value if d.HasField('dim_value') else None for d in vi.type.tensor_type.shape.dim]
    init_lookup = {i.name: i for i in sub.graph.initializer}
    const_lookup = {n.output[0]: n.attribute[0].t for n in sub.graph.node if n.op_type == 'Constant' and n.output}

    rewritten = []
    for node in sub.graph.node:
        if node.op_type != 'Split':
            rewritten.append(node)
            continue
        attrs = {a.name: helper.get_attribute_value(a) for a in node.attribute}
        axis = attrs.get('axis', 0)
        inp = node.input[0]
        sh = shapes.get(inp)
        if sh is None:
            raise ValueError(f'Unknown tensor shape for Split node {node.name}')
        if axis < 0:
            axis += len(sh)
        dim_size = sh[axis]
        if len(node.input) >= 2 and node.input[1]:
            src_t = init_lookup.get(node.input[1]) or const_lookup.get(node.input[1])
            split_sizes = numpy_helper.to_array(src_t).tolist()
        else:
            split_sizes = [dim_size // len(node.output)] * len(node.output)
        offset = 0
        for idx, (out_name, size) in enumerate(zip(node.output, split_sizes)):
            if out_name:
                pref = f'{node.name}_slice_{idx}'
                s_n, e_n, a_n = pref + '_s', pref + '_e', pref + '_a'
                sub.graph.initializer.append(numpy_helper.from_array(np.array([offset], dtype=np.int64), name=s_n))
                sub.graph.initializer.append(numpy_helper.from_array(np.array([offset + size], dtype=np.int64), name=e_n))
                sub.graph.initializer.append(numpy_helper.from_array(np.array([axis], dtype=np.int64), name=a_n))
                rewritten.append(helper.make_node('Slice', [inp, s_n, e_n, a_n], [out_name], name=pref))
            offset += size
    del sub.graph.node[:]
    sub.graph.node.extend(rewritten)

    onnx.checker.check_model(sub)
    core_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = core_path.with_suffix('.tmp')
    onnx.save(sub, str(tmp))
    tmp.replace(core_path)
    marker.write_text(expected_meta, encoding='utf8')
    return core_path
