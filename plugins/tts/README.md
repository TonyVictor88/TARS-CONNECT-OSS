# tts · 语音合成（Breeze TTS 2 + LoRA r4-500）

文本 → wav，带试听页。给 VIVIAN 发 QQ 语音条用（发送链路不在本插件职责内）。

## 依赖

| 项 | 值 |
|---|---|
| 推理引擎 | `breeze_infer.api` @ `http://127.0.0.1:9881`（OpenAI 兼容，返回裸 PCM 24kHz s16le，忙时 409） |
| 合并模型 | `E:/APPS/BreezeTTS2/runs/r4-000500`（LoRA rank 4，500 步合并） |
| 参考音档案 | `<AI_WORKSPACE> 条，热读） |
| 情绪映射 | `<AI_WORKSPACE> 档，热读） |
| 操作卡 | `<AI_WORKSPACE> |

引擎不在跑时，本插件所有接口返回 **200 + ready:false**（health）/ **503 engine_unavailable**（synth），
不会 500，也不会把离线伪装成错误红。

## 起引擎（本插件不负责起停）

```bash
cd E:/APPS/BreezeTTS2/breeze-tts
HF_HUB_OFFLINE=1 ../.venv/Scripts/python.exe -m breeze_infer.api \
  "E:/APPS/BreezeTTS2/runs/r4-000500" --host 127.0.0.1 --port 9881
```

## 环境变量（全部可选，只影响引擎寻址，不接受请求体注入）

| 变量 | 默认 |
|---|---|
| `TARS_TTS_ENDPOINT` | `http://127.0.0.1:9881` |
| `TARS_TTS_PROVIDER` | `breeze`（默认）\| `gpt-sovits`（只留接口位，未实现）\| `none`（离线占位） |
| `TARS_TTS_SOVITS_ENDPOINT` | `http://127.0.0.1:9881`（仅 provider=gpt-sovits 时用到；该分支未实现） |
| `TARS_TTS_REFS` | `<AI_WORKSPACE> |
| `TARS_TTS_EMOTIONS` | `<AI_WORKSPACE> |

## 路由

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/tts/health` | `{ok, engine, endpoint, ready, detail, model}`；引擎离线也 200 |
| GET | `/api/tts/voices` | `{items:[{id,label,lang,refAudioBytes}], default}`；档案读不到返回空数组 |
| GET | `/api/tts/audio?id=<id>` | 试听通道，`audio/wav` + `Cache-Control: no-store`；id 过两道门：严格正则 + 必须在本站签发索引内（启动时用输出目录存量回填），解析后还要做输出目录前缀校验，任一条不过一律 404 |
| POST | `/api/tts/synth` | 合成，需一次性 token（`{pluginId:"tts", action:"synth"}`） |

### `POST /api/tts/synth`

请求体（全部 JSON）：

```json
{ "text": "分析员，你终于回来了。", "voice": "warm", "emotion": "温柔", "speed": 1.0, "format": "wav" }
```

| 字段 | 规则 |
|---|---|
| `text` | 必填，去空白后 1–500 字；空 → `400 text_empty`；超长 → `400 text_too_long` |
| `voice` | 必须命中 `voices` 清单 id；未知 → `400 voice_unknown` |
| `emotion` | 命不中不报错，回退默认参考音（与工作台口径一致） |
| `speed` | 0.5–2.0，越界钳到边界并回 `clamped:true`。引擎无 speed 参数 ⇒ 折成 instruction 语速提示 |
| `format` | 只支持 `wav`，其它 → `400 unsupported_format` |
| `cfgScale` | 可选，默认取情绪配方的 `cfg_scale`（4），上限 20 |
| `seed` | 可选，默认 42 |

成功：`{ok:true, id, file, bytes, ms, engine, voice, emotion, durationSec, sampleRate, speed, clamped}`

失败语义（引擎 409 一律翻译成可重试，不透传、不吞 500）：

| 形状 | 含义 |
|---|---|
| `503 {reason:"engine_unavailable", ...}` | 引擎连不上 / 未就绪 |
| `503 {reason:"engine_busy", retryAfterMs:1500, ...}` | 引擎单请求锁被占（内部已按 40×1.5s 退避重试，仍忙才返回） |
| `502 {error:"engine_error"}` | 引擎返回非 200 其它状态 |
| `503 ref_audio_unavailable` / `503 refs_unavailable` | 参考音或档案缺失 |

### 安全

- 引擎地址只从环境变量读，**请求体传 URL 一律忽略**（防 SSRF）；
- 文件名 100% 由插件生成（时间戳 + `randomBytes(2)`），请求字段不参与任何路径拼接；
- `audio` 路由只接受严格正则的 id，落盘根固定在 `<repo>/runtime/tts/out/`；
- 请求体 ≤32KB；
- `instruction` **不接受请求体传入**：只由插件按「情绪表固定指令 + 固定语速档位词」拼，避免把用户原文拼进指令做语气改写/注入。

## 落盘

`<repo>/runtime/tts/out/tts-<yyyymmdd-hhmmss>-<4hex>.wav`

放 `runtime/` 而不是插件目录内：停用/删除插件时产物不跟着消失。

## 验

```bash
node tools/verify/plugin-check.mjs --id tts     # 必须 0 FAIL
```

上线：`POST /api/plugins/rescan` → `POST /api/plugins/tts/enabled {"enabled":true}`（两步都要先取 token，见 `docs/plugin-onboarding.md` §4.1）。

## 与任务书 / 主控补充口径的差异（均已报备）

1. 引擎实际是 **9881 Breeze TTS 2**，不是任务书写的旧 GPT-SoVITS 链路（旧链路当前无监听）。
2. `permissions` 补了 `api:register:post` —— 有 POST 路由却缺声明会在注册期 broken。
3. `actions[]` 补了 `synth`（family `tts`）—— `POST /api/tokens` 的 action 必须命中 manifest 声明的 family，否则 `400 action_not_declared`，写门永远拿不到 token。
4. 引擎忙按主控口径返回 `reason:"engine_busy" + retryAfterMs`，与 `engine_unavailable` 分开。
5. `audio` 路由额外做了「签发索引 + resolve 前缀校验」两道门（见上表）。
6. `audio` 路由的 `readOnly` 保持 `true`：**路由级** `readOnly` 是必填 boolean，只读 GET 就该是 `true`；
   `readOnly` 只许省略或 `false` 的是 **`actions[]` 那一层**（`docs/plugin-onboarding.md` §四原文）。
   实测在线 `GET /plugins/tts/ui.js` 200、`GET /api/tts/audio` 200，插件 `status:"ok"`，未 broken。
