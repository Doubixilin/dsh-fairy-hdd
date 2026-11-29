# dsh-fairy-hdd

给 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）Web 界面用的 H.D.D 风格皮肤，外加一个「Fairy 模式」人设预设。宿主半边只读。

An H.D.D style skin and a "Fairy mode" persona preset for the DeepSeek Harness Web UI. The host half is read-only: four GET routes, no child processes, no file writes. Unofficial fan project; no game assets are included.

![新会话页](docs/screenshot.jpg)

由 [nomanlord/dsh-fairy-zzz](https://github.com/nomanlord/dsh-fairy-zzz) 精简改写而来，按 DSH 0.2.2 制作，在 macOS（0.2.2-rc.5）和 Windows（0.2.2-rc.3）上装过。

## 有什么

- **皮肤**：深浅色主题，侧栏和新会话页的 H.D.D 样式。
- **开屏问候**：按时段显示一句问候（没有声音），几秒后收成会话区左侧的眼徽。
- **眼徽**：空闲、思考、工作、完成四种状态；单击弹出用量气泡（账户余额、今天的花费、当前是否高峰时段）。
- **「Fairy 模式」预设**：工具清单和自带的标准模式相同，只换了人设：冷静、精确、带一点冷幽默，称你为「主人」。
- **设置 → Fairy**：眼徽显示与拖动、毛玻璃强度、外观。

## 为什么是"只读"

DSH 的访问令牌只保护 `/api`，插件自己注册的路由不带令牌也能访问。上游的宿主半边接受网页请求来指定一个目录，并启动里面的程序做语音，还会改 `~/.dsh` 下的配置。在办公电脑上这样的接口风险偏高，所以这里把它们都去掉了：

| 去掉的 | 原因 |
| --- | --- |
| 本地语音引擎、朗读、宿主侧播放问候音 | 要启动外部程序，并接受网页指定的目录 |
| 工具闸门（按会话收窄工具） | 会写 `~/.dsh` 下的配置，预设还依赖另一个第三方插件 |
| 记忆开关 | 会改 `~/.dsh/mind.json` 和档案补丁 |
| Windows 安装脚本、诊断上报接口 | 用不到 |

宿主半边（`index.js`）现在只有四个接口，都只接受 GET，不启动进程、不写文件、不读请求体：

| 接口 | 返回 |
| --- | --- |
| `/fairy-zzz/assets/*` | `assets/` 目录下的静态文件 |
| `/fairy-zzz/mood` | 当前会话是空闲、思考、工作还是刚完成 |
| `/fairy-zzz/usage` | 今天的 token 用量和花费，读本机 `~/.dsh/sessions` 下的会话日志算出来 |
| `/fairy-zzz/health` | 插件是否在运行 |

因为这些接口不带令牌，本机上能访问 DSH 端口的程序都读得到用量数字；介意的话不要装。

## 安装

```sh
git clone https://github.com/Doubixilin/dsh-fairy-hdd.git
dsh plugin --profile web add "link:/绝对路径/dsh-fairy-hdd"
```

桌面版把 `web` 换成 `desktop`。重启 DSH 后生效，新建会话时在模式列表里选「Fairy 模式」。

卸载：

```sh
dsh plugin --profile web remove dsh-fairy-hdd
```

## 可选素材

仓库不带任何游戏素材。下面这些文件名是界面会去找的；没有它们时，侧栏标志改用眼徽，背景和角落动画不显示，其余不受影响。想要的话自己准备，放进 `assets/`（这个目录除了图标都不入库）：

| 文件 | 用在哪 |
| --- | --- |
| `brand-zzz.png` | 侧栏左上角的标志 |
| `brand-heavy.ttf` | 侧栏标题的字体 |
| `greet-bg.webp` | 开屏问候的背景图 |
| `zzz-logo-bg.mp4`、`zzz-logo-bg-light.mp4` | 深色、浅色主题的动态背景 |
| `loading.webm`、`bangboo-run-webm-27f.png` | 右下角和思考状态的小动画 |

## 已知情况

- 「Fairy 模式」的工具清单照搬 DSH 0.2.2 自带的 standard 预设。DSH 升级后如果那份清单变了，`cordis.patch.yml` 要跟着同步，缺件会让预设激活失败（皮肤不受影响）。
- 界面半边（`client.js`）没有重写：语音相关的函数还在，但入口都已短路，被去掉的接口在页面内直接按 404 处理，不会发出请求。这部分死代码以后再清。
- 侧栏的「学习代办」卡片是上游作者的功能，默认关闭，设置里可以打开。
- 路由前缀和样式类名沿用上游的 `fairy-zzz` / `fz3-`，所以不能和上游插件同时装。

## 许可

MIT，见 `LICENSE`。来源、第三方许可和非官方声明见 `NOTICE.md`。
