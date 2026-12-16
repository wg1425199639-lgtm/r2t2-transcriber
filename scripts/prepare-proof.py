"""Prepare the optional offline proofreader at build time. Requires pypinyin==0.55.0."""
from hashlib import sha256
from importlib.metadata import distribution
from pathlib import Path
import subprocess
import sys
from pypinyin import pinyin, Style

out = Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)
source = 'https://huggingface.co/shibing624/macbert4csc-base-chinese'
revision = '615e6e09ef9a69ec487bc7c641ec3a311e2c11b9'
base = f'{source}/resolve/{revision}/onnx/'


def fetch(name, url, digest):
    file = out / name
    if not file.exists():
        subprocess.run(['curl', '-fLsS', '--retry', '2', '-o', str(file), url], check=True)
    if sha256(file.read_bytes()).hexdigest() != digest:
        raise SystemExit(f'Checksum mismatch: {file}')


fetch('model.onnx', base + 'model.onnx', 'a4d9d6807c0c8bc9d014462a728e7212315630c669a6bd670b653154391a73f3')
fetch('vocab.txt', base + 'vocab.txt', '45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c')
fetch('Apache-2.0.txt', 'https://www.apache.org/licenses/LICENSE-2.0.txt',
      'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30')
vocab = (out / 'vocab.txt').read_text(encoding='utf8').rstrip('\n').split('\n')
readings = [','.join(pinyin(c, style=Style.NORMAL, heteronym=True)[0])
            if len(c) == 1 and '一' <= c <= '鿿' else '' for c in vocab]
(out / 'pinyin.txt').write_text('\n'.join(readings) + '\n', encoding='utf8')
package = distribution('pypinyin')
license_text = package.read_text('licenses/LICENSE.txt') or package.read_text('LICENSE.txt')
if not license_text or package.version != '0.55.0':
    raise SystemExit('Install pypinyin==0.55.0 including its license')
(out / 'NOTICE.txt').write_text(
    f'MacBERT4CSC ONNX model and vocabulary (unmodified) by shibing624, Apache-2.0\n'
    f'{source}/tree/{revision}/onnx\nChinese readings generated with pypinyin 0.55.0\n'
    + license_text, encoding='utf8')
