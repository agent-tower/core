import json, sys
import soundfile as sf
from kokoro_onnx import Kokoro
si, li = int(sys.argv[1]), int(sys.argv[2])
k = Kokoro('/w/models/kokoro-v1.0.onnx', '/w/models/voices-v1.0.bin')
script = json.load(open('/w/script.json'))
line = script['slides'][si - 1]['lines'][li - 1]
text = line[1] if isinstance(line, list) else line
samples, sr = k.create(text, voice=script['voice'], speed=script['speed'], lang='en-us')
sf.write(f'/w/out/s{si:02d}-{li:02d}.wav', samples, sr)
rows = json.load(open('/w/out/lines.json'))
for r in rows:
    if r['slide'] == si and r['line'] == li:
        r['sec'], r['text'] = round(len(samples) / sr, 3), text
json.dump(rows, open('/w/out/lines.json', 'w'), indent=1)
print(si, li, round(len(samples) / sr, 2), text)
