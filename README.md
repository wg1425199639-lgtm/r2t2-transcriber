# R2T2 Transcriber

面向新闻发布会、直播和长时间发言的 macOS 实时语音转写与字幕工作台。使用 `audio.cpp` 的 Metal GPU 后端，在 Apple Silicon 上运行 `Confucius4-R2T2` Q8_0 模型。支持系统声音和麦克风采集，并提供透明、无黑框、可鼠标穿透的置顶字幕。

## 核心功能

- **全离线转写**。模型下载完成后，音频采集、推理、记录和导出均在本机完成。
- **独立录音与实时转写**。桌面端按 160 ms 采集，模型默认按 320 ms 推理。先写入本地 PCM，转写积压时从录音追赶。两项参数都不代表出字延迟。
- **采集卡输入**。接好设备后刷新音源，选择 macOS 识别的音频设备。默认混合 1、2 路，也可单选一路。勾选「故障转内置麦」时，外部输入启动失败或断连后会尝试使用内置麦克风，切换可能有空档。没有独立音频输入的纯视频设备无法直接采集。
- **离线补转**。停止录音后，在主界面侧栏展开「会后补转」，按保存时间和时长选择录音。保留原件，在应用数据目录的「补转」下生成独立文本和分段时间轴。录音旁有同名现场日志时，还会尝试生成「两稿核对.txt」，标出可能需要回听的差异。时间范围仅对应整段，不能当作逐词时间戳。
- **单句悬浮字幕**。按 `⌘L` 显示透明字幕，可锁定鼠标穿透，方便在播放全屏画面时查看。
- **OBS 透明字幕源**。在 OBS 添加「浏览器」源，将 URL 设为 `http://127.0.0.1:47800/caption`。
- **动态热词**。热词与背景词合计最多 250 字，修改后在下个转写分段生效。可从表格直接粘贴多行姓名和专名。补转读取启动时保存的热词，建议提前核对。
- **重点打点与原声复核**。按 `⌘M` 为当前转写段落打点，Markdown 导出包含重点速览。点击时间戳可从对应的音频采样位置播放原声。
- **实时校对（试用）**。带校对模型的发行版默认开启。右侧每约 800 毫秒检查新转写的最近 80 个字符，使用本机 CPU 上的 [MacBERT4CSC](https://huggingface.co/shibing624/macbert4csc-base-chinese) 和读音筛选，优先处理高置信度同音、近音单字。信息不足时会跳过，可能漏改或误改，不能判定说话者实际发音或事实真伪。请将姓名、机构和专业词加入热词。
- **核对原文**。点虚线下划线字可还原，关闭「实时校对」可看原文并暂停检查。复制、TXT 和 Markdown 跟随当前视图。校对仅保留在本次窗口，重启恢复原始转写。原声、现场日志、悬浮字幕、OBS 字幕及会后补转保持原样。
- **清空记录**。右侧「清空记录」会在确认后移除当前显示的文字和打点，保留原声、现场日志、已导出文件和热词。录制不会中断，后续内容仍可复制和导出。
- **导出与复制范围**。连续录制时，历史段落仍留在工作台上。开始新录音后默认只导出及复制本次内容。如需合稿，请在导出区选择“全部可见记录”。这包括从上次启动恢复的可见文本。
- **离线补转背压**。当本地引擎忙时，等待传输恢复后再发送下一帧，录音写入保持独立。若连接中断或超时，保留原件及待恢复提示。

### 快速补转

1. 打开侧栏，在顶部确认版本为 v0.3.8。开始前请退出其他版本，避免连接到旧的调度服务。
2. 结束录音后，在「会后补转」里选取最近 50 条本地录音中的一条。异常中断的录音会标记「待恢复」。先核对当前热词，特别是姓名和机构名。
3. 点击「开始补转」。可查看进度并取消。补转期间无法同时开始录音，结束后自动切回实时引擎。
4. 点击「定位上次补转稿」查看结果。每次生成独立目录，位于 `~/Library/Application Support/com.r2t2.transcriber/data/补转/`。人名、数字、否定词和引语请对照原音核实。

镜像中的工具也可在应用退出后直接处理旧版保存的 .pcm 文件。补转逐段使用本机模型，遇到引擎处理失败会尝试原来的逐帧方式。手动选择原方式时，在镜像目录执行 `R2T2_RECOVERY=stream ./会后补转.command`。没有热词时，专名和同音字可能比现场稿错得更多。务必保留现场稿并核对原声。

## 安装与使用

### 方式一 · 下载 Release 安装镜像

1. 从 [GitHub Releases](https://github.com/wg1425199639-lgtm/r2t2-transcriber/releases/tag/v0.3.8) 下载并打开 `R2T2-Transcriber-v0.3.8-macos-arm64.dmg`，将 **R2T2 Transcriber.app** 拖到 **Applications**。发行包内置 Node.js、调度服务、采集工具、推理引擎及 VAD 模型。
2. 已有本地模型可跳过此步。首次使用时，在终端下载约 2.48 GB 的 Q8_0 权重。下载完成后即可离线使用。

   ```sh
   mkdir -p "$HOME/Library/Application Support/com.r2t2.transcriber/models" && curl -fL --retry 3 "https://huggingface.co/davidxifeng/Confucius4-R2T2-gguf/resolve/main/r2t2-q8_0.gguf" -o "$HOME/Library/Application Support/com.r2t2.transcriber/models/r2t2-q8_0.gguf.part" && mv "$HOME/Library/Application Support/com.r2t2.transcriber/models/r2t2-q8_0.gguf.part" "$HOME/Library/Application Support/com.r2t2.transcriber/models/r2t2-q8_0.gguf"
   ```

3. 本包使用本地临时签名，未经 Apple 公证。请核对发布页的 SHA-256 和下载来源。
4. 按所用音源，在「系统设置 → 隐私与安全性」授权「屏幕与系统音频录制」或「麦克风」。在应用中选择音源，按 `⌘R` 开始转写。

### 方式二 · 从源码构建

在 Apple Silicon Mac 上准备原生 arm64 Node.js 22、Rust、Xcode Command Line Tools、CMake 和 Ninja。以下命令从仓库根目录运行。

```sh
npm ci --prefix scheduler
npm ci --prefix app
git clone https://github.com/0xShug0/audio.cpp.git third_party/audio.cpp
git -C third_party/audio.cpp checkout 86d9355
cmake -S third_party/audio.cpp -B third_party/audio.cpp/build/macos-metal-release -G Ninja \
  -DCMAKE_BUILD_TYPE=Release -DENGINE_ENABLE_CUDA=OFF -DENGINE_ENABLE_VULKAN=OFF \
  -DENGINE_ENABLE_METAL=ON -DENGINE_ENABLE_OPENMP=OFF -DGGML_OPENMP=OFF \
  -DENGINE_ENABLE_LLAMAFILE=ON -DENGINE_ENABLE_NATIVE_CPU=ON -DGGML_METAL_EMBED_LIBRARY=ON \
  -DAUDIOCPP_DEPLOYMENT_BUILD=ON -DAUDIOCPP_MODEL_SET=custom -DAUDIOCPP_MODELS=confucius4_r2t2
cmake --build third_party/audio.cpp/build/macos-metal-release --parallel --target audiocpp_server
```

制作带实时校对的安装包时，在构建用 Python 环境中安装 `pypinyin==0.55.0`，执行 `python3 scripts/prepare-proof.py models/proof`。此步骤联网获取锁定版本的 ONNX 和词表，校验 SHA-256 并生成读音表。校对资源位于安装包内，应用运行时不下载。未准备该目录时仍可打包基础转写版。

将 Silero VAD 的 `silero_vad.onnx` 放到 `models/silero_vad.onnx`，用方式一的命令下载 ASR 权重，然后执行 `bash scripts/package-mac.sh`。安装镜像输出到 `app/src-tauri/target/release/bundle/dmg/`。打包时会根据二进制的构建目标设置最低 macOS 版本。

## 快捷键

| 快捷键 | 操作 |
| --- | --- |
| `⌘R` | 开始或停止转写 |
| `⌘L` | 显示或隐藏悬浮字幕 |
| `⌘M` | 切换当前转写段落的重点打点 |
| `⌘\` | 显示或隐藏侧边栏 |
| `⌘↓` | 跳到最新转写 |
| `⌘E` | 导出 Markdown |
| `⌘+` / `⌘-` | 增大或减小转写字号 |

## 架构

```text
采集层   Swift · ScreenCaptureKit / Core Audio AUHAL
           │ 裸 PCM · 16 kHz / Mono / int16 LE
           ▼
调度层   Node.js + TypeScript · Silero VAD · 分段、热词与记录
           ├── 本地 HTTP 流式传输 / SSE ── 推理层 · audio.cpp + Metal
           └── 本地 WebSocket ──────────── 界面层 · Tauri + React
```

## 许可证

项目源码采用 [MIT License](LICENSE)。第三方组件及模型权重适用各自的许可条款。
