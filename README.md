## 第一阶段内网安全基线（当前默认策略）

> 为了降低内网安全通报与横向凭据风险，同时保留一键下发能力，当前版本默认按 **Agent 与 SSH 双通道等价可用（统一高危命令拦截）+ 强制 HTTPS** 运行：

1. **强制 HTTPS**：不支持明文 HTTP 回退；主控使用本机私有 CA 与含 IP SAN 的服务器证书，Agent 只信任该 CA 文件并严格验证证书与 IP。
2. **Agent 任务通道 + 高危拦截**：探针通过 HTTPS 专用 CA 心跳获取任务，在关闭 flock fd 的隔离子 shell 中执行（无裸 `eval`、无自更新、无外联公网）。任务下发前统一经过 `command_guard` 黑名单/白名单扫描，高危命令必须二次确认；任务入库层另有纵深拦截。如需只读可在配置 `security_policy.agent_readonly` 设为 `true`。
3. **远程操作双通道**：批量命令、文件下发、巡检、漏洞扫描与任务编排同时支持 SSH 与 Agent 通道（可选自动/仅探针/仅 SSH）；终端支持 SSH 长连接与探针命令控制台（逐条下发、高危二次确认），Agent PTY 反向长连接保持关闭。旧探针可通过「自动发现中心 → 探针一键升级」经 SSH 推送或回连迁移窗口无痕升级。
4. **MCP 只读**：仅开放 5 个只读工具（`list_nodes`、`get_node`、`list_inspection_reports`、`list_vulnerability_reports`、`get_report`），命令执行、批量执行与触发扫描/巡检工具全部关闭。
5. **密码与会话**：管理员密码以 scrypt 哈希存储，登录有效期 **12 小时**（绝对有效期，不滑动续期）；修改密码或轮换密钥立即撤销全部旧会话与终端连接。设置接口不返回密码哈希或签名密钥。
6. **凭据静态加密**：SSH 密码与私钥使用 AES-256-GCM 加密存储，主密钥独立存放在 `/etc/serverwatch/master.key`（root 拥有，仅服务组可读），与数据库和配置分离。
7. **非 root 运行**：Linux systemd 以专用无登录用户 `serverwatch` 运行，数据目录 `/var/lib/serverwatch`，启用 `NoNewPrivileges`、`ProtectSystem=strict`、`PrivateTmp` 等系统加固。

### 主控本地离线初始化与运维命令

在已上传二进制的主控上以 **root 本地**执行（所有操作均不访问外部互联网）：

```bash
# 1. 创建私有 CA、IP 证书与加密主密钥（IP 写实际访问地址，可写多个）
./serverwatch-linux setup-tls 192.168.1.100 127.0.0.1

# 2. 导出 CA 公证书与 SHA256 指纹（不含私钥），供管理员导入浏览器或分发 Agent 信任
./serverwatch-linux setup-ca-bundle /root/ca-bundle

# 3. 将旧数据（config.json / serverwatch.db / 报告 / 包库）迁移到独立数据目录
./serverwatch-linux migrate-data /root --public-url https://192.168.1.100:51221

# 4. 创建专用低权限用户 serverwatch 并安装加固 systemd 服务
./serverwatch-linux install-service
systemctl start serverwatch

# 5. 受控密码管理与密钥轮换（不回显到日志、不通过接口明文下发）
echo '新的强密码至少12位' | ./serverwatch-linux reset-admin-password
./serverwatch-linux rotate-secrets
./serverwatch-linux print-mcp-key
```

Agent 离线安装：管理员登录后，在节点详情页点击「下载离线安装包」，将 ZIP 通过受信渠道发到目标机，核对 CA 指纹后解压运行 `install.sh`。

---

# ServerWatch ⚡

> **现代化、高性能、企业级分布式服务器实时监控与云探针系统**  
> 基于 **React 18 + Vite + Tailwind CSS + shadcn/ui** 现代控制台与 **WebAssembly SQLite 纯净内嵌存储**，支持单文件二进制一键部署与极速运维（支持 Linux x64、Linux ARM64 及 Windows x64 多平台）。

---

## 🎬 效果演示 (Live Demo)

https://github.com/4kercc/ServerWatch/raw/master/assets/demo.mp4

> 💡 **演示视频**：可以在上方直接播放，或 [点击此处直接下载/观看完整高清演示视频 (assets/demo.mp4)](assets/demo.mp4)。

---

## 🌟 核心特性 (Key Features)

- 🎨 **现代化 shadcn/ui 控制台**：
  - 采用现代扁平/暗黑风格设计，提供丝滑的 Dark/Light 双模沉浸式主题切换。
  - 支持 **网格卡片 (Grid View)** 与 **精简表格 (Table View)** 双重视图模式自由切换。
  - **表格列排序**：点击表头即可按 主机 / 归属 / IP / CPU / 内存 / 磁盘 / 负载 / 实时速率 升序或降序排列，快速定位高占用或指定 IP 的机器。
  - **极速响应**：彻底淘汰列表页数百个 Canvas 实例，升级为纯 CSS 硬件加速指标进度条（CPU / 内存 / 磁盘三维并行展示），轻松承载 **100+ 台服务器集群** 极速流畅渲染。

- ⚡ **零 C++ 依赖 · WebAssembly SQLite 存储引擎**：
  - 采用 `sql.js` (Pure WebAssembly SQLite)，彻底摆脱原生 C++ 动态链接库编译困扰，100% 兼容各类 Linux 发行版（Debian / Ubuntu / CentOS / Alpine 等）及 Windows 平台。
  - 内存微秒级极速读写 + 异步节流持久化落盘，杜绝高并发上报下的 I/O 阻塞风险。
  - 内置 24 小时（1440 个采样点）与 7 天（10080 个采样点）时序历史自动归档及 FIFO 滑动窗口清理。

- 🛡️ **安全脱敏与隐私保护体系**：
  - **后台自由控制访客模式 (Guest Mode)**：管理员可在系统设置中一键开启/关闭访客模式；关闭后未授权访问自动拦截重定向至登录页。
  - **访客数据脱敏**：开启访客模式时，自动掩码脱敏 IP 地址（如 `23.95.*.*`）、隐藏服务器底层活跃进程快照、隐藏未安装节点与安装指令。
  - **展示路由与通信密钥解耦**：前端使用直观简短的数字序号（如 `/server/1`），底层高强度探针对接 Token 严格隔离，防止接口嗅探与恶意数据污染。
  - **防暴力破解与动态 JWT 密钥**：首次启动自动随机生成 8 位管理员密码与 32 位独立 JWT 密钥，登录接口集成连续 5 次错误封禁 15 分钟防护。

- 🛰️ **自动发现中心 (零接触嗅探接入)**：
  - 无需预先创建节点：在后台「自动发现中心」复制一条嗅探安装命令，**批量在任意多台服务器执行**，所有服务器将自动按 **源 IP** 归档出现在发现列表。
  - **认领制纳管**：逐台设置名称/位置/采集参数后一键认领；也支持 **一键认领全部**，并可勾选「以 IP 作为名称」直接用服务器 IP 命名，方便在多机环境中区分；可选「自动同步专属密钥」—— 探针在下次上报时自动收到专属 Token 并**无缝切换**到托管通道（零中断、无需重装）。
  - **纯推送分流模式**：也可以选择不同步密钥，服务器保持推送模式，数据每次按 IP 自动分流入库。
  - **生命周期与防滥用**：待认领服务器超过 **7 天无人认领将自动消失，并自动封禁其来源 IP**（无法再通过嗅探通道注册/上报）；同时支持手动封禁与一键解封。
  - **自定义运行用户与 sudo 任务模式**：批量安装命令可指定探针运行用户（如 `debian`）并勾选 sudo；适用于禁用 root 登录但开放 sudo 的服务器，安装后探针任务通过 `sudo -n` 以 root 执行（需该用户 NOPASSWD）。

- ⚡ **快速批量添加节点**：
  - 新建节点页右上角「快速添加」支持多行粘贴 `IP:端口:用户名:密码`，一次创建多台节点；端口/用户名可省略（默认 22/root）。
  - 密码留空时自动使用下方填写的 SSH 私钥；支持 `[IPv6]:端口:用户:密码` 格式；重复 IP 自动跳过并提示。
  - 节点默认以 IP 命名，创建后可直接进入详情页获取一键安装探针命令。

- 🌐 **内网 / 离线安装优化**：
  - 安装脚本所有联网步骤都有短超时：apt/yum/pacman 依赖安装 60 秒、外网 IP 归属查询 4 秒、agent 下载 30 秒；失败会快速报错而不是长时间卡住。
  - 自动发现中心可勾选「内网模式」，安装命令追加 `--skip-meta`，跳过 `myip.ipip.net` / `ipinfo.io` 外网查询。
  - 探针心跳超时 8 秒，并加入 `flock` 单实例锁；网络异常时不会因 5 秒一次的 cron 产生重叠进程堆积。
  - 支持一键重置嗅探密钥（旧密钥立即失效），安装阶段自动回填地理位置与运营商信息。

- 🔔 **机器上线 / 下线告警通知 (Telegram & SMTP)**：
  - **智能防抖与状态机**：支持自定义连续检测失败次数阈值、累计断线时长阈值（如持续断线 100 秒才触发）及告警静默防刷屏冷却时间（如 1440 分钟），杜绝瞬时网络波动引起的误报与频繁骚扰。
  - **Telegram 机器人即时推送**：支持配置 Bot Token 与 Chat ID（频道/群组/个人），内置「发送测试消息」实时验证。
  - **SMTP 邮件告警**：支持 QQ 邮箱、Office365、企业邮箱等标准 SMTP SSL/TLS 发信，支持多邮箱逗号分割批量接收，内置「发送测试邮件」功能。
  - **恢复通知**：机器恢复连通后自动发送绿色上线恢复通知，报告累计离线时长。

- 🖥️ **批量运维中心 (SSH + 探针双通道，命令下发 & 文件分发)**：
  - 节点支持保存 SSH 端口、用户名、登录密码或私钥（仅存本机 SQLite，列表/详情接口绝不返回密码/私钥明文，访客模式完全隐藏）。
  - **双通道自动选择**：有 SSH 凭据优先走 SSH（root 权限）；无凭据则走探针任务通道（无需开放任何入站端口，服务端在探针心跳响应中下发任务，探针执行后回传结果）；也可手动强制「仅 SSH」或「仅探针」。
  - **批量命令**：按地区/在线状态筛选、全选/仅选在线；服务器列表默认按 **IP 升序**排列，可切换 IP 降序/名称排序，每个节点直接显示 IP 与编号；内置快捷命令预设与自定义 Shell；默认 8 并发执行，SSE 实时回传每台结果，支持中止、结果搜索与 CSV 导出。
  - **批量文件下发**：拖拽或点击上传单个文件（**最大 5GB**，自动分片上传到服务端），SSH 节点走 SFTP 流式传输、探针节点走服务端临时文件下载；自动递归创建远端目录，支持 0644/0755/0600/0640 权限，上传完成后做大小完整性校验。
  - **上传后自动部署**：可为文件下发配置「上传成功后执行命令」（含独立超时）；仅当文件上传成功才执行后续安装/部署命令，上传失败自动跳过，命令失败会单独标记退出码。命令中可用 `$file` 引用上传后的完整路径（如 `chmod +x $file && bash $file`），界面会实时显示上传后路径。
  - **探针通道说明**：任务由隔离用户 `monitor`（非 root）执行，无法完成 `systemctl`、写入 `/etc` 等需要 root 的操作；探针 v2 起支持任务通道并每 5 分钟自动热更新，旧版探针会在界面提示重新执行一键安装命令升级。

- 🩺 **一键巡检报告 & 每日自动巡检**：
  - **一键巡检所有已接入节点**：有 SSH 凭据优先走 SSH，否则通过探针心跳通道执行；覆盖 CPU 使用率/负载、内存与 Swap、磁盘与 inode、监听端口、Top 进程、失败 systemd 服务、NTP 时间同步、SSH root 登录与 UID 0 用户等安全基线。
  - **自动判定等级**：内存/磁盘 80% 警告、90% 异常，负载超过核心数、失败服务、NTP 未同步、允许 root 登录等自动标记，汇总为 正常 / 警告 / 异常。
  - **容器噪声过滤**：`proc-sys-fs-binfmt_misc.mount` 等 LXC/OpenVZ 或精简内核常见的无害挂载失败会自动忽略，仅在报告详情中提示，不再误报为巡检警告。
  - **自定义忽略清单**：巡检页可维护「忽略服务清单」，每行一个 systemd unit，支持 `*` 通配符（如 `*.mount`、`apt-daily*.service`）；清单内服务失败不计入告警，仅对之后生成的报告生效。
  - **自包含 HTML 报告**：汇总卡片 + 每节点指标进度条、磁盘表、端口列表、Top 进程与告警明细；支持在线查看、下载、删除，报告永久保存可随时回溯；**手机端使用页面内嵌全屏预览**（不依赖新标签页/blob），支持下载 HTML 后本地打开；支持**一键下载全部报告**（打包 ZIP，附 reports-index.txt 清单），历史列表每页最多 100 条自动分页。
  - **每日定时巡检**：可开关并设置执行时间（默认 03:00），服务重启后会补跑当天尚未执行的巡检；报告按时间归档，可随时回看。

- 🐞 **在线漏洞扫描 & 每日定时报告**：
  - 集成 sbscan 扫描器，针对节点/任意 IP、CIDR、IP 段做 Spring Boot / Swagger / Actuator 未授权、Druid/Eureka/Nacos、主机软件版本漏洞扫描。
  - **600+ 条主机软件漏洞规则**：开启「节点本机软件漏洞检测」后，会在匹配到的目标节点本机执行 `sbscan --host-scan`，覆盖 dpkg/rpm/apk、JAR/WAR、pip、npm、Docker 镜像与内核版本；节点需配置 SSH 凭据或探针 v2+，首次自动下发约 7MB 扫描器到 `/tmp/.serverwatch/sbscan`，后续复用。
  - **目标可从服务器清单勾选**：弹窗支持按名称/IP 搜索、全选当前、显示在线/未接入状态；勾选结果与手动输入的 IP/CIDR/域名自动合并，留空则扫描全部已接入节点。
  - 面板内可直接配置扫描器路径、默认端口、每日定时（默认 04:00，可开关）；**定时扫描同样可固定选择服务器清单**，保存后每日按该清单生成报告。
  - 扫描结果生成自包含 HTML 报告（网络/Web 漏洞与主机软件漏洞分区展示，严重/高危/中危/低危分级、URL、证据、修复建议、CVE）；**主机软件漏洞会显示具体文件路径**（JAR/WAR、npm、pip 等组件的 `path/paths` 直接写进证据列，便于定位所属应用）；**按 IP 分区查看**：主机清单中点击任意 IP 即跳转到该主机的独立漏洞分区，汇总网络/Web 与主机软件两类结果，手机端使用卡片式主机列表；支持**手机端页面内嵌全屏预览**、在线查看、下载、打包 ZIP 下载全部、删除，永久保存 + 100 条/页分页。
  - 扫描由 ServerWatch 服务端发起，目标需从服务端网络可达；若未放置 sbscan 二进制，页面会提示配置路径并跳过定时任务。

- 🧩 **任务编排（多子任务按 IP 自动分派）**：
  - 一个编排可定义多个子任务，每个子任务写明目标 IP / CIDR / IP 范围与执行步骤（安装系统包、下发主控安装包、执行命令、管理服务），启动时按 IP 自动分派执行；支持服务器并行或子任务串行。
  - **主控包库**统一存放安装包（rpm、deb、makeself .run 等，最大 5GB 分片上传至 /root/packages），上传后一键生成对应安装子任务；内置 RPM 安装、.run 安装、命令执行取返回值等常用模板；支持步骤表单与 YAML 双模式编辑、执行前分派预览与运行过程实时进度查看。

- 🖥️ **右上角「SSH连接」分屏终端中心**：
  - 右上角「SSH连接」按钮支持选择最多 4 台服务器同时连接并分屏并排显示（SSH 或探针 Agent），每台可独立选择 SSH 长连接、Agent 长连接 PTY（交互式 Shell，支持 vim/top/read）或探针命令控制台；无 python3 时自动回退控制台。

- 🛡️ **高危命令拦截与二次确认**：
  - 批量命令/文件后部署命令/任务编排统一内置高危命令防护（rm -rf、格式化、关机等）；支持在批量下发右上角「高危拦截」切换黑名单/白名单模式并自定义规则（关键词或 re:正则）。
  - 命中高危规则时服务端返回 409 拦截并弹出二次确认框，用户确认后签发一次性令牌（绑定命令内容）才放行执行。

- 🤖 **标准 MCP 服务（供其他 Agent 调用）**：
  - 内置标准 MCP HTTPS 端点 `POST /mcp`（JSON-RPC 2.0），支持 `initialize` / `tools/list` / `tools/call`。
  - 第一阶段仅开放只读工具：`list_nodes`、`get_node`、`list_inspection_reports`、`list_vulnerability_reports`、`get_report`。
  - 鉴权：`Authorization: Bearer <MCP Key>`；Key 仅通过主控本地 root 命令 `./serverwatch-linux print-mcp-key` 查看。

- 🖥️ **Web 终端 (SSH / 探针双模式)**：
  - 巡检面板「节点连接」区可直接打开服务器终端，无需另开 Xshell/SSH 客户端。
  - **SSH 模式**：完整交互式 Shell，支持 vim/top 等全屏程序，走 ssh2 直连（需节点配置密码或私钥）。
  - **探针模式**：通过探针心跳任务执行命令，保持 `cd` 工作目录；适合没配 SSH 但已装探针的节点（monitor 或 sudo 权限）。
  - WebSocket + xterm.js 实现，一次性票据鉴权，30 分钟空闲 / 2 小时会话上限自动断开。

- 🔒 **强制 HTTPS 与私有 IP 证书**：默认使用本地私有 CA 签发含 IP SAN 的 ECC 证书，禁用公网 ACME 外联与 HTTP 明文回退。

- 📈 **多维度时序图表与时间跨度分析**：
  - 单机详情页支持 **1小时 / 6小时 / 24小时 / 7天** 自由切换，集成智能降采样平滑渲染。
  - 实时与历史并存：涵盖 CPU 负载、内存/Swap 占��、磁盘 I/O 活跃度、系统平均负载（1/5/15m）及出入网带宽吞吐（RX/TX）。

- 🌍 **智能矢量国旗解析 (CountryFlag SVG)**：
  - 内置矢量 SVG 高清国旗解析渲染，自动识别全球主流云服务器节点所在地（中国 🇨🇳、香港 🇭🇰、台湾 🇹🇼、美国 🇺🇸、日本 🇯🇵、新加坡 🇸🇬、德国 🇩🇪、英国 🇬🇧 等），彻底解决不同操作系统/浏览器 Emoji 字符缺失或乱码问题。

- 🚀 **All-in-One 单文件可执行程序 & 内置服务管理**：
  - 前端静态资源、WASM 二进制与 Shell 探针脚本全部内嵌至单一可执行文件，开箱即用。
  - 提供 **Linux x64 (`serverwatch-linux`)**、**Linux ARM64 (`serverwatch-linux-arm64`)** 与 **Windows x64 (`serverwatch-win-x64.exe`)** 多平台单文件程序。

---

## 📦 快速安装与运行 (Quick Start)

### 🐧 Linux (x64 / ARM64) 部署指南

#### 1. 下载单文件二进制程序
从 [Releases 页面](https://github.com/4kercc/ServerWatch/releases) 下载适合当前系统架构的单文件执行程序：

```bash
# 【Linux x64 (AMD64)】下载
wget -O serverwatch-linux https://github.com/4kercc/ServerWatch/releases/latest/download/serverwatch-linux

# 【Linux ARM64 (aarch64)】下载
wget -O serverwatch-linux https://github.com/4kercc/ServerWatch/releases/latest/download/serverwatch-linux-arm64

# 赋予执行权限
chmod +x serverwatch-linux
```

#### 2. 服务运维与一键 Let's Encrypt SSL 配置

`serverwatch-linux` 内置了完整的服务生命周期、systemd 守护进程与 **Let's Encrypt 域名 SSL 自动化签发/续期** 功能：

```bash
# 启动后台服务
./serverwatch-linux start

# 开启开机自启 (自动注册为系统 systemd 服务)
./serverwatch-linux enable

# 查看当前运行状态、进程 PID 与实时日志
./serverwatch-linux status

# 重启服务
./serverwatch-linux restart

# 停止服务
./serverwatch-linux stop

# 一键自动化配置域名 SSL 证书 (自动验证 DNS 解析、签发 ECC 证书、开启 HTTPS、配置 60 天自动续期并启动)
./serverwatch-linux ssl <your-domain.com> start
# 例如：./serverwatch-linux ssl mx.mk start

# 关闭开机自启
./serverwatch-linux disable

# 前台直接运行 (适用于 Docker 容器或临时调试)
./serverwatch-linux run
```

---

### 🪟 Windows (x64) 部署指南

1. 从 [Releases 页面](https://github.com/4kercc/ServerWatch/releases) 下载 **`serverwatch-win-x64.exe`**；
2. 直接双击运行，或在 PowerShell / CMD 中启动：
   ```cmd
   serverwatch-win-x64.exe
   ```
3. 浏览器访问：`http://localhost:51221` 即可开始使用。

---

### 🔑 访问控制台
- 浏览器打开：`http://<你的服务器IP>:51221`（若配置了 SSL 则为 `https://<你的域名>:51221`）
- 默认管理员账号：`admin`
- 首次启动随机密码可在控制台输出或当前目录下的 `config.json` 中查看。

---

## 💻 客户端探针接入 (Agent Integration)

ServerWatch 客户端探针为纯原生 Linux Shell 脚本，**无需在被控机上安装 Python、Node 或复杂守护进程**，仅依赖系统内置的 `bash`、`cron` 与 `/proc` 文件系统。

1. 进入 ServerWatch 控制台，点击 **【新建节点】**。
2. 复制生成的专属一键安装命令并在目标 Linux 服务器（支持 CentOS、Debian、Ubuntu、Arch 等）上以 `root` 权限执行：
   ```bash
   # 已停用明文管道安装，请使用离线安装包（详情页下载 ZIP）
   ```
3. **安全隔离机制**：安装脚本将自动创建禁止交互式登录的系统独立用户 `monitor`（`nologin`），并将探针与数据上报限制在 `monitor` 用户独立的 `crontab` 权限沙箱中运行，兼顾一键部署体验与极高系统安全性。
4. 执行成功后，控制台将在数秒内显示该节点上线。

---

### 🛰️ 批量零接触接入 (自动发现模式)

如果需要一次性接入**大量服务器**而不想逐台创建节点，请登录后台进入 **【自动发现中心】**：

1. 复制页面提供的嗅探批量安装命令（形如下方示例），在任意多台目标服务器上以 `root` 执行：
   ```bash
   # 已停用明文管道安装，请使用离线安装包（详情页下载 ZIP）
   ```
2. 所有执行过命令的服务器将**自动按源 IP 归档**出现在「自动发现中心」列表中，实时显示主机名、操作系统、CPU/内存与推送状态；
3. 点击 **【认领】** 设置节点名称、地理位置与采集参数：
   - **自动同步专属密钥（推荐）**：探针下次上报时自动接收专属 Token，无缝切换为正式托管通道，全程零中断；
   - **不同步密钥**：服务器保持推送模式，后续数据持续按 IP 自动分流到对应节点入库。
4. **生命周期与防滥用**：待认领服务器超过 **7 天无人认领将自动消失并封禁其来源 IP**；也可对任意待认领节点手动封禁，误封可在「封禁 IP 列表」中一键解除；
5. 如需更换接入凭据，可在页面中一键重置嗅探密钥（旧密钥立即失效）。

---

## 🛠️ 本地开发与二次构建 (Development)

### 前端开发 (`src/`)
```bash
cd src
npm install
npm run dev     # 启动 Vite 开发服务器 (默认端口 3000，代理后端 51221)
npm run build   # 编译构建前端静态资源至 server/static
```

### 后端开发与打包 (`server/`)
```bash
cd server
npm install
node app.js     # 启动本地开发服务

# 打包全平台单文件二进制
node build_assets.js  # 编译内嵌静态资产
npx esbuild app.js --bundle --platform=node --target=node18 --outfile=bundle.cjs --external:sql.js --external:jsonwebtoken --external:bcryptjs
npx pkg bundle.cjs --target node18-linux-x64 --output serverwatch-linux                         # Linux x64 单文件
npx pkg bundle.cjs --target node18-linux-arm64 --no-bytecode --output serverwatch-linux-arm64 # Linux ARM64 (aarch64) 单文件
npx pkg bundle.cjs --target node18-win-x64 --output serverwatch-win-x64.exe                    # Windows x64 单文件
```

---

## 📄 开源协议 (License)

本项目基于 [MIT License](LICENSE) 协议开源。
