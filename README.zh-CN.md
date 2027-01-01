# iMessage

[English](README.md) · **简体中文**

`daya0576.imessage` 在 Mac 上连接 iMessage 和 Pi Roam。

## 功能特点

- **极简配置**: 直接在 Mac 上与「信息」应用一起运行，无需配置 BlueBubbles 或 Webhook。
- **消息收发**: 支持 iMessage/SMS 私聊和群聊，识别发件人，保留引用回复与附件收发、自聊防回声，并将回复或文件发回原聊天。
- **Pi Roam**: 在一个专用的私有项目中，每个获准的聊天都有独立的私有会话。你可以在两端接着聊。

## 安装和配置

**必须准备一个专用的 iMessage 账号。** 在运行 Server 的 Mac 上，用专为 Agent 准备的 Apple 账号登录「信息」。请勿与个人日常使用的 iMessage 账号混用。

请 Agent 按[接入操作手册](docs/onboarding.zh-CN.md)完成安装、旧服务切换、单聊验收和回退。

1. 在这台 Mac 上运行 Pi Roam 1.12。确认 Server 有完全磁盘访问权限和控制「信息」的权限。
2. 在 Pi Roam 中创建一个专用的**私有项目（Private Project）**，例如 `iMessage`。设置可用的默认模型并限制工具权限。获准群聊的所有成员都可以发送命令。
3. 在 Pi Roam 运行时执行 `pi-roam plugin install https://github.com/daya0576/pi-roam-imessage.git --yes`。缺少配置时插件不监听。
4. 创建 `~/.config/pi-roam-imessage/`（`0700`）。将专用项目的 ID 单独写入 `~/.config/pi-roam-imessage/project`。建议将项目工作目录设为 `~/.config/pi-roam-imessage/workspace/`。详见[配置总览](docs/architecture.zh-CN.md#51-配置总览)。
5. 首次安装先选一个获准的私聊，用实际 GUID 替换下方的虚构标识，再保存 `config.json`（`0600`）。迁移时只接管获准的聊天，保留旧 `chatAllowlist` 的排除规则和定时通知的投递路径，避免新旧服务同时回复。

**保存后会真实收发。** 首次启动跳过已有消息，插件按需创建私有会话。`/help` 无需创建会话。

```json
{
  "chatAllowlist": {
    "whitelist": ["iMessage;-;+15550100000"],
    "blacklist": ["*"]
  }
}
```

指定聊天优先于 `*`，同级黑名单优先，未命中不回复。`{"mode":"off"}` 可停止监听。旧版单私聊绑定仍可用。

## 使用与限制

只有当本轮输入全部来自同一个 iMessage 聊天时，Pi Roam 才会将回复发回该聊天。回复可能引用你在关联的 Pi Roam 会话中讨论过的内容。

消息逐条提交，忙时使用 `steer`。命令包括 `/help`、`/status`、`/stop`、`/new`、`/compact`。

- **接收附件**　原件保存在配置目录下的 `workspace/uploads/<session>/<rowid>/`。图片内容会提供给所选模型。macOS `sips` 将 HEIC 转为 JPEG，并将大图预览的长边缩至 1024 像素。预览失败仍会提交随附文字。
- **发送附件**　新安装默认关闭 `send_file`，升级保留已有的 iMessage attachments 设置。仅在可信项目中开启 `send_file`，关闭 `manage` 可禁止 Agent 管理这组开关。把允许外发的文件放入配置目录下的 `workspace/outgoing/<session>/`。工具只接收文件名，符合外发规则的最终回复才会释放快照。Web 输入、取消或 `NO_REPLY` 均不外发。
- **可选富文本**　在 `chatAllowlist` 旁增加 `"richText": {"enabled": true, "markdown": true}`，仅用于 iMessage 私聊。需要辅助功能和控制 System Events 的权限，并会使用系统剪贴板。粘贴前若无法通过窗口标题确认地址，改发纯文本。

历史导入及定时扩展不在本插件范围内。`sent` 仅代表本机核验。`uncertain` 需人工核对。私有配置和 SQLite 文件保存在仓库外。

使用 `npm test` 运行隔离测试，模拟消息和模型回复，不触发真实发信。

## 文档

- [Architecture · 架构、消息时序与个性化配置](docs/architecture.zh-CN.md)
- [Research · 社区 IM 插件调研](docs/research.zh-CN.md)

修改文档时，请在同一次变更中同步更新英文和简体中文版本。
