# dsh-downloads

**当前版本：v0.1.0**

DeepSeek Harness（DSH）的下载插件：在 Web 界面右下角提供下载卡片，粘贴链接就能下载文件，并用进度条实时显示大小、速度、剩余时间。也提供三个工具，让 agent 在任意会话里发起下载或监视别的进程正在写的文件。

Downloads plugin for DeepSeek Harness: a floating progress card plus `download_file`, `watch_download`, and `download_control` tools.

![icon](icon.svg)

## 功能

- **右下角下载卡片**：粘贴 http(s) 链接即可下载，文件保存到系统「下载」文件夹；同名文件自动变成 `xxx (1).bin`，不覆盖。
- **实时进度条**：百分比、速度、剩余时间；进行中可取消，结束后可「清除已完成」；可收成一枚显示总体进度的小胶囊。
- **跨会话**：下载在 Host 进程里运行，发起它的回合结束后仍继续，所有会话共用同一张卡片。
- **监视外部下载**：对另一个进程正在写入的**文件**或**文件夹**跑 `watch_download`，按增长画进度条；目录会聚合成一行，显示文件数、总大小和速度。面板输入框里粘贴路径同样可以监视。
- **常驻监视目录**：把目录设成常驻（`POST /plugins/dsh-downloads/resident`，`{"path": "...", "enabled": true}`）后，它一增长面板就自动出现一行，不用每次手动贴路径；删除文件不会误报。常驻列表保存在 `<DSH_HOME>/storages/dsh-downloads/resident.json`，重启后自动恢复。
- **安全落盘**：先写 `<目标>.part`，成功后改名；取消会删掉临时文件，失败保留供检查。

## 安装

插件以本地目录形式安装：

1. 把本仓库放到任意目录。
2. 打开 DSH 的 **插件**（Plugins）页面 → **添加插件** → 选择该目录。
3. 或使用 `plugin_manager` 的 `install_bundle`，目标填本目录的绝对路径。

安装后刷新页面，右下角出现下载按钮；插件列表里显示为「下载」。

## 工具

| 工具 | 说明 |
|---|---|
| `download_file` | 下载 http(s) URL。`path` 可以是文件或已存在的目录，相对路径按会话工作目录解析；不给 `path` 时落在会话工作目录。默认立即返回，`wait: true` 等到结束（`timeout_ms` 默认 120000）。 |
| `watch_download` | 监视另一个进程正在写入的文件，或整个文件夹。目录会聚合成一行（文件数、总大小、速度）。可传 `total_bytes` 让进度条显示百分比；停止增长约 8 秒后自动结束。「停止监视」不会碰文件本身。 |
| `download_control` | `list` 列出任务，`cancel` 取消某个 id，`clear` 清除已结束的行。 |

示例：

```
download_file(url="https://example.com/big.iso", path="H:\\workspace\\big.iso")
watch_download(path="C:\\Users\\me\\Downloads\\game.part", total_bytes=1073741824)
watch_download(path="H:\\workspace\\quant\\data\\alpaca1m")
```

面板输入框同样两种都收：链接直接下载，`H:\...` 这类路径直接监视。

## 目录结构

```
index.js            Host 端：下载/监视注册表、HTTP 接口、三个工具
client.js           浏览器端：shell.overlay 里的下载卡片，轮询状态接口
cordis.patch.yml    插件行
package.json        清单（含 dsh.bundle 与 dsh.client）
locale/{zh,en}.json 插件列表里的标题与描述
docs/DETAIL.md      插件详情页文档
icon.svg            图标
```

## 限制

- 只支持 http(s)；没有断点续传、认证弹窗，目录只能通过 `path` 指定。
- 下载写到指定路径，可能超出会话文件策略限制的目录；建议使用会话工作目录。
- 监视只能看到文件已有的大小，写进程不声明总大小时无法显示百分比；连续 8 秒不增长即视为结束。
- 卡片依赖 Web GUI 的 HTTP 服务；无头组合下仍可用工具，但没有界面。

## 版本与更新

见 [CHANGELOG.md](CHANGELOG.md)。

## 许可证

[MIT](LICENSE) © 2026 Wayne536
