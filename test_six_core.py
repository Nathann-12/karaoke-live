"""Unit tests for six_core DSP, verification gate, cross-fade, and SixModel backend fallback."""
import asyncio
import os
import struct
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

import numpy as np
from websockets.asyncio.client import connect

import six_core
import six_engine


class SixCoreTests(unittest.TestCase):
    def test_fast_spectrogram_roundtrip_interior(self):
        spec = six_core.FastSpectrogram(4096, 1024, six_core.MODEL_SAMPLES, workers=1)
        mix = six_core.make_self_test_signal(six_core.MODEL_SAMPLES)[None]
        z = spec.forward(mix)
        self.assertEqual(z.shape, (1, 4, 2048, 336))
        rebuilt = spec.inverse(z)
        self.assertEqual(rebuilt.shape, mix.shape)
        sl = slice(4096, -4096)
        snr = 10.0 * np.log10((float(np.mean(mix[:, :, sl] ** 2)) + 1e-12) /
                              (float(np.mean((mix[:, :, sl] - rebuilt[:, :, sl]) ** 2)) + 1e-12))
        self.assertGreater(snr, 60.0)

    def test_verify_stems_output_rejects_broken_and_accepts_good(self):
        mix = six_core.make_self_test_signal(4096)
        good = np.zeros((6, 2, 4096), np.float32)
        good[0] = mix * 0.5
        good[1] = mix * 0.5
        ok, _ = six_core.verify_stems_output(mix, good)
        self.assertTrue(ok)

        exploded = good * 1000.0
        ok, reason = six_core.verify_stems_output(mix, exploded)
        self.assertFalse(ok)
        self.assertIn('peak ratio', reason)

        nan_out = good.copy()
        nan_out[2, 0, 10] = np.nan
        ok, reason = six_core.verify_stems_output(mix, nan_out)
        self.assertFalse(ok)
        self.assertIn('non-finite', reason)

        silent = np.zeros_like(good)
        ok, _ = six_core.verify_stems_output(mix, silent)
        self.assertFalse(ok)

        garbage = -good
        ok, reason = six_core.verify_stems_output(mix, garbage)
        self.assertFalse(ok)
        self.assertIn('reconstruction', reason)

    def test_crossfade_window_blends_seam_smoothly(self):
        prev_tail = np.ones((6, 2, 16), np.float32)
        chunk = np.full((6, 2, 32), 3.0, np.float32)
        blended = six_core.crossfade_window(prev_tail, chunk, 16)
        self.assertAlmostEqual(float(blended[0, 0, 0]), 1.0, places=5)
        self.assertAlmostEqual(float(blended[0, 0, 8]), 2.0, places=4)
        self.assertAlmostEqual(float(blended[0, 0, 16]), 3.0, places=5)

    def test_dml_numerical_failure_falls_back_to_cpu(self):
        with tempfile.TemporaryDirectory() as folder:
            fake_core = Path(folder) / 'htdemucs_6s_core.onnx'
            fake_core.write_bytes(b'stub')
            dml_sess = MagicMock()
            dml_sess.get_providers.return_value = ['DmlExecutionProvider', 'CPUExecutionProvider']
            # Simulate the old DirectML Split bug: huge exploded values
            dml_sess.run.return_value = [
                np.zeros((1, 6, 4, 2048, 336), np.float32),
                np.full((1, 6, 2, six_core.MODEL_SAMPLES), 10000.0, np.float32),
            ]
            cpu_sess = MagicMock()
            cpu_sess.get_providers.return_value = ['CPUExecutionProvider']

            def fake_session(path, sess_options=None, providers=None):
                if providers and any(isinstance(p, tuple) and p[0] == 'DmlExecutionProvider' for p in providers):
                    return dml_sess
                return cpu_sess

            with patch('six_engine.ort.get_available_providers', return_value=['DmlExecutionProvider', 'CPUExecutionProvider']), \
                 patch('six_engine.ort.InferenceSession', side_effect=fake_session), \
                 patch.object(six_engine.SixModel, '_try_openvino', return_value=(False, 'disabled in test')), \
                 patch.dict('os.environ', {'KARAOKE_SIX_BACKEND': 'auto'}):
                model = six_engine.SixModel(fake_core)
                self.assertEqual(model.backend_name, 'ort:cpu')
                self.assertIs(model.session, cpu_sess)

    def test_fast_asymmetric_window_left_pad_and_seek_reset(self):
        w = six_engine.SixWindow(
            left_packets=six_engine.FAST_LEFT_PACKETS,
            step_packets=six_engine.FAST_STEP_PACKETS,
            left_pad_start=True,
        )
        first_needed = six_engine.WINDOW_PACKETS - six_engine.FAST_LEFT_PACKETS  # 280
        windows = []
        for i in range(first_needed + six_engine.FAST_STEP_PACKETS):
            pkt = np.full((2, six_engine.PACKET_FRAMES), float(i + 1), np.float32)
            out = w.push(i * six_engine.PACKET_FRAMES, pkt)
            if out is not None:
                windows.append(out)
        self.assertEqual(len(windows), 2)
        # First window emits at frame=0 with 392 packets of zero left-padding
        self.assertEqual(windows[0][0], 0)
        self.assertEqual(windows[0][1].shape, (2, six_engine.WINDOW_PACKETS * six_engine.PACKET_FRAMES))
        self.assertEqual(float(windows[0][1][0, 0]), 0.0)
        self.assertEqual(float(windows[0][1][0, six_engine.FAST_LEFT_PACKETS * six_engine.PACKET_FRAMES]), 1.0)
        # Second window advances contiguously by FAST_STEP_PACKETS
        self.assertEqual(windows[1][0], six_engine.FAST_STEP_PACKETS * six_engine.PACKET_FRAMES)
        self.assertEqual(
            float(windows[1][1][0, six_engine.FAST_LEFT_PACKETS * six_engine.PACKET_FRAMES]),
            float(six_engine.FAST_STEP_PACKETS + 1),
        )

        # Simulate Seek Flush discontinuity (frame jumps forward)
        seek_start = 500_000 * six_engine.PACKET_FRAMES
        post = None
        for j in range(first_needed):
            pkt = np.full((2, six_engine.PACKET_FRAMES), float(900 + j), np.float32)
            out = w.push(seek_start + j * six_engine.PACKET_FRAMES, pkt)
            if j < first_needed - 1:
                self.assertIsNone(out)
            else:
                post = out
        self.assertIsNotNone(post)
        self.assertEqual(post[0], seek_start)
        self.assertEqual(float(post[1][0, 0]), 0.0)
        self.assertEqual(float(post[1][0, six_engine.FAST_LEFT_PACKETS * six_engine.PACKET_FRAMES]), 900.0)

    def test_serve_six_delay_config_and_seek_generation_drop(self):
        class SlowFastModel:
            left_packets = six_engine.FAST_LEFT_PACKETS
            step_packets = six_engine.FAST_STEP_PACKETS
            left_pad_start = True
            recommended_delay_ms = 5500
            deadline_ms = round(six_engine.FAST_STEP_PACKETS * six_engine.PACKET_FRAMES * 1000 / 44100)
            backend_name = 'dml:0'
            last_silent = False

            def __init__(self):
                self.calls = 0

            def separate(self, audio):
                self.calls += 1
                if self.calls == 1:
                    time.sleep(0.25)  # stay in-flight while discontinuity arrives
                return np.zeros((6, 2, six_core.MODEL_SAMPLES), np.float32)

        async def run():
            with tempfile.TemporaryDirectory() as folder:
                old_log_dir = os.environ.get('KARAOKE_LOG_DIR')
                os.environ['KARAOKE_LOG_DIR'] = folder
                model = SlowFastModel()
                server = asyncio.create_task(six_engine.serve_six(model, port=46247))
                await asyncio.sleep(0.2)
                try:
                    async with connect('ws://127.0.0.1:46247', origin=six_engine.ORIGIN, max_size=None) as sock:
                        self.assertEqual(await sock.recv(), 'ready:six')
                        self.assertEqual(await sock.recv(), 'delay:5500')
                        self.assertEqual(await sock.recv(), f'deadline:{model.deadline_ms}')
                        received_frames = []

                        async def reader():
                            async for msg in sock:
                                if isinstance(msg, bytes) and msg:
                                    received_frames.append(struct.unpack_from('<i', msg)[0])

                        rtask = asyncio.create_task(reader())
                        zero_pkt = np.zeros((2, six_engine.PACKET_FRAMES), np.float32).tobytes()
                        first_needed = six_engine.WINDOW_PACKETS - six_engine.FAST_LEFT_PACKETS
                        # Trigger window 0 (starts at frame 0, sleeps 0.25s in worker)
                        for i in range(first_needed):
                            await sock.send(six_engine.INPUT.pack(i * six_engine.PACKET_FRAMES, 4) + zero_pkt)
                        await asyncio.sleep(0.05)
                        # Send Seek Flush discontinuity while window 0 is still in-flight!
                        seek_frame = (first_needed + 512) * six_engine.PACKET_FRAMES
                        for j in range(first_needed):
                            await sock.send(six_engine.INPUT.pack(seek_frame + j * six_engine.PACKET_FRAMES, 4) + zero_pkt)
                        # Wait for post-seek window to finish
                        for _ in range(40):
                            if len(received_frames) >= six_engine.FAST_STEP_PACKETS:
                                break
                            await asyncio.sleep(0.05)
                        rtask.cancel()
                        try:
                            await rtask
                        except asyncio.CancelledError:
                            pass
                        self.assertEqual(len(received_frames), six_engine.FAST_STEP_PACKETS)
                        self.assertEqual(received_frames[0], seek_frame, 'stale pre-seek packets must be dropped')
                finally:
                    server.cancel()
                    try:
                        await server
                    except asyncio.CancelledError:
                        pass
                    if old_log_dir is None:
                        os.environ.pop('KARAOKE_LOG_DIR', None)
                    else:
                        os.environ['KARAOKE_LOG_DIR'] = old_log_dir

        asyncio.run(run())


if __name__ == '__main__':
    unittest.main()
