# Windows 上使用 VPN 时，怎样让 xagt link 连得更快

打开 **连接手机 → 连接测试**。登录后，在 **会员信息 → 跨设备连接** 点 **中继节点与测速** 也能直接打开同一页面。切换实际使用的节点请另点 **切换中继**。

上方自动测一次当前默认网络，显示当前环境目录中激活中继和对应服务节点的路径与延迟。点 **刷新** 只更新这组结果和服务状态。

点下方 **测试连接**，分别测试目录中每个节点的直连和代理（每个节点两项）。两组结果有各自的时间。对照表里的「默认」标出当前使用的路径类型。若已经直连，或两条路径延迟接近，通常保留现有设置就好。

Windows 连接测试使用当前环境服务端返回的公共中继目录，开发、预发布、生产和正式版客户端都只访问当前环境的中继与服务端点，不使用会员会话、设备身份或票据。目录中 `selectable` 只决定登录后能否在 **切换中继** 中选择该节点，测速页会显示所有具有有效 WSS 地址的节点。手机和主机之间的局域网连接不在这次测速范围内。

## 先看哪一行

| 看到的结果 | 可以怎么做 |
| --- | --- |
| `t-hk-01` 代理（默认）48 毫秒，直连 45 毫秒 | 差别很小，保持现状。 |
| `t-hk-01` 代理（默认）460 毫秒，直连 45 毫秒 | 可以尝试为 `t-hk-01` 启用直连，重测后再决定是否保留。 |
| 直连显示「无真实地址」或失败 | 这次无法比较，先保持当前配置。 |
| 代理行显示「无适用代理」 | 系统没有为这个地址提供代理。上方仍可查看默认连接结果。 |
| 代理行显示「代理 → 直连」 | 请求交给了代理客户端，客户端规则让它直接访问这个地址。 |
| 显示「VPN」，没有「默认」标签 | 连接进入了隧道，Link 未能确认最终出口。可在 VPN 客户端查看对应地址的连接记录。 |
| 所有节点都连不上 | 先检查本机网络和服务状态。换到允许访问目录中端点的网络再测。 |

每次测试用同一条连接测三次往返，取中位数，建连耗时单独列出。开启 TUN 后，VPN 仍可能按域名或 IP 规则选择直连。点 **查看配置** 可核对 TUN 状态、测试地址和当前路径。下方仅在 Tailscale 在线时显示手机监听和出口节点状态。

## 只处理需要的地址

目录中的每个节点对应一个连接地址。主机名节点使用 `DOMAIN,主机名,DIRECT`；IPv4 节点使用 `IP-CIDR,地址/32,DIRECT,no-resolve`；IPv6 节点使用 `IP-CIDR6,地址/128,DIRECT,no-resolve`。与服务登录同一主机的节点还会用于当前环境登录。优化窗口的预览和「复制规则」会按所选节点生成准确规则，直接使用即可。

代号与手机端一致。路径统一使用 `/relay/v1/sessions`，端口取自目录中的 endpoint（未指定时使用 TCP 443），仅用于测试连接和出站访问，无需在主机上开放入站端口。域名或 IP 规则会影响所有应用对相应地址的访问。仅希望调整某个中继时，只勾选该节点。避免使用整个根域名、通配符、订阅地址或临时解析的 IP。

直连时，目的服务可以看到当前网络的出口地址。若设备受单位管理或网络要求所有流量通过指定网关，请遵循组织策略。可以直接用测速结果选择节点，无需更改策略。

## Windows Link 中的七款客户端

打开 **连接测试 → 优化配置**。Link 会显示识别出的客户端名称，无法确定时显示「VPN」。可以在优化窗口手动选择客户端。预览不会改动配置。若选择导出文件，需在对应客户端导入和启用，再点 **返回并重测**。

| 客户端 | 如何应用 | 如何撤销 |
| --- | --- | --- |
| [Clash Verge Rev](https://github.com/clash-verge-rev/clash-verge-rev) | 在规则模式中点「保存并应用」，核对地址并确认。 | 在同一 Link 版本类型、同一订阅下点「预览恢复」。 |
| [Clash Party](https://github.com/mihomo-party-org/clash-party/blob/v2.0.0/src/main/core/factory.ts) | 核对当前订阅与 TUN 状态，确认预览后应用到该订阅的规则扩展。 | 切回同一订阅再恢复。原来没有扩展文件时，Link 会移除自己创建的文件。 |
| [Sparkle](https://github.com/xishang0128/sparkle/tree/1.26.9) | 勾选节点，点「保存并应用」。即使没有直连测速结果，也能写入当前订阅的独立 YAML 覆写并重载。 | 选择同一订阅，点「预览恢复」移除 Link 创建的覆写。 |
| [FlClash](https://github.com/concord-net/FlClash/blob/v0.9.5/lib/views/config/scripts.dart) | 导入生成的 JS 文件，在当前订阅的扩展脚本里选中并应用。已有脚本时先备份，保留原逻辑。 | 切回原脚本或取消选择，重新应用。 |
| [Clash Nyanpasu](https://github.com/libnyanpasu/clash-nyanpasu/blob/v2.0.1/backend/nyanpasu-config/src/runtime/executor/tests/overlay.rs) | 将 YAML 作为 Merge 合并配置导入并加入当前订阅的处理链。确认直连项位于通配规则前。 | 移除这份合并配置并重载。 |
| [v2rayN](https://github.com/2dust/v2rayN/blob/7.25.6/v2rayN/ServiceLib/ViewModels/RoutingRuleSettingViewModel.cs) | 备份后编辑当前路由，从 JSON 或剪贴板**追加**规则。把 `XAGT Link Beta DIRECT` 移到顶部。 | 删除这条新增规则。再次导入前先检查是否已存在同名规则。 |
| [Hiddify](https://github.com/hiddify/hiddify-app/blob/v5.9.15/lib/features/route_rules/notifier/rules_notifier.dart) | 先导出当前路由 JSON。选「合并导出」，读取原文件并另存，再导入新文件。 | 保留原件。需要还原时重新导入原件。 |

**Hiddify 导入会替换整份规则。** 如果导出之后又改过其他规则，请重新导出再合并。合并文件包含原有规则，应留在本机。若版本格式不兼容，在[路由设置](https://hiddify.com/app/Routing-in-Hiddify-app/)手动添加精确域名或 IP 地址并选 Direct。

Sparkle 需要 TUN 或由它接管的系统代理。全局模式下，确认后运行中的核心会临时切到规则模式，所有应用的流量都会受影响。Link 不改 Sparkle 的默认模式。重启或刷新订阅后请检查规则模式及当前订阅的 Xagt Link DIRECT 覆写。保存后 Link 用新连接确认每个所选地址都命中 DIRECT，并检查服务可用性。验证失败时会尝试自动恢复。直连不保证更快。

Verge、Party 和 Sparkle 的自动操作需要只运行一款受支持的客户端。TUN 开启时，Link 会对比默认网络和物理网卡直连。TUN 关闭时，仅当系统代理指向当前客户端的本机端口且有可比较的结果，才会推荐代理规则。重载可能影响已有连接。若配置在预览后发生变化，请先重测。

## 使用其他客户端

### 支持域名或 IP 地址分流的代理工具

在客户端现有规则中添加需要的**完整主机名或 IP 地址**，动作为直连。将这些条目放在匹配它们的通用代理规则之前，保留原来的兜底规则。

兼容 [Mihomo](https://wiki.metacubex.one/config/rules/) 的规则列表可直接使用优化窗口「复制规则」生成的条目。以下仅为三种节点格式示例，请以当前环境目录和优化窗口生成的实际规则为准：

```yaml
- DOMAIN,relay.example.test,DIRECT
- IP-CIDR,203.0.113.10/32,DIRECT,no-resolve
- IP-CIDR6,2001:db8::1/128,DIRECT,no-resolve
```

不要用这些行替换整个配置。使用 [sing-box](https://sing-box.sagernet.org/configuration/route/rule/) 时，选择精确域名或 IP 匹配字段（`domain`、`ip_cidr`）和当前配置中已有的直连出站。出站名称由当前配置决定。保存并重载后检查匹配记录。

### Tailscale

同一 Wi-Fi 下可先从手机尝试局域网连接。异地时，如果手机和主机已经加入同一个 Tailscale 网络，请从手机验证能否连接这台主机。Link 显示「已监听」只说明主机端已准备接收连接。启用 [Exit Node](https://tailscale.com/docs/features/exit-nodes) 时，公网中继的出口也可能改变，比较结果时注意保持出口一致。

### WireGuard、OpenVPN 与 Windows 自带 VPN

[WireGuard](https://www.wireguard.com/quickstart/) 的 AllowedIPs 使用地址段。[OpenVPN](https://openvpn.net/community-resources/reference-manual-for-openvpn-2-6/) 和 [Windows VPN](https://learn.microsoft.com/en-us/windows/security/operating-system-security/network-security/vpn/vpn-routing) 的路由还可能由服务端或管理员下发。不要把主机名、单个 IP 或 Mihomo 规则填进地址段字段。优先选择已有的分流配置或更快的出口。需要调整单位 VPN 时，向管理员提供目录中的主机地址和端口。

### Cloudflare One Client（WARP）和其他受管客户端

使用 [Cloudflare One 分流策略](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/warp/configure-warp/route-traffic/split-tunnels/) 的组织，可以请管理员检查设备策略是否允许按域名或 IP 地址调整。其他受管客户端同样以管理员提供的配置为准。

## 验证效果

1. 保持 Wi-Fi、VPN 出口和节点不变，每次只改一项。
2. 点「刷新」对比同一节点默认网络的延迟。再点「测试连接」更新下方所有节点结果。若只调整了系统代理，请重点检查「代理」行。
3. 在客户端连接记录中核对所选节点地址实际命中的规则。数值变快本身不能证明命中直连。
4. 用手机连接同一台主机，实际打开一次会话。若变慢、无法登录或连接不稳定，按表中方法撤销。

遇到问题时，可提供客户端名称与版本、是否启用 TUN、测试时间和隐去个人信息的测速截图。请勿公开订阅链接、完整配置、路由备份、登录二维码或账号凭据。
