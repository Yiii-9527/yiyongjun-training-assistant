# 训练辅助发令与成绩播报音频

## 普通话成绩词库

`score-words.m4a` 取自 zh_syllabs 合集。源 MP3 的 SWAC_SPEAK_NAME 与 artist 均署名 Chen Wang 王琛。SWAC_COLL_COPYRIGHT 记录为 © 2013 Wang Chen, Lopez Hugo, Vion Nicolas。上游署名使用 Chen Wang、Hugo Lopez 和 Nicolas Vion。16 份源文件的 SWAC_COLL_LICENSE 均为 CC-BY-SA-3.0。录音与本项目改编词库按 CC BY-SA 3.0 Unported 提供。本许可适用于该录音及改编音频。[上游音节与署名](https://github.com/hugolpz/audio-cmn/tree/master/64k/syllabs) · [许可全文](https://creativecommons.org/licenses/by-sa/3.0/legalcode)

源文件名采用 `cmn-<拼音>.mp3`。以下哈希对应实际使用的原始 MP3 字节。音节“时”与“十”共用 shí 录音。

| 音节 | 源文件 SHA-256 | 改编后 16 kHz 帧数 |
|---|---|---:|
| ling2 | `7ded2a9e9ae04efeeddce909b8384dee7166362e89dfd65812502cc03d43a0a4` | 3120 |
| yi1 | `36540ca523dcddcfd1f09e59f1386f576dfe4142cd22494e49d82b604ca045c6` | 2480 |
| er4 | `708278953eff64ad7da0d5e711bc881744a9bb4fd6e2f622656ced7a0f68302f` | 3760 |
| san1 | `c4251f33b5e34a8d8aa5e6f9cf8e8ff0639828d9f14fcde3dd6be75426fe19a1` | 2320 |
| si4 | `43ff8ab53a70395966d5398f5c938a3283853a8ff1c6044dd8edadde77a3f01d` | 3600 |
| wu3 | `55ffb2c309ddc7de39165cc105d32719f143a62ebf43135b3674983d0bc15296` | 5680 |
| liu4 | `36f05dad76497653a14c62da23551390d45686f804bde4bbca5f4cca819ca3dd` | 3600 |
| qi1 | `3b80a1a84a92f357b8e8856312c20164b7db5e24b9fe04fe2d14fb4cb5dc8017` | 2640 |
| ba1 | `7130b5cadc1c890e3795fb877749ba3eedaa54efca989ce6c857637fb2378637` | 2400 |
| jiu3 | `d1a9643ed537ec61cdd0c4f7f73474f05eaeb06cbadf8bbd200b3bab4be480bb` | 5280 |
| shi2 | `49c925abf9a95291662ad0ec5ff8ce07dbb668f0bf4b2d0926f5a4241f3bc723` | 5672 |
| bai3 | `9b7d16b22bd5930d59693126d11d9ea1177a989ca21db68e501736d9e4ee8f21` | 3200 |
| qian1 | `89daf37184c9b83f3cbf8cc735551b0b97ef88d6d7fa418e5723159c6a4be47e` | 2720 |
| fen1 | `3ee92b1018da421224761fd513398dafb93d31b16634437ca8066c7cdc129f13` | 1920 |
| miao3 | `5c36b1a496d364d3b2058e2fead8f8409b648b23ba685ef7e6f071476c01889a` | 4640 |
| xiao3 | `4c66859e2e487a1f2882a28953e3167e9b8e9077855dd7f251b13034f6b3025d` | 4880 |

源 MP3 解码为单声道 16 kHz，裁去静音，按片段用两级 atempo 变速，倍率为 1 至 3.35。归一化限峰 0.88，带淡入淡出和片间静音，形成原 G.711 拼接词库。紧凑版按 80 帧窗口的均方根能量裁切，各侧保留最多 160 帧余量，再拼接为 57,912 帧，使用 libfdk_aac 编码为 14 kbit/s AAC-LC，封装 M4A。播放器按累计原始帧位置换算实际解码采样率，舍弃尾部编码填充。M4A 的 copyright 标签和测验设置页面均带有署名、来源、改编和许可信息。

## 英文口令

`ready.m4a` 使用 speak.js 的 eSpeak 1.45.04 离线合成。留存生成器的 Git blob 为 `614ed99fdecee1c4611cea5414623af169d8fe3d`，SHA-256 为 `d83ce9905647988e7496fed48f897564cab264580c77de4d3191cb794dd29898`。输入为 `Take your marks.`，内置共振峰语音 `en/en-us`，speed 150，pitch 43，amplitude 100，wordgap 0。生成的 WAV 经裁切、归一化、12 kHz PCM 中间格式及 16 kHz 单声道 16 kbit/s AAC-LC 转码。此处只分发合成口令。生成器使用 GNU GPL，eSpeak 作者 Jonathan Duddington 已明确其合成语音输出可自由使用。[speak.js](https://github.com/kripken/speak.js) · [作者对输出的说明](https://sourceforge.net/p/espeak/discussion/538920/thread/c6944a60/)

## 本地合成信号

短哨、长哨和最终发令均由项目使用数值振荡器生成，供逸泳君随小程序分发。三者均使用合成波形。

- `short-whistles.m4a` 包含三声各 140 ms 的短哨。16 kHz 源中间隔 2,150 帧，末尾保留 2,900 帧。
- `long-whistle.m4a` 包含一声 760 ms 的长哨和末尾 3,300 帧。两种哨音采用相同的 2,350 Hz 基频、74 Hz 幅度的 6 Hz 颤音及 110 Hz 起音滑频（30 ms 衰减常数）。三个正弦分量的频率比分别为 1、1.075 和 2，振幅分别为 0.47、0.23 和 0.09。包络为 15 ms 起、25 ms 落，经原 12 kHz 单声道 PCM 转为 16 kHz、12 kbit/s AAC-LC。
- `start.wav` 为本轮从零生成的 3,000 帧、12 kHz、单声道无符号 8 位 PCM。880 Hz 和 1,320 Hz 正弦振幅分别为 0.60 和 0.22。第 i 帧的线性包络为 `min(1, i/24, (2999-i)/144)`，PCM 字节为 `round(128 + 127 × 包络 × 两个正弦分量之和)`。时长 250 ms。波形不含第三方采样。

## 分发音频校验

| 文件 | 字节 | SHA-256 |
|---|---:|---|
| long-whistle.m4a | 2604 | `15338a362f1c6c1393cf7ec5504a573727498af93526fa9f02947c6e9d8a6f68` |
| ready.m4a | 3683 | `4d2653feede7fb6539614946aa16d6da90e7eb46d2cbdfd55ac76b18a6ed2db7` |
| score-words.m4a | 8187 | `691bb05d271a62617464e4006a5f6faa95be56140f3308ae0c721f3cddc65e41` |
| short-whistles.m4a | 2404 | `965055f23c8e2bef470895fd16efe1581080a8ed3d354ab5e2eb6469e852317a` |
| start.wav | 3044 | `426de1c16232bd7cb9a305997762947b4cb5eb1ff632b36007bca4ec07f909e1` |
