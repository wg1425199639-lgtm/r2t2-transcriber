#!/bin/bash
# One-time optional installation. No recording or transcript is read by this script.
set -euo pipefail
umask 077
dest="${1:-$HOME/Library/Application Support/com.r2t2.transcriber/models/verification}"
mkdir -p "$dest"
tmp=$(mktemp -d "$dest/.setup.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
bin=sherpa-onnx-v1.12.23-osx-universal2-static-no-tts
model=sherpa-onnx-zipformer-ctc-zh-int8-2025-07-03
fetch() {
  if [[ -n "${VERIFIER_CACHE:-}" ]]; then
    cp "$VERIFIER_CACHE/$2.tar.bz2" "$2.tar.bz2"
  else
    curl -fLSs --retry 2 "https://github.com/k2-fsa/sherpa-onnx/releases/download/$1/$2.tar.bz2" -o "$2.tar.bz2"
  fi
  echo "$3  $2.tar.bz2" | shasum -a 256 -c -
}
fetch v1.12.23 "$bin" 6585223c9c1c3bfc8a0a43cac4f2ed23da32edd5097bc9b64bde33a3ab54ddc0
fetch asr-models "$model" f3ad1814fea34c407eab0cc3df6f6b625419ac9a60d8aebd8efe772a8e85ef67
tar -xjf "$bin.tar.bz2" "$bin/bin/sherpa-onnx-offline"
tar -xjf "$model.tar.bz2" "$model/model.int8.onnx" "$model/tokens.txt"
chmod 700 "$bin/bin/sherpa-onnx-offline"
mv "$model/model.int8.onnx" "$model/tokens.txt" "$bin/bin/sherpa-onnx-offline" "$dest/"
