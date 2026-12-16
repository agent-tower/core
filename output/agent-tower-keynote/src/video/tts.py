import json, time
import soundfile as sf
from kokoro_onnx import Kokoro
k = Kokoro('/w/models/kokoro-v1.0.onnx', '/w/models/voices-v1.0.bin')
script = json.load(open('/w/script.json'))
voice, speed = script.get('voice', 'af_heart'), script.get('speed', 1.0)
rows = []
t0 = time.time()
for si, slide in enumerate(script['slides'], 1):
    for li, line in enumerate(slide['lines'], 1):
        text = line[1] if isinstance(line, list) else line
        samples, sr = k.create(text, voice=voice, speed=speed, lang='en-us')
        fn = f'out/s{si:02d}-{li:02d}.wav'
        sf.write('/w/' + fn, samples, sr)
        rows.append({'slide': si, 'line': li, 'file': fn, 'sec': round(len(samples) / sr, 3), 'sr': sr, 'text': text})
        print(f'{si:2}.{li} {len(samples)/sr:5.2f}s  {text}', flush=True)
json.dump(rows, open('/w/out/lines.json', 'w'), indent=1)
print('total speech', round(sum(r['sec'] for r in rows), 1), 's; took', round(time.time() - t0, 1), 's')
