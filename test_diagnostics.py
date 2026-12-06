import json
import tempfile
import unittest
from pathlib import Path
from diagnostics import Diagnostics, parse_telemetry

class DiagnosticsTests(unittest.TestCase):
    def test_only_allowlisted_metadata_is_written(self):
        with tempfile.TemporaryDirectory() as folder:
            log=Diagnostics('hd',directory=Path(folder))
            log.event('client',coverage=.75,signal=True,secret='ignore',audio=[1,2,3],mix=[0,1,1,1])
            data=json.loads(log.path.read_text(encoding='utf8'))
            self.assertEqual(data['coverage'],.75)
            self.assertEqual(data['mix'],[0,1,1,1])
            self.assertNotIn('audio',data)
            self.assertNotIn('secret',data)
            self.assertNotIn('track_title',data)
    def test_client_messages_are_bounded_and_validated(self):
        self.assertEqual(parse_telemetry('{"type":"telemetry","event":"audio","coverage":0.8,"audio":"secret"}'),{'event':'audio','coverage':.8})
        self.assertIsNone(parse_telemetry('x'*5000))
        self.assertIsNone(parse_telemetry('{"type":"bad"}'))
        self.assertIsNone(parse_telemetry('{broken'))
if __name__=='__main__': unittest.main()
