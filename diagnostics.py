"""Bounded diagnostic metadata; never store samples, captions, titles or URLs."""
import json
import math
import os
import uuid
from datetime import datetime
from pathlib import Path

NUMERIC={'coverage','missed','buffered_bytes','sample_rate','inference_ms','queue_depth',
         'frame','expected_frame','delay_ms','video_fps','video_queue','window_ms','send_ms'}
BOOLEAN={'signal','sync_video','ready','silence'}
ALLOWED_BACKENDS={'dml:0','dml:1','openvino:cpu','ort:cpu','ort:full'}
ALLOWED_EVENTS={'started','audio','mix','playing','stopped','video','video_error','video_stopped','transport_error'}

def clean_fields(data):
    result={}
    for key in NUMERIC:
        value=data.get(key)
        if type(value) in (int,float) and math.isfinite(value): result[key]=value
    for key in BOOLEAN:
        if type(data.get(key)) is bool: result[key]=data[key]
    backend=data.get('backend')
    if type(backend) is str and backend in ALLOWED_BACKENDS:
        result['backend']=backend
    mix=data.get('mix')
    if isinstance(mix,list) and len(mix) in (4,6) and all(type(x) in (int,float) and math.isfinite(x) and 0<=x<=1 for x in mix):
        result['mix']=mix
    et=data.get('error_type')
    if type(et) is str and 0<len(et)<=64 and et.isidentifier():
        result['error_type']=et
    return result

def parse_telemetry(raw):
    if not isinstance(raw,str) or len(raw)>2048: return None
    try: data=json.loads(raw)
    except (ValueError,TypeError): return None
    if not isinstance(data,dict) or data.get('type')!='telemetry' or data.get('event') not in ALLOWED_EVENTS: return None
    return {'event':data['event'],**clean_fields(data)}

class Diagnostics:
    def __init__(self,mode,directory=None):
        directory=Path(directory) if directory is not None else Path(os.environ.get('KARAOKE_LOG_DIR') or Path(__file__).with_name('logs'))
        try:
            directory.mkdir(parents=True,exist_ok=True)
        except OSError:
            pass
        now=datetime.now().astimezone()
        self.session=uuid.uuid4().hex[:10]
        self.path=directory/f"{now:%Y%m%d-%H%M%S}-{mode}-{self.session}.jsonl"
        self.mode=mode
    def event(self,event,**fields):
        entry={'time':datetime.now().astimezone().isoformat(timespec='milliseconds'),
               'session':self.session,'mode':self.mode,'event':event,**clean_fields(fields)}
        try:
            with self.path.open('a',encoding='utf8') as file: file.write(json.dumps(entry,ensure_ascii=False,allow_nan=False)+'\n')
        except OSError:
            pass
