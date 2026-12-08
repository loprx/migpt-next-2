# MiGPT-Next 增强版

让小爱音箱接上大模型（豆包、DeepSeek、ChatGPT 等都可以），让它更聪明。

> 基于 [MiGPT-Next](https://github.com/idootop/migpt-next) 二次开发。官方版已停止维护，本版新增了防抢话、联网搜索、保留小爱原生回答、网络代理、非流式问答等亮点。

## 它能做什么？

- ✅ 小爱能回答的问题，让小爱自己答（不打断）
- ✅ 小爱答不上来的，自动交给大模型（比如豆包）回答
- ✅ 问「今天天气」「最新新闻」这类实时问题，会自动联网搜索
- ✅ 可以自定义：比如听到「开灯」就去开你家的灯

## 快速开始（Docker）

Docker 可以把整个运行环境打包成「镜像」，你只需要装好 Docker，不用自己配置 Node.js 等环境，Windows / macOS / NAS 都能用同一套命令，最省心。

**第 1 步：安装 Docker**
- Windows / macOS：去官网下载安装 [Docker Desktop](https://www.docker.com/products/docker-desktop/)；
- NAS（飞牛、群晖等）：在系统自带的「Docker」或「Container Manager」应用中心里启用即可；
- 装好后在命令行输入 `docker -v`，能输出版本号就说明安装成功。

**第 2 步：下载本仓库代码**

```shell
git clone http://github.com/whBettering/migpt-next-2

cd migpt-next-2
```

> 不会用命令行？也可以直接在 GitHub 页面右上角 **Download ZIP** 下载后解压。

**第 3 步：修改配置 `config.js`**

在根目录打开 `config.js`，按注释把下面三处改成你自己的：

```js
export default {
  speaker: {
    userId: "你的小米ID（一串数字）",
    password: "你的小米密码",
    did: "小爱音箱在米家里显示的名字",
  },
  openai: {
    baseURL: "模型地址，例如 https://ark.cn-beijing.volces.com/api/v3",
    apiKey: "你的 API Key",
    model: "模型名，例如豆包 ep-2026xxxxx",
  },
};
```

**第 4 步：构建镜像并运行**

在仓库根目录依次执行下面三条命令（首次使用需先执行第一、二条）：

```shell
pnpm install && pnpm build   # 首次使用：安装依赖、生成产物
docker build -f Dockerfile.local -t migpt-next:local .   # 打包成镜像
docker run -it --rm -v $(pwd)/config.js:/app/config.js migpt-next:local   # 运行
```

这几条命令在做什么（不理解可跳过）：
- `docker build ... -t migpt-next:local .`：把当前目录打包成一个名为 `migpt-next:local` 的镜像；
- `docker run ... -v $(pwd)/config.js:/app/config.js`：把外面的 `config.js` 映射进容器。这样以后改配置**不用重新打包**，改完重启即可。

**第 5 步：日常操作**
- 停止运行：在终端按 `Ctrl + C`；
- 改完配置后重跑：直接再执行第 4 步的 `docker run` 命令即可；
- 想 24 小时后台常驻：把 `docker run` 改成 `docker run -d --restart=always -v $(pwd)/config.js:/app/config.js migpt-next:local`（去掉 `-it --rm`，加 `-d --restart=always`），这样服务会在后台一直运行，设备重启后也会自动拉起。

> 💡 想让它联网回答实时问题？在 `config.js` 里把 `openai.webSearch.enabled` 设为 `true` 即可。

## 直接用现成镜像（不用自己构建）

本仓库已配置 GitHub Actions：推送版本 tag 后自动构建 **多架构镜像（amd64 + arm64）** 并发布到 GitHub 容器仓库。**你不需要装 Node.js，也不需要 `pnpm build`**，装好 Docker 拉下来就能跑。

发布的是 **HTTP API 服务版**镜像：凭据经环境变量注入（`MI_*` / `API_TOKEN` /
`PORT` 等身份与部署必需项），**运行时行为配置（模型地址、Key、联网/高德/行情
开关、提示词、地区、词表等）在部署后的控制台「设置」页填写**，存
`/data/settings.db`，优先级为 环境变量 > 设置页 > 代码默认值——不再有运行期
配置文件。接口统一挂在 `/api` 下（`/api/health`、`/api/say`、`/api/ask`），页面挂在 `/`——适合给其他程序（Home Assistant、自建脚本、智能体）调用，也能直接在浏览器里打开控制台。

要用子路径（例如反向代理把服务挂在 `https://example.com/migpt`），设环境变量 `BASE_PATH=/migpt` 即可：页面变成 `/migpt/`，接口变成 `/migpt/api/…`，**不需要重新构建镜像**。不设默认就是 `/`。

**第 1 步：拉取镜像**

```shell
docker pull ghcr.io/loprx/migpt-next-2:edge
```

> 标签说明：`:edge` 是手动构建的最新版本（当前可用）；发过 `v` 开头的版本 tag 之后才会出现 `:latest` 和 `:1.2.3` 这类版本号标签。

**第 2 步：运行**

```shell
docker run -d --restart=always \
  -p 3000:3000 \
  -v migpt-data:/data \
  -e MI_USER_ID="你的小米ID" \
  -e MI_PASSWORD="你的小米密码" \
  -e MI_DID="小爱音箱在米家里显示的名字" \
  -e OPENAI_BASE_URL="https://ark.cn-beijing.volces.com/api/v3" \
  -e OPENAI_API_KEY="你的模型 API Key" \
  -e OPENAI_MODEL="模型名或接入点" \
  -e API_TOKEN="自定一个调用口令" \
  ghcr.io/loprx/migpt-next-2:edge
```

各参数的含义：
- `-v migpt-data:/data`：保存小米登录凭证缓存，重启后不用重新登录（**建议保留**）；
- `API_TOKEN`：调用 `/api/say`、`/api/ask` 时需要带 `Authorization: Bearer <口令>`；不设则不鉴权，公网部署务必设一个。控制台登录成功后服务端会种一条 `HttpOnly` Cookie（默认 7 天免重登），页面不再持有凭据值；
- 想用 `passToken` 登录（密码登录触发安全验证时）：去掉 `MI_USER_ID` / `MI_PASSWORD`，改传 `-e MI_PASS_TOKEN="..."`。

**第 3 步：确认它在正常工作**

```shell
curl http://localhost:3000/api/health
```

返回 `{"ok":true,...}` 表示音箱通道已连上。如果凭据没给全，服务**不会崩溃**，而是照常启动并在 `missingEnv` 里列出缺哪些变量——照着补 `-e` 重启即可。

**第 4 步：调用接口**

```shell
# 让音箱直接说一段话
curl -X POST http://localhost:3000/api/say \
  -H "Authorization: Bearer 你的API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"text":"该睡觉啦"}'

# 问一句，模型回答后由音箱播出来（speak:false 则只返回文字不播报）
curl -X POST http://localhost:3000/api/ask \
  -H "Authorization: Bearer 你的API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"text":"今天有什么新闻"}'
```

**可用版本**：`:edge`（手动构建的最新版，现在就能用）、`:sha-xxxxxxxx`（某次提交的构建）、`:latest` 和 `:1.2.3`（打完 `v` tag 发布后才有）。

> 🇨🇳 **国内网络说明**：`ghcr.io` 在部分地区直连较慢或超时，拉取时可能需要开代理或给 Docker 配加速。
>
> 公共镜像站（如 `ghcr.m.daocloud.io`）只同步部分知名仓库，**本仓库的镜像实测拉不到**，所以这里只给官方地址。如果你在国内拉取困难，建议用下面的「自己发布镜像」把镜像发布到阿里云 ACR 等国内仓库，或自己给 Docker 配好代理。

### 自己发布镜像

如果你 Fork 了本仓库、想发布到自己的账号下：

1. 不用改仓库设置。workflow 里已经声明了 `permissions: packages: write`，仓库默认的只读权限不影响它推送镜像（本仓库实测在默认 `read` 下构建推送成功）。
2. 打 tag 推送即可触发构建：

   ```shell
   git tag v1.2.3 && git push origin v1.2.3
   ```

   也可以到 **Actions → Publish Docker image → Run workflow** 手动构建一次（默认标签 `edge`）。
3. 镜像默认对外公开（本仓库已用匿名拉取验证过）。如果你的 Fork 发布后别人拉不到，到个人主页 **Packages → 该镜像 → Package settings → Change visibility → Public** 改成公开。

镜像地址规则：`ghcr.io/<你的GitHub用户名>/migpt-next-2:<标签>`（ghcr 要求用户名和仓库名全小写）。

想发到阿里云 ACR 等国内仓库，改 `.github/workflows/docker-publish.yml` 顶部的 `REGISTRY` / `IMAGE_NAME` 两个变量，并把登录步骤换成该仓库的用户名密码 secret 即可。

## 其他部署方式

**本项目以 Docker 部署为主**，Windows / macOS / Linux / NAS 通用。如果你不想用 Docker，也有以下方式：

- **飞牛 NAS（fnOS）**：飞牛自带「Docker」应用。把代码放进 NAS（比如 `/vol1/docker/migpt-next`），改好 `config.js`，然后在飞牛的 Docker 应用里「构建镜像 + 创建容器」即可（就是上面的命令，有图形界面）；也可以 SSH 到 NAS 终端直接执行命令。NAS 常开，正好适合让音箱服务 24 小时在线。
- **其他 NAS（群晖 / 威联通）**：思路一样，都是基于 Docker，用系统自带的 Docker / Container Manager 操作即可。
- **直接跑 Node.js**：本项目本质是 Node.js 应用。在有 Node 16+ 的机器上安装依赖并构建，再写一个入口脚本调用 `MiGPT.start(config)` 启动。适合熟悉 Node 的用户，新手不推荐。

## ✨ 本版增强亮点

相比migpt-next 原版，本仓库做了以下源码级增强：

### 1. 防抢话 + TTS 体验优化
官方版小爱常因等待 AI 回复超时而抢答「不知道」。本版从三处入手：
- **先占位再思考**：引擎调用 LLM 前，先让音箱播放「正在思考中」并等待 500ms，占住 TTS 通道；
- **真正打断**：`abortXiaoAI()` 由空实现改为调用 `MiNA.stop()`，实际停止小爱当前播放；
- **更快响应 + 串行处理**：消息轮询心跳降至 500ms，并新增处理锁保证消息串行，避免并发回复错乱。

### 2. 联网搜索（火山方舟 Responses API）
支持回答「今天天气」「最新新闻」等实时问题：
- **`hybrid` 策略**：本地正则先判断问题时效性（显式指令 / 时效词 / 当前年份 / 易变信息等），命中才触发搜索；`auto` 则每次交给模型判断；
- **失败自动降级**：搜索异常时回退普通模型补全，并在回答前拼接 `fallbackNotice` 提示；
- **TTS 清洗**：播放前移除 Markdown 链接、URL 与引用角标，避免音箱念出网址。

### 2b. 高德地点搜索
回答「附近最近的药店在哪」「合肥有哪些科技馆」「合肥南站附近有什么药店」这类问题：

- **和联网搜索完全独立**：自己的开关 `amap.enabled` 和 Key，关掉联网搜索照样能查地点，反过来也一样；
- **三条查询路径**：说了地标就用那个地标查周边；只说「附近」就用配置的音箱坐标查周边；说了城市就按城市查。城市取用户说的，没说明用 `profile.location`；
- **查不了就直说**：缺位置会追问（绝不拿模型编的坐标去查），查无结果说没找到，接口失败说这次没查成——这三种情况都不会交给模型自由发挥，否则它会把「没找到」说成「附近有三家药店」；
- **只播报查到的**：最多两个地点，带地址；距离一律说明是直线距离。

启用方式（Key 只走环境变量设置页的密钥库，不进镜像）：

```shell
-e AMAP_ENABLED=true \
-e AMAP_API_KEY="你的高德 Web 服务 Key" \
-e AMAP_DEVICE_LOCATION="117.227239,31.820586" \
```

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `AMAP_ENABLED` | `false` | 开关。没开就等于没有这个功能，老部署行为不变 |
| `AMAP_API_KEY` | 空 | 高德 **Web 服务** Key（不是 JS API Key）。为空则地点查询不可用 |
| `AMAP_DEVICE_LOCATION` | 空 | 音箱坐标，高德坐标系（GCJ-02），格式 `经度,纬度`。不配则「附近」类问题会被追问位置 |
| `AMAP_TIMEOUT_MS` | `8000` | 单次请求超时 |
| `AMAP_MAX_RESULTS` | `2` | 最多播报几个地点 |
| `AMAP_RADIUS` | `3000` | 周边搜索半径（米） |
| `AMAP_NOTICE` | `我查一下地图，请稍等。` | 查地图前播报的提示语，留空则不播 |

参数也可以不放环境变量——部署后的应用**设置页**（控制台底栏「设置」）里以
`openai.amap.*` 对应的字段（开关、设备坐标、超时、条数、半径、提示语）逐项可改，
保存即生效，优先级是 **环境变量 > 设置页 > 代码默认值**。
但 **`apiKey` 只认环境变量与设置页的密钥库**——两处都不在镜像里，也不再有
「配置文件挂 ConfigMap」这条路径（旧版的 `app.yaml` / `CONFIG_FILE` 机制已移除）。

**可用版本**：本功能从含该提交的镜像开始提供——手动构建的 `:edge`、以及对应的 `:sha-xxxxxxxx`。
基线版本 `v0.1.0` 的镜像里没有这个功能；打下一个 `v` 版本 tag 之后，`:latest` 和该版本号才会有。

### 2c. 米家设备问答
回答「我有哪些设备」「插座现在功耗多少」「全部功耗多少」这类问题：

- **动作交给模型选，规则层不猜**：工具的 `action` 只有 `list`（清单）、`power`（单台读数）、
  `total`（所有设备合计）三个枚举值，写进 `function.parameters` 交给大模型判断用哪个。
  规则层只负责识别「这是一句设备类问法」，不替模型拆参数；
- **设备名拿运行时清单反查**：模型给的名字（或用户原话）会和米家返回的真实设备清单比对，
  取最长公共片段打分。只说「插座」能对上「米家智能插座2 蓝牙网关版」；对不上就把真实
  清单报给用户，**绝不猜**一台去编读数；
- **读数逐字播报、不经模型转述**：功率、电压、电流是判断电器是否异常的依据，
  这类答复走工具直接回复（`reason='result'`），模型没有改写的机会；
- **按型号查属性编号**：同一句「插座」在不同型号里计量属性位置完全不同
  （`chuangmi.plug.212a01` 功率在 `5/6`，`iot.plug.jdls1` 在 `3/2`），内置常见型号映射，
  未收录的型号去 `miot-spec.org` 按 `unit` 解析并缓存；
- **原始值要换算，换算不明就不许说单位**：网关给的是整数原始值，不同型号档位不同。
  规格里有 `value-range = [min, max, step]` 就按 `step` 换算；`format=float` 或步长为 1
  时原样用。规格给不出档位、型号表里也没有实测系数的，只播「读数 N（未确认）」，
  **不加瓦、伏、安，也不进合计**——报一个错的瓦数比说拿不准更糟。
  `chuangmi.plug.212a01` 的系数是 `0.01`（实测原始值 1087 对应米家 App 的 10 瓦）；
- **单位不明确就不换算**：累计电量读数的 `unit=none` 时播报「单位未确认」，
  不把 `100` 说成「100 度」；
- **读不到就直说**：设备离线时不发起读取；读取超时、型号没有计量属性、
  或网关判定属性不存在（`-704040003`）时，播报的是「这台设备不支持测电」或
  「这次没读到」，**不会出现任何没读到的数值**——「待机 0 瓦」和「没读到」
  对用户的意义完全相反；
- **内置型号**：`chuangmi.plug.212a01`（功率 `5/6`、电压 `5/3`、电流 `5/2`、
  累计电量 `5/1`）与 `iot.plug.jdls1`（功率 `3/2`、累计电量 `3/1`、电流 `3/4`、
  电压 `3/5`）。其他型号首次询问时去规格库解析后按型号缓存，第二次不再请求；
- **时间段统计如实拒绝**：接口只给实时功率和累计计数器，没有按月按天的用量，
  会明确引导去看米家 App，不拿当前读数冒充；
- **设备问法强制接管**：小爱对「现在功耗多少」常回一句自己编的兜底话术，
  而那不是「回答失败」，按旧逻辑会直接保留。现在设备类问法会绕过「保留小爱原生回答」，
  照常走模型 + 工具；关掉 `HOME_DEVICE_ENABLED` 后回到原来的策略。

不需要额外凭据（复用已有米家登录态），默认开启：

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `HOME_DEVICE_ENABLED` | `true` | 开关。设为 `false` 等于没有这个功能 |
| `HOME_DEVICE_MAX_DEVICES` | `6` | 清单与追问时最多列几台 |
| `HOME_DEVICE_QUERY_TIMEOUT_MS` | `4000` | 取设备清单、读属性的单次超时 |
| `HOME_DEVICE_SPEC_TIMEOUT_MS` | `8000` | 去规格库解析型号的超时 |

设置页里对应「对话里问设备」组的开关与各项超时（存 `/data/settings.db`，
保存即生效）；仍可用环境变量覆盖（环境变量优先，会把页面对应字段锁成只读）。

### 2d. 边生成边播报（流式回答）
回答不再等整段生成完才出声：模型吐出第一句就播第一句，联网搜索、地图、行情这些工具
照常在生成之前跑完，拿到资料后再流式生成最终回答。

- **先取资料再开口**：工具阶段（规则命中或模型点名）先执行，资料注入提示词后再流式生成；
  模型在流里先吐一句「我查一下」再调工具时，那句过渡话会被丢弃，只播最终答案；
- **按句切、不够长就攒着**：「好的。」这种碎句会并入下一句一起播，避免一顿一顿；
  超长且没有标点的连续文本按上限硬切；
- **真串行**：每句发出去后等设备念完再发下一句（轮询 `player_get_play_status`，
  查不到状态时按字数估算时长兜底，总等待有上限），连发会互相打断、听起来像抢话；
- **直接答复不分句**：缺位置追问、查无结果、地图故障这类工具答复是一句话，一次播完；
- **可一键关掉**：`STREAM_PLAYBACK=false` 完全回到整段播报，与旧版本一致；
- **自动回退**：流式请求报错、或一个分片都没收到时，自动改用非流式补全并整段播报
  （日志会记一条「流式播报回退为整段播报」及原因），不会出现沉默。

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `STREAM_PLAYBACK` | `true` | 边生成边播报开关。设为 `false` 回到整段播报 |
| `MIN_REPLY_LENGTH` | `8` | 最短分片长度（字）。不足的碎句并入下一段；首句不受此限 |
| `MAX_REPLY_LENGTH` | `100` | 单段长度上限（字）。小爱对单条 TTS 文本长度有限制 |
| `STREAM_PLAYBACK_TIMEOUT_MS` | `30000` | 每段等待播放结束的上限（毫秒）。到点就播下一句，绝不永久停在一句上 |

设置页里对应「边生成边播报」及其长度/等待上限三项（存 `/data/settings.db`）。
关掉的方式二选一：环境变量 `STREAM_PLAYBACK=false`，或设置页把「边生成边播报」关掉。

**可用版本**：本功能从含该提交的镜像开始提供——手动构建的 `:edge`、以及对应的 `:sha-xxxxxxxx`。

### 3. 保留小爱原生回答（兜底话术混合判断）
`extractNativeAnswer` 从对话记录中提取小爱已生成的回答（区分 TTS / LLM 两类），经 `metadata.xiaoAIAnswer` 透传给 `onMessage`——该字段**不会发送给大模型**。

内置**混合判断策略**：`config.js` 中用一套「兜底话术」正则（如「不知道」「没听懂」「我还在学习」「无法回答」等）先判断小爱这次的回答是否有效——
- 小爱**答得上来**：直接保留原生回答，不打断、不浪费模型调用；
- 小爱**答不上来**（命中兜底话术）：才切换大模型接管回答。

这样既省 Token，也避免「小爱明明能答、却硬被大模型抢答」的尴尬。

### 4. 网络代理支持
MiOT 请求自动读取 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`（含小写）环境变量，Docker 部署且宿主机需代理访问小米服务时开箱即用；同时 401 凭证失效会自动刷新并重试。

### 5. 非流式问答
`askAI(msg, { stream: false })` 走一次性补全而非流式输出——也是联网搜索生效的前提，配合 `onMessage` 可实现更稳定的单次问答。

## 本地构建

```shell
pnpm install
pnpm build
```

## 常见问题

**问：一直提示登录失败？**
答：小米账号触发了安全验证，改用 `passToken` 登录。
**问：小爱还是抢话？**
答：本版已大幅缓解（会先播「正在思考中」占位、再真正打断小爱）。
**问：控制台有 AI 回答，但音箱播的还是小爱自己的话？**
答：一般是 TTS 兼容问题，不同机型播放指令可能不同。按 `config.js` 里 `onMessage` 的注释调整播放方式即可。

## 免责声明

本项目仅供学习研究，与小米官方无关，请勿用于商业用途。继续使用即代表同意 [用户协议](agreement.md)。

## License

MIT License © 2024-PRESENT [Del Wang](https://del.wang)
