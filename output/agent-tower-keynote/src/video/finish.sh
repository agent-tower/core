#!/bin/bash
# Join the 17 slide clips and add the narration and subtitles (narration-48k.wav must exist).
set -uo pipefail
V=/tmp/deck8f/video
TTS=/tmp/deck8f/tts
OUT=/home/tower/Work/shitian/.worktrees/at/8f293823/output/agent-tower-keynote
for i in $(seq 1 17); do f=$(printf '%s/segs/seg-%02d.mp4' $V $i); [ -f "$f" ] || { echo "missing $f"; exit 1; }; echo "file '$f'"; done > $V/segs/list.txt
ffmpeg -y -loglevel error -f concat -safe 0 -i $V/segs/list.txt -c copy $V/video.mp4 || exit 1
ffmpeg -y -loglevel error -i $V/video.mp4 -i $V/narration-48k.wav -i $TTS/subtitles.srt \
  -map 0:v -map 1:a -map 2:s -c:v copy -c:a aac -b:a 192k -c:s mov_text \
  -metadata:s:a:0 language=eng -metadata:s:s:0 language=eng -metadata:s:s:0 title=English \
  -metadata title="Agent Tower: the command center for your AI coding agents" \
  -movflags +faststart $OUT/agent-tower-keynote-video.mp4 || exit 1
cp $TTS/subtitles.srt $OUT/agent-tower-keynote-video.srt
ffprobe -v error -show_entries format=duration,size -of compact $OUT/agent-tower-keynote-video.mp4
echo "$(date +%T) done"
