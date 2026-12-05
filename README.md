# Rin Shade（铃之帘）

一个给 GNOME 50 的 iPadOS 式「锁屏帘」：**四指下滑**拉下可跟手、可打断的帘子，里面是模糊壁纸、时钟、液态玻璃通知、媒体卡片和快捷开关；**四指上滑**回到工作区，不需要密码。

![Rin Shade 预览](docs/preview.png)

> 预览图使用演示壁纸与虚构通知，不含主人的真实数据。

> **它不是安全锁屏。** 这是视觉遮罩，不真正锁定会话，任何人四指上滑都能回到桌面。真正的 Super+L 仍然需要密码。不要把它当隐私/安全防护使用。

[Releases](https://github.com/mujiuye506-del/rin-shade/releases) · 许可证 GPL-3.0-or-later

## 手势

| 手势 | 行为 |
|---|---|
| **四指下滑** | 拉下锁屏帘；跟手、可中途反向、松手按速度和进度吸附 |
| **四指上滑** | 帘子打开时收起，回到工作区 |
| **三指手势** | 完全保留给 GNOME 原生概览 / 工作区切换（未改动） |
| **Esc** | 帘子打开时关闭 |

为了让四指专属，扩展会让 GNOME 原生手势「看不见」四指；三指和五指保持原样。代价：帘子关闭时**四指横向工作区切换不再生效**（三指仍然可以）。

## 安装

```bash
cd ~/專案/rin-shade
./install.sh
```

安装脚本只写用户目录（`~/.local/share/gnome-shell/extensions/rin-shade@kagura`），修改 `org.gnome.shell enabled-extensions` 前会备份到 `~/.config/rin-shade/`，**不需要 sudo，不读任何密码文件**。

### 首次载入（GNOME 50 不会在运行中自动发现新扩展）

**方式 A：Looking Glass（不注销）**

1. `Alt+F2` → 输入 `lg` → 回车。
2. 在 Looking Glass 的求值框里执行：

```js
import('file:///home/你的用户名/.config/rin-shade/lg-bootstrap.mjs')
```

3. 看到 `rin-shade loaded` 或没有报错即可。`install.sh` 会把引导模块放在 `~/.config/rin-shade/lg-bootstrap.mjs`；它只调用 GNOME 自带的扩展管理器载入/启用 `rin-shade@kagura`。

**方式 B：注销并重新登录一次**（最稳；UU 远程使用期间不要这样做）。

### 载入之后的热重载

首次载入成功后，改代码不需要注销：

```bash
~/專案/rin-shade/deploy.sh
```

它把当前源码复制到新的 `build/r<时间戳>/`，切 `CURRENT`，再禁用/启用扩展；稳定 loader 会动态 import 新路径，绕开 GJS 模块缓存。

## 逃生 / 回滚

- **Esc**：帘子打开时关闭。
- `~/專案/rin-shade/tools/panic.sh`：通过调试 D-Bus 关闭帘子并禁用扩展。
- `gnome-extensions disable rin-shade@kagura`：直接停用。
- `~/專案/rin-shade/uninstall.sh`：停用、从 enabled 列表移除并删除扩展目录。
- 如果桌面出现异常：`Ctrl+Alt+F3` 切到文字终端，登录后执行上面的 disable/uninstall，再 `Ctrl+Alt+F2` 切回（或重启）。

## 调试接口（同用户可调用）

扩展会导出 `org.rin.Shade`（`/org/rin/Shade`）：

```bash
# 打开 / 关闭 / 设置进度
gdbus call --session --dest org.rin.Shade --object-path /org/rin/Shade --method org.rin.Shade.Open
gdbus call --session --dest org.rin.Shade --object-path /org/rin/Shade --method org.rin.Shade.Close
gdbus call --session --dest org.rin.Shade --object-path /org/rin/Shade --method org.rin.Shade.SetProgress 0.5

# 状态（JSON）
gdbus call --session --dest org.rin.Shade --object-path /org/rin/Shade --method org.rin.Shade.GetState

# 扩展内截图（绕开 Shell 对普通客户端的截图限制）
~/專案/rin-shade/tools/screenshot.sh /tmp/rin.png
```


## 界面布局

- 时间在**屏幕正中央**，大号粗体半透明；日期在下方。
- **左侧**：按应用分组的通知卡片（同应用堆叠、带条数徽标）。
- **右侧**：一张紧凑的玻璃面板，顶部是电池与电源模式，下面是 Wi-Fi/蓝牙和音量/亮度；其下依次是媒体卡片和下载任务框（无下载任务时隐藏）。
- **右侧面板顶部**：电池与电源模式；点击在 **省电 / 正常** 之间切换。
- **右下角**：玻璃透明度条；调整控制面板、媒体卡、通知卡、电池卡和下载卡的白色玻璃底色，设置保存在 `~/.config/rin-shade/ui.json`。
- 已移除锁图标与底部提示。

下载任务来自 Edge/Chrome/Chromium 的本地 `History` 数据库（只读查询 `state=0` 的活动下载），并带常见临时文件兜底；不会上传任何数据。

## 快捷开关 / 媒体 / 状态

- Wi-Fi、蓝牙：NetworkManager / BlueZ 系统 D-Bus；读实际状态，失败时隐藏对应开关。
- 音量：Shell 的 Gvc 混音器；亮度：Meta 背光接口。
- 电池 / 网络：UPower / NetworkManager 状态。
- 媒体：Shell 自带的 MPRIS 模块；只加载本地 `file://` 封面，HTTP 封面跳过。
- 通知：直接读 Shell 的 MessageTray（含动作按钮）；帘打开时临时设置 `bannerBlocked`，关闭后恢复原值。

## 已知边界

- **不是安全锁**，不防截屏、不防别人使用电脑。
- 依赖 GNOME 50 的内部 API（SwipeTracker 的指头数过滤、MessageTray、MPRIS、Gvc、Meta 背光）；Shell 升级可能失效。代码按模块隔离、带 try/catch 与降级。
- 四指横向工作区手势被让给锁屏帘；三指横向/竖向原生概览保留。
- 单显示器适配；多显示器需要后续扩展。
- 通知/媒体动作在帘关闭后激活；部分应用的自定义动作可能不可用。
- 帘打开时三指手势被屏蔽（避免概览盖到帘上）。

## 开发

```bash
./tools/devkit.sh          # 启动隔离 headless GNOME Shell（私有 D-Bus + keyfile 配置）
./tools/devkit-stop.sh     # 停止它
./tools/uinput-swipe.py --check
./tools/uinput-swipe.py --direction down --distance 520
./tools/mock-mpris.py      # 在 devkit 总线上模拟播放器
```

devkit 不触碰真实桌面；只有 `deploy.sh` / install 后的扩展才会影响真实会话。

## 致谢

- 视觉语言参考 iPadOS 锁屏与 Apple Liquid Glass 材质。
- 通知卡片结构参考 GNOME Shell 自带 MessageList 的用法。
- 若后续复用 Blur my Shell 的 GPLv3 折射着色器，会在代码中注明来源；当前版本为自包含模糊壁纸 + CSS 玻璃。

## 许可证

GPL-3.0-or-later。完整文本见 `LICENSE`。

仓库：<https://github.com/mujiuye506-del/rin-shade>
