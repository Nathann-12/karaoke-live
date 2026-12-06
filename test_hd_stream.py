import unittest
import numpy as np
from hd_engine import WindowStream, PACKET_FRAMES, EDGE_PACKETS, STEP_PACKETS, WINDOW_PACKETS

class WindowStreamTests(unittest.TestCase):
    def test_windows_are_contiguous_and_emit_center_without_seams_or_time_shift(self):
        stream = WindowStream()
        windows = []
        for i in range(WINDOW_PACKETS + STEP_PACKETS):
            audio = np.full((2, PACKET_FRAMES), i, np.float32)
            ready = stream.push(i * PACKET_FRAMES, audio)
            if ready is not None:
                windows.append(ready)
        self.assertEqual(len(windows), 2)
        start0, audio0 = windows[0]
        start1, audio1 = windows[1]
        self.assertEqual(start0, EDGE_PACKETS * PACKET_FRAMES)
        self.assertEqual(start1, start0 + STEP_PACKETS * PACKET_FRAMES)
        self.assertEqual(audio0.shape, (2, WINDOW_PACKETS * PACKET_FRAMES))
        self.assertEqual(audio0[0, EDGE_PACKETS * PACKET_FRAMES], EDGE_PACKETS)
        self.assertEqual(audio1[0, EDGE_PACKETS * PACKET_FRAMES], EDGE_PACKETS + STEP_PACKETS)

    def test_discontinuity_discards_old_audio(self):
        stream = WindowStream()
        for i in range(WINDOW_PACKETS - 1):
            self.assertIsNone(stream.push(i * PACKET_FRAMES, np.ones((2, PACKET_FRAMES), np.float32)))
        self.assertIsNone(stream.push(999 * PACKET_FRAMES, np.zeros((2, PACKET_FRAMES), np.float32)))

if __name__ == '__main__':
    unittest.main()
