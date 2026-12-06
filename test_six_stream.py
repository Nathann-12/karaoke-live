import unittest
import numpy as np
from six_engine import SixWindow, PACKET_FRAMES, WINDOW_PACKETS, EDGE_PACKETS, STEP_PACKETS

class TestSixWindows(unittest.TestCase):
    def test_adjacent_windows_produce_continuous_centers(self):
        s = SixWindow()
        windows = []
        for i in range(WINDOW_PACKETS + STEP_PACKETS):
            result = s.push(i * PACKET_FRAMES, np.full((2, PACKET_FRAMES), i, np.float32))
            if result is not None: windows.append(result)
        self.assertEqual(len(windows), 2)
        self.assertEqual(windows[0][0], EDGE_PACKETS * PACKET_FRAMES)
        self.assertEqual(windows[1][0] - windows[0][0], STEP_PACKETS * PACKET_FRAMES)
        self.assertEqual(windows[1][1][0,EDGE_PACKETS * PACKET_FRAMES], EDGE_PACKETS + STEP_PACKETS)
    def test_discontinuity_resets_window(self):
        s = SixWindow()
        x=np.zeros((2,PACKET_FRAMES), np.float32)
        for i in range(WINDOW_PACKETS-1): self.assertIsNone(s.push(i*PACKET_FRAMES,x))
        self.assertIsNone(s.push(99999,x))
if __name__ == '__main__': unittest.main()
