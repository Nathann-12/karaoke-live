"""Sandbox check with a MUSDB reference excerpt; not an instrument-specific quality benchmark."""
import os, subprocess, tempfile, time
from pathlib import Path
import numpy as np
from six_engine import SixModel, prepare_model, WINDOW_PACKETS, PACKET_FRAMES, MODEL_SAMPLES

source=Path(os.environ.get('KARAOKE_MUSDB_SAMPLE') or Path(tempfile.gettempdir())/'karaoke-musdb-benchmark'/'sample.stem.mp4')
def decode(n):
    raw=subprocess.check_output(['ffmpeg','-v','error','-i',str(source),'-map',f'0:a:{n}','-t','7.8',
                                 '-ar','44100','-ac','2','-f','f32le','-'])
    return np.frombuffer(raw,np.float32).reshape(-1,2).T.copy()
reference=[decode(i) for i in range(1,5)]
length=min(min(x.shape[1] for x in reference),MODEL_SAMPLES)
mix=sum(x[:,:length] for x in reference)
audio=np.zeros((2,WINDOW_PACKETS*PACKET_FRAMES),np.float32); audio[:,:length]=mix
model=SixModel(prepare_model())
started=time.perf_counter(); stems=model.separate(audio); elapsed=time.perf_counter()-started
def sdr(a,b): return 10*np.log10((np.sum(a*a)+1e-12)/(np.sum((a-b)**2)+1e-12))
print('CPU inference:',round(elapsed,2),'s; output:',stems.shape,flush=True)
for index,name in [(0,'drums'),(1,'bass'),(2,'vocals')]:
    ref=reference[{0:0,1:1,2:3}[index]][:,:length]
    print(name,round(float(sdr(ref,stems[index,:,:length])),2),'dB',flush=True)
assert stems.shape==(6,2,MODEL_SAMPLES) and np.isfinite(stems).all()
