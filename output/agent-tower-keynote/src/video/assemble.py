# Place every narration line on one timeline, size each slide to fit its speech and animations,
# and write narration.wav, timeline.json (frames per slide) and subtitles.srt.
import json, math
import numpy as np
import soundfile as sf

FPS, SR = 30, 24000
LEAD, TAIL, GAP = 0.9, 0.8, 0.32
DISPLAY = {"Nobody had to type, continue.": "Nobody had to type “continue”."}
script = json.load(open('/w/script.json'))
rows = {(r['slide'], r['line']): r for r in json.load(open('/w/out/lines.json'))}

def trim(x, thr=10 ** (-48 / 20)):
    idx = np.where(np.abs(x) > thr)[0]
    if len(idx) == 0:
        return x
    return x[max(0, idx[0] - int(0.015 * SR)): min(len(x), idx[-1] + int(0.05 * SR))]

def wrap(text, width=46):
    if len(text) <= width:
        return text
    words, best = text.split(), None
    for k in range(1, len(words)):
        a, b = ' '.join(words[:k]), ' '.join(words[k:])
        score = max(len(a), len(b))
        if best is None or score < best[0]:
            best = (score, a + '\n' + b)
    return best[1]

def stamp(s):
    ms = int(round(s * 1000))
    return f'{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d},{ms % 1000:03d}'

t, parts, cues, slides = 0.0, [], [], []
for si, slide in enumerate(script['slides'], 1):
    cur = slide.get('lead', LEAD)
    for li, line in enumerate(slide['lines'], 1):
        pause = line[0] if isinstance(line, list) else (GAP if li > 1 else 0.0)
        cur += pause
        r = rows[(si, li)]
        x, sr = sf.read('/w/' + r['file'], dtype='float32')
        assert sr == SR, sr
        x = trim(x)
        parts.append((t + cur, x))
        cues.append([t + cur, t + cur + len(x) / SR, DISPLAY.get(r['text'], r['text'])])
        cur += len(x) / SR
    speech_end = cur
    frames = math.ceil(max(cur + slide.get('tail', TAIL), slide.get('min', 0)) * FPS)
    slides.append({'slide': si, 'start': round(t, 4), 'frames': frames, 'dur': round(frames / FPS, 4), 'speechEnd': round(speech_end, 3)})
    t += frames / FPS

total = t
out = np.zeros(int(math.ceil(total * SR)) + SR, dtype=np.float32)
for st, x in parts:
    i = int(round(st * SR))
    out[i:i + len(x)] += x
out = out[:int(round(total * SR))]
sf.write('/w/narration.wav', out, SR, subtype='FLOAT')

# subtitle cues: keep each up a little after speech, never overlapping the next one
with open('/w/subtitles.srt', 'w') as f:
    for n, (a, b, text) in enumerate(cues, 1):
        nxt = cues[n][0] if n < len(cues) else total
        end = min(b + 0.35, nxt - 0.05)
        f.write(f'{n}\n{stamp(a)} --> {stamp(end)}\n{wrap(text)}\n\n')

json.dump({'fps': FPS, 'total': round(total, 4), 'frames': sum(s['frames'] for s in slides), 'slides': slides}, open('/w/timeline.json', 'w'), indent=1)
peak = float(np.max(np.abs(out)))
print(f'total {total:.2f}s ({int(total // 60)}:{total % 60:04.1f}), frames {sum(s["frames"] for s in slides)}, peak {20 * math.log10(peak):.1f} dBFS')
for s in slides:
    print(f"  slide {s['slide']:2}  start {s['start']:7.2f}  dur {s['dur']:6.2f}  speech ends {s['speechEnd']:6.2f}")
