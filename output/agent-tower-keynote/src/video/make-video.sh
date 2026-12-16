#!/bin/bash
# Record every slide on two headless browsers, join the clips, add narration and subtitles.
set -uo pipefail
V=/tmp/deck8f/video
PW=/tmp/deck8f/pw
TTS=/tmp/deck8f/tts
OUT=/home/tower/Work/shitian/.worktrees/at/8f293823/output/agent-tower-keynote
TL=$V/timeline.json
mkdir -p $V/segs
SPLIT=$(python3 - "$TL" <<'PY'
import json, sys
tl = json.load(open(sys.argv[1]))
a, b, fa, fb = [], [], 0, 0
for s in sorted(tl['slides'], key=lambda s: -s['frames']):
    if fa <= fb: a.append(s['slide']); fa += s['frames']
    else: b.append(s['slide']); fb += s['frames']
print(','.join(map(str, sorted(a))), ','.join(map(str, sorted(b))), fa, fb)
PY
)
read A B FA FB <<< "$SPLIT"
echo "$(date +%T) browser 1 slides $A ($FA frames); browser 2 slides $B ($FB frames)"
cd $PW
node render.mjs $TL $V/segs "$A" --port=9333 2>&1 | sed -u 's/^/[b1] /' &
PA=$!
node render.mjs $TL $V/segs "$B" --port=9334 2>&1 | sed -u 's/^/[b2] /' &
PB=$!
wait $PA; RA=$?
wait $PB; RB=$?
echo "$(date +%T) recorders finished ($RA, $RB)"
for i in $(seq 1 17); do f=$(printf '%s/segs/seg-%02d.mp4' $V $i); [ -f "$f" ] || { echo "missing $f"; exit 1; }; echo "file '$f'"; done > $V/segs/list.txt
ffmpeg -y -loglevel error -f concat -safe 0 -i $V/segs/list.txt -c copy $V/video.mp4 || exit 1
# two-pass loudness normalisation of the narration to -16 LUFS
MEAS=$(ffmpeg -hide_banner -i $TTS/narration.wav -af "highpass=f=70,loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json" -f null - 2>&1 | python3 -c "import sys,re,json; t=sys.stdin.read(); d=json.loads(t[t.rindex('{'):t.rindex('}')+1]); print(':'.join(f'measured_{k}={d[v]}' for k,v in [('I','input_i'),('TP','input_tp'),('LRA','input_lra'),('thresh','input_thresh')])+f\":offset={d['target_offset']}\")")
echo "loudness: $MEAS"
ffmpeg -y -loglevel error -i $TTS/narration.wav -af "highpass=f=70,loudnorm=I=-16:TP=-1.5:LRA=11:$MEAS:linear=true,aresample=48000" -ar 48000 -ac 2 -c:a pcm_s16le $V/narration-48k.wav || exit 1
ffmpeg -y -loglevel error -i $V/video.mp4 -i $V/narration-48k.wav -i $TTS/subtitles.srt \
  -map 0:v -map 1:a -map 2:s -c:v copy -c:a aac -b:a 192k -c:s mov_text \
  -metadata:s:a:0 language=eng -metadata:s:s:0 language=eng -metadata:s:s:0 title=English \
  -metadata title="Agent Tower: the command center for your AI coding agents" \
  -movflags +faststart $OUT/agent-tower-keynote-video.mp4 || exit 1
cp $TTS/subtitles.srt $OUT/agent-tower-keynote-video.srt
ffprobe -v error -show_entries format=duration,size:stream=codec_name,width,height,r_frame_rate,sample_rate -of compact $OUT/agent-tower-keynote-video.mp4
echo "$(date +%T) done"
