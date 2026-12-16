#!/bin/zsh
set -eu
umask 077
base="${R2T2_SUPPORT:-$HOME/Library/Application Support/com.r2t2.transcriber}"
app="${R2T2_APP:-${0:A:h}/R2T2 Transcriber.app}"
[[ -d "$app" ]] || app="/Applications/R2T2 Transcriber.app"
res="$app/Contents/Resources"
[[ -x "$res/bin/node" ]] || { echo "请将本工具放在新版 R2T2 Transcriber.app 旁边。"; exit 1; }
check_idle() {
  if /usr/bin/nc -z 127.0.0.1 47800 || /usr/bin/nc -z 127.0.0.1 19488; then
    echo "请先退出正在运行的转写程序，再补转。"; exit 1
  fi
}
check_idle
src="${1:-}"
if [[ -z "$src" ]]; then
  mkdir -p "$base/data/sessions"
  src=$(/usr/bin/osascript - "$base/data/sessions" <<'OSA'
on run argv
  return POSIX path of (choose file with prompt "按修改时间选择要补转的 .pcm 录音" default location (POSIX file (item 1 of argv)))
end run
OSA
)
fi
[[ "$src" == *.pcm && -s "$src" ]] || { echo "需要非空的 .pcm 录音。"; exit 1; }
src="${src:A}"
export ASR_MODEL_PATH="${ASR_MODEL_PATH:-$base/models/r2t2-q8_0.gguf}"
export VAD_MODEL_PATH="$res/models/silero_vad.onnx" ASR_SERVER_PATH="$res/bin/audiocpp_server"
[[ -f "$ASR_MODEL_PATH" ]] || { echo "未找到模型 $ASR_MODEL_PATH"; exit 1; }
mkdir -p "$base/data/补转"
zmodload zsh/system
lockfile="$base/data/补转/.recovery.lock"
touch "$lockfile"
if ! zsystem flock -t 0 -f lockfd "$lockfile"; then
  echo "已有补转任务正在运行，请等待它完成。"; exit 1
fi
check_idle
export DATA_DIR="$(mktemp -d "$base/data/补转/$(date +%Y%m%d-%H%M%S)-XXXXXXXX")"
[[ ! -f "$base/data/hotwords.json" ]] || cp "$base/data/hotwords.json" "$DATA_DIR/"
echo "正在本地补转，结果将写入 $DATA_DIR"
cd "$res/scheduler"
mode="${R2T2_RECOVERY:-fast}"
if [[ "$mode" == fast && -f dist/retranscribe.js ]]; then
  echo "正在按停顿分段，使用本机模型快速识别。"
  echo "建议保留现场稿，按时间轴核听人名、专有名词和数字。"
  if "$res/bin/node" dist/retranscribe.js "$src" >"$DATA_DIR/快速运行日志.txt" 2>&1; then
    echo "$DATA_DIR/补转稿.txt"
  else
    code=$?
    if (( code >= 128 || code == 2 )); then
      echo "已停止补转，请检查快速运行日志。原录音未改动。"; exit "$code"
    fi
    echo "快速补转未完成，自动改用原版逐帧识别。"
    mode=stream
  fi
else
  mode=stream
fi
if [[ "$mode" == stream ]]; then
check_idle
"$res/bin/node" dist/main.js --source "file:$src" --fast --exit-on-eof >"$DATA_DIR/运行日志.txt" 2>&1 || {
  echo "补转未完成，原录音未改动，请检查运行日志。"; exit 1
}
if ! "$res/bin/node" --input-type=module 2>>"$DATA_DIR/运行日志.txt" <<'JS'
import {exportSession} from "./dist/export.js";
const result = await exportSession({format:"txt",sessionId:"latest",outputPath:process.env.DATA_DIR+"/补转稿.txt"});
if (!result.content.trim()) throw Error("未识别到语音");
console.log(result.path);
JS
then
  rm -f "$DATA_DIR"/sessions/*.pcm
  echo "未能导出有效文字，请确认录音中有讲话并检查运行日志。原录音和待恢复标记已保留。"
  exit 1
fi
rm -f "$DATA_DIR"/sessions/*.pcm
fi
if [[ "${src:h}" == "$base/data/sessions" && -f "${src:r}.pending" ]]; then
  mv -n "${src:r}.pending" "$DATA_DIR/已补转.pending"
fi
[[ $# -gt 0 ]] || open "$DATA_DIR"
