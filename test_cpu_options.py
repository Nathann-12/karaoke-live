import unittest
import numpy as np
from unittest.mock import patch
import six_engine

class CPUOptionsTests(unittest.TestCase):
    def test_default_respects_available_threads_and_disables_spinning(self):
        with patch('six_engine.os.cpu_count',return_value=2), patch('six_engine.ort.InferenceSession') as create:
            six_engine.SixModel('test.onnx')
            opts=create.call_args.kwargs['sess_options']
            self.assertEqual(opts.intra_op_num_threads,2)
            self.assertEqual(opts.get_session_config_entry('session.intra_op.allow_spinning'),'0')
    def test_explicit_threads_are_bounded(self):
        with patch('six_engine.os.cpu_count',return_value=4), patch.dict('os.environ',{'KARAOKE_CPU_THREADS':'999'}), patch('six_engine.ort.InferenceSession') as create:
            six_engine.SixModel('test.onnx')
            self.assertEqual(create.call_args.kwargs['sess_options'].intra_op_num_threads,4)
    def test_exact_silence_skips_model_without_affecting_output_shape(self):
        with patch('six_engine.ort.InferenceSession') as create:
            model=six_engine.SixModel('test.onnx')
            audio=np.zeros((2,six_engine.WINDOW_PACKETS*six_engine.PACKET_FRAMES),np.float32)
            result=model.separate(audio)
            self.assertEqual(result.shape,(6,2,six_engine.MODEL_SAMPLES))
            self.assertFalse(result.any())
            create.return_value.run.assert_not_called()
    def test_soft_audible_signal_is_not_classified_as_silence(self):
        with patch('six_engine.ort.InferenceSession') as create:
            model=six_engine.SixModel('test.onnx')
            audio=np.zeros((2,six_engine.WINDOW_PACKETS*six_engine.PACKET_FRAMES),np.float32)
            audio[0,1]=0.00002
            create.return_value.run.return_value=[np.zeros((1,6,2,six_engine.MODEL_SAMPLES),np.float32)]
            model.separate(audio)
            create.return_value.run.assert_called_once()
if __name__=='__main__': unittest.main()
