# na131t-sw657 钉钉 Stream 不通 —— 诊断结论与修复说明

- 日期：2026-09-27
- 机器：`na131t-sw657.eng.t-head.cn`（11.239.69.165），Docker 部署，容器属主 `tengkang.tk`
- 影响：钉钉机器人（XTest小强，Stream 模式）收发全断；workbench / 知识库 / LLM 调用 / Console 均正常
- 结论：**两个独立卡点，必须都修**。现场工单 `dingtalk-wss-network-issue.md` 中「白名单放行后无需任何操作，SDK 自动恢复」这句不成立，需更正。

---

## 1. 背景：这条链路要过三关

钉钉 Stream 模式下，VoxLoom 主动向钉钉拨一条 WebSocket 长连接并持续保持，
入站消息与出站回复都走这条线。建线需依次通过：

1. **DNS** —— 解析出钉钉 wss 边缘 IP
2. **TLS** —— 校验对端证书
3. **WebSocket Upgrade** —— 完成协议升级

na131t-sw657 三关均被内网策略阻断，现场已用 relay 绕过第 1 关，第 2、3 关仍未通。

## 2. 卡点一：Bun 不读系统 CA 信任库（机器侧可修）

### 事实

aisw 代理（`na131t-proxy01.eng.t-head.cn:8080`）的 CONNECT 隧道被安全设备做 TLS
拦截重签。`wss-open-connection.dingtalk.com` 实际收到的证书：

```
subject CN = *.dingtalk.com
issuer  CN = VeriSign Class 1 Extended Validation CA   ← 安全设备自签根，非真实 VeriSign
链中证书数 = 1（无中间证书）
notBefore = 2026-03-17   notAfter = 2026-10-02
```

该根证书（`t-head-mitm-rootca.pem`，自签，有效期 2019-01-01 → 2118-12-08，
SHA256 `D6:9A:D7:D1:8C:04:74:A7:57:5D:DB:B1:31:45:7F:40:2E:00:FD:B9:35:F6:9A:D1:47:8F:50:C9:C6:41:4B:F1`）
已由 Dockerfile 装入系统信任库：

```dockerfile
&& cp /app/t-head-mitm-rootca.pem /usr/local/share/ca-certificates/t-head-mitm-rootca.crt \
&& update-ca-certificates \
```

系统库因此为 122 张（121 张 stock + 1 张 MITM 根）。

**但 VoxLoom 是 `bun build --compile` 产出的单文件可执行程序。Bun 使用自带的
Mozilla CA 列表，不读 `/etc/ssl/certs/ca-certificates.crt`。** 因此 `update-ca-certificates`
对 python / openssl / curl 有效，对 VoxLoom 完全无效。

隔离验证（容器内 python，`SSLContext.load_verify_locations` 不加载默认证书）：

| 信任库 | 结果 |
| --- | --- |
| 仅 MITM 根 | `VERIFY OK` |
| stock 121 张（剔除 MITM 根） | `VERIFY FAIL: unable to get local issuer certificate` |

容器 env 实测：`NODE_EXTRA_CA_CERTS` 与 `SSL_CERT_FILE` **均未设置**。

Bun 1.3.14 本地封闭实验（同部署版本）：

| 条件 | `fetch` | `ws` 包（SDK 实际用的路径） |
| --- | --- | --- |
| 不设 env | `unable to verify the first certificate` | `ErrorEvent: ... TLS handshake failed` |
| `NODE_EXTRA_CA_CERTS=<ca>` | OK | `OPEN` |
| `SSL_CERT_FILE=<ca>` | OK | `OPEN` |

两个变量均为**追加**语义而非替换：设置后 `api.dingtalk.com`、`www.aliyun.com`
仍验证通过，不影响既有出网调用。

Dockerfile 现有注释写的是「without it neither the relay's health probe **nor the
SDK's bun TLS** can verify those certificates」—— 意图正确，手段无效，env 从未设置。

### 连带影响：relay 健康探测对此是盲的

`dingtalk-relay.py` 的 `probe_ip_sync` 用 python `ssl.create_default_context()`
（读系统库，已含 MITM 根）判定边缘节点为 tier 2「full-chain verification OK —
what the SDK's own TLS stack will accept」。该判断对 Bun 不成立，因此 relay
始终认为链路健康。

### 另一个易误读点

relay 日志中每 ~60 秒一条的 `conn ('127.0.0.1', NNNNN) -> 47.92.242.39 / closed after 0.1s`
**不是 relay 自探测**（`_open_probe_socket` 直连代理，不经监听口，不会产生该日志），
而是 SDK `reconnectMaxInterval = 60000ms` 退避饱和后的重连循环。

## 3. 卡点二：安全设备按协议拦截 WebSocket（机器侧不可修）

容器内越过 TLS 后发送真实 WebSocket Upgrade，实测响应：

```
HTTP/1.0 302 Moved Temporarily
Location: http://11.167.191.252/disable/disable.htm?url_type=%E7%BD%91%E7%BB%9C%E5%8D%8F%E8%AE%AE/%57%65%62%53%6F%63%6B%65%74&plc_name=%77%68%69%74%65%6C%69%73%74%5F%74%65%73%74
Content-Length: 14

<h2>Moved</h2>
```

即 `url_type=网络协议/WebSocket`、`plc_name=whitelist_test`，拦截方 `11.167.191.252`。
属网络安全策略，须走白名单申请流程（原工单方案 A0）。

## 4. 对照组：为什么 30.21.200.104（sh01t-swu34）从未遇到

不是配置更优，是网络区域不同、出网干净，三关全部原生通过：

| | na131t-sw657 | sh01t-swu34（30.21.200.104） |
| --- | --- | --- |
| wss 域名解析 | 劫持至内网接入点 11.159.135.199/200 | 真实公网边缘 `39.99.148.111` |
| 公网直连 | 无出口，timeout | 直连可达 |
| 出示证书 | MITM 重签，issuer 为伪造 VeriSign，链仅 1 张 | 真实 GlobalSign 完整链（根 `GlobalSign Root CA - R3`） |
| 企业根证书 | 已注入系统库（121→122） | 不存在（`/usr/local/share/ca-certificates/` 目录都没有） |
| WS Upgrade | `HTTP/1.0 302 → disable.htm?...WebSocket` | `HTTP/1.1 400 invalid connection`（真边缘对假 ticket 的正常响应） |
| Bun 能否验证 | 否（自带库无此根） | 是（GlobalSign Root R3 原生在库内） |
| 当前状态 | 无限重连，日志刷 `isTrusted` | `voxloom` 持有多条到 `39.99.148.111:443` 的 ESTAB；近 400 行日志 `isTrusted` 计数 0 |

因无需绕路，故不产生「假章」与「协议拦截」两个问题。

## 5. 为什么现场一直看不出原因：日志把错误吞了

`dingtalk-stream/dist/client.mjs:344` 为 `console.warn("ERROR", err)`。
VoxLoom 的 `installRedactingConsole`（`src/secrets/credential-store.ts:401`）
经 `redactConsoleValue` 处理参数，其中仅对 `value instanceof Error` 特判输出
`name: message`。

Bun 的 WebSocket 错误对象是 **`ErrorEvent`，不是 `Error`**，于是落入通用对象分支，
按 `Object.entries()` 重建 —— 只剩自有可枚举键：

```js
Object.keys(err)  // => ["isTrusted"]
err.message       // => "WebSocket connection to 'wss://...' failed: TLS handshake failed"
```

`.message` 挂在原型 getter 上被丢弃，日志永远只有 `ERROR { isTrusted: true }`。
后果：**卡点一与卡点二在日志里长得一模一样，无法区分**。

## 6. 修复步骤

> 顺序建议：先做步骤 0（恢复可观测性），再做步骤 1，步骤 2 并行推进流程。
> 步骤 1、3 都在 `tengkang.tk` 名下，重建容器需要其登录 shell 的代理凭据。

### 步骤 0（推荐先做，VoxLoom 仓库侧）：让 ErrorEvent 的真实原因可见

改 `src/secrets/credential-store.ts` 的 `redactConsoleValue`，在 `instanceof Error`
分支旁增加对 `Event` / `ErrorEvent` 的解包，取出 `.type`、`.message`、`.error`
（`.error` 若为 Error 则递归按 Error 分支处理），再走脱敏。

**预期行为**：重编译部署后，`voxloom-serve.log` 中原来的
`ERROR { isTrusted: true }` 变为可读文本，例如
`ERROR ErrorEvent: WebSocket connection to 'wss://wss-open-connection.dingtalk.com/connect?ticket=...' failed: TLS handshake failed`。
据此可一眼区分卡在 TLS 还是 WS Upgrade。

### 步骤 1（na131t-sw657，卡点一）：给 Bun 注入 MITM 根证书

改 `/mnt/ssd/tengkang.tk/deploy/Dockerfile` 的 ENV 块：

```dockerfile
ENV PATH=/opt/venv/bin:/usr/local/bin:/usr/bin:/bin \
    NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/t-head-mitm-rootca.crt \
    KNOWLOOM_CONTROL_DIR=/mnt/ssd/tengkang.tk/knowloom-control \
    VOXLOOM_DATA_DIR=/mnt/ssd/tengkang.tk/voxloom-data \
    HOME=/home/tengkang.tk \
    TZ=Asia/Shanghai
```

写进 Dockerfile ENV 而非只在 `docker run -e`，理由：`ENV` 是构建期烘入镜像，
容器重建不会丢；该路径已存在于镜像内（`update-ca-certificates` 之前的 `cp` 步骤）。

随后按 HANDOVER.md step 2 / step 3 重建镜像并重建容器。

**预期行为（重要，别误判）**：此步完成后钉钉**仍不会恢复**。失败点从
「TLS 校验失败」前移到「WS Upgrade 收到 302」。若已做步骤 0，日志文本会从
`TLS handshake failed` 变为 `Unexpected server response: 302`；若未做步骤 0，
日志仍是 `ERROR { isTrusted: true }`，**看不出任何变化** —— 这不代表步骤 1 无效。

验证步骤 1 本身是否生效（不依赖白名单）：

```bash
docker exec voxloom-family sh -c 'echo "NODE_EXTRA_CA_CERTS=$NODE_EXTRA_CA_CERTS"; test -r "$NODE_EXTRA_CA_CERTS" && echo "CA file readable"'
```

预期输出路径且 `CA file readable`。

> 说明：`src/accounts/tenant-layout.ts` 已会把父进程的 `NODE_EXTRA_CA_CERTS` /
> `SSL_CERT_FILE` 透传进各账号 worker 环境，并把对应 CA 文件只读 bind 进
> bubblewrap 沙箱。因此主进程环境设置后，子 agent（Aerie）同样生效，无需额外改动。

### 步骤 2（外部流程，卡点二）：申请 WebSocket 协议白名单

向网络安全团队申请，在拦截方 `11.167.191.252` 的策略 `whitelist_test` 中放行：

- 目标：`wss-open-connection.dingtalk.com:443`
- 协议：WebSocket（`url_type=网络协议/WebSocket`）
- 来源机：`na131t-sw657.eng.t-head.cn`
- 业务理由：钉钉机器人 Stream 模式长连接，钉钉官方 SDK 唯一支持的接入方式

**预期行为**：放行后在容器内重跑 WS Upgrade 探测，响应从
`HTTP/1.0 302 → disable.htm` 变为 `HTTP/1.1 400 Bad Request / invalid connection`
（真实钉钉边缘对无效 ticket 的正常响应，与 sh01t-swu34 实测一致）。

探测脚本见附录 A。

### 步骤 3：最终验收

步骤 1 + 步骤 2 均完成后，重建容器（或等 SDK 在 ≤60 秒内自动重连）。

**预期行为，逐条核对**：

1. `/mnt/ssd/tengkang.tk/logs/voxloom-serve.log` 出现
   `[<ISO时间>] connect success`，且 `isTrusted` 不再增长
2. relay 日志出现一条**长时间不关闭**的 `conn ('127.0.0.1', NNNNN) -> <钉钉IP>`
   （此前所有连接均在 0.1–1.6 秒内关闭）
3. 宿主 `ss -tnp | grep :443` 可见 voxloom 进程持有的 ESTAB 连接
4. Console 中钉钉渠道健康状态由 `connecting` 变为已连接
5. 实际在钉钉里给机器人发一条消息，收到回复

## 7. 遗留风险

- **证书到期**：MITM 重签的 `*.dingtalk.com` 叶子证书 `notAfter = 2026-10-02`。
  若安全设备不自动续签，届时会再次中断，症状同卡点一。建议白名单落地后复查一次。
- **不要把这套 relay 方案搬到 sh01t-swu34**：那台直连即通，加 relay 与
  `--add-host` 只会引入 MITM 证书问题。
- **不建议用跨站 SSH 隧道绕开白名单**（na131t → sh01t-swu34 → 钉钉）。
  技术上前提成立（na131t 可达 sh01t:22；sh01t 出网干净且 sshd 允许转发），
  但该路径实质是规避安全团队的 WebSocket 管控策略，应先取得其同意。
  注：本方案的端到端链路**未经验证**，仅验证了各项前提。

---

## 附录 A：WS Upgrade 探测脚本

在 `voxloom-family` 容器内运行（该容器有 `--add-host` 映射，会走 relay）：

```bash
ssh <host> 'docker exec -i voxloom-family python3 -' < wsprobe.py
```

`wsprobe.py`：

```python
import socket, ssl

H = "wss-open-connection.dingtalk.com"
CA = "/usr/local/share/ca-certificates/t-head-mitm-rootca.crt"

ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
ctx.load_verify_locations(cafile=CA)          # 隔离：不加载默认证书

raw = socket.create_connection((H, 443), timeout=15)
tls = ctx.wrap_socket(raw, server_hostname=H)
cert = tls.getpeercert()
print("TLS OK", tls.version())
print("  subject", dict(x[0] for x in cert.get("subject", ())).get("commonName"))
print("  issuer ", dict(x[0] for x in cert.get("issuer", ())).get("commonName"))

tls.sendall((
    "GET /connect?ticket=probeticket HTTP/1.1\r\n"
    f"Host: {H}\r\n"
    "Upgrade: websocket\r\nConnection: Upgrade\r\n"
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
    "Sec-WebSocket-Version: 13\r\n\r\n"
).encode())

buf = b""
tls.settimeout(15)
try:
    while b"\r\n\r\n" not in buf and len(buf) < 4096:
        c = tls.recv(4096)
        if not c:
            break
        buf += c
except Exception as e:
    print("read failed", e)

print(buf[:500].decode("utf-8", "replace"))
line = buf.split(b"\r\n")[0].decode("utf-8", "replace")
if line.startswith("HTTP/1.1 101"):
    print("VERDICT: upgrade accepted")
elif b"disable.htm" in buf:
    print("VERDICT: BLOCKED by security appliance (whitelist)")
else:
    print("VERDICT: reached real dingtalk edge ->", line)
tls.close()
```

判读：

| 响应 | 含义 |
| --- | --- |
| `HTTP/1.0 302` + `disable.htm` | 卡点二未解决，白名单未放行 |
| `HTTP/1.1 400` + `invalid connection` | 链路已通（400 因探测用假 ticket），SDK 可正常建线 |
| `HTTP/1.1 101` | 升级成功 |
| TLS 阶段即失败 | 卡点一，或 relay/代理链路问题 |

## 附录 B：本次诊断的取证位置

| 项 | 位置 |
| --- | --- |
| 应用日志 | 容器内 `/mnt/ssd/tengkang.tk/logs/voxloom-serve.log`（**不进 `docker logs`**） |
| relay 日志 | `docker logs dingtalk-relay` |
| 现场文档 | `/mnt/ssd/tengkang.tk/deploy/`：`HANDOVER.md`、`dingtalk-wss-network-issue.md`、`Dockerfile`、`dingtalk-relay.py` |
| 重建命令 | `HANDOVER.md` 约 178–185 行 |
| SDK 错误打印点 | `node_modules/dingtalk-stream/dist/client.mjs:344` |
| 日志脱敏点 | `src/secrets/credential-store.ts:401`（`installRedactingConsole` / `redactConsoleValue`） |
| CA env 透传 | `src/accounts/tenant-layout.ts:90,260` |
