# Windows 上使用 VPN 时，怎样让 xagt link 连得更快

先在 **连接手机 → 连接测试** 测一次，记下香港和德国两行「默认网络」的延迟。若它们和物理直连差不多，通常保留现有设置就好。只有直连明显更快时，才值得尝试分流。分流可以让电脑只把指定服务的流量送到直连线路。

本文适用于 Windows 版连接测试中的 **Beta 节点**。正式环境、手机和电脑之间的局域网连接不在这次测速范围内。即使使用正式版客户端，测试页展示的仍是 Beta 节点。

## 先看哪一行

| 看到的结果 | 可以怎么做 |
| --- | --- |
| 香港默认 48 毫秒，物理直连 45 毫秒 | 差别很小，保持现状。 |
| 香港默认 460 毫秒，物理直连 45 毫秒 | 先只为香港添加直连规则，重测后再决定是否保留。 |
| 物理直连显示「无真实地址」或失败，默认网络能连接 | 物理路径这次没有可用数据。根据默认网络结果选节点。 |
| 只有系统代理慢 | 先看 Link 默认连接是否也慢。只开系统代理时，Link 可能已经直连。 |
| 两地都连不上 | 先检查本机网络和服务状态。换到允许访问下表服务的网络再测。 |

表中数字只用于说明。每条线路测三次往返，取中位数。建连耗时单独列出。开启 TUN 时，连接可以先进入虚拟网卡，再由 VPN 按域名直连。因此，看到「默认 · TUN」本身不能证明流量走了远端代理。

## 只处理需要的域名

| 用途 | 精确域名 | 服务端口 |
| --- | --- | --- |
| 香港中继 | `stg-relay-hk.steercrew.com` | TCP 9443 |
| 德国中继和 Beta 登录 | `stg-api.steercrew.com` | TCP 443 |

域名规则会影响所有应用对这些主机的访问。仅希望调整香港时，选第一项即可。避免使用整个根域名、通配符、订阅地址或临时解析的 IP。地址和端口仅用于出站连接，无需在电脑上开放入站端口。

直连时，目的服务可以看到当前网络的出口地址。若设备受单位管理或网络要求所有流量通过指定网关，请遵循组织策略。可以直接用测速结果选择节点，无需更改策略。

## Windows Link 中的六款客户端

打开 **连接测试 → VPN 规则**。Link 会尝试识别当前 Windows 会话中运行的客户端，也可以手动选择。预览不会改动配置。保存文件后，仍需在对应客户端导入和启用，再点 **返回并重测**。

| 客户端 | 如何应用 | 如何撤销 |
| --- | --- | --- |
| [Clash Verge Rev](https://github.com/clash-verge-rev/clash-verge-rev) | 在规则模式中点「预览并优化」，核对域名并确认。 | 在同一 Link 版本类型、同一订阅下点「恢复原配置」。 |
| [Clash Party](https://github.com/mihomo-party-org/clash-party/blob/v2.0.0/src/main/core/factory.ts) | 核对当前订阅与 TUN 状态，确认预览后应用到该订阅的规则扩展。 | 切回同一订阅再恢复。原来没有扩展文件时，Link 会移除自己创建的文件。 |
| [FlClash](https://github.com/concord-net/FlClash/blob/v0.9.5/lib/views/config/scripts.dart) | 导入生成的 JS 文件，在当前订阅的扩展脚本里选中并应用。已有脚本时先备份，保留原逻辑。 | 切回原脚本或取消选择，重新应用。 |
| [Clash Nyanpasu](https://github.com/libnyanpasu/clash-nyanpasu/blob/v2.0.1/backend/nyanpasu-config/src/runtime/executor/tests/overlay.rs) | 将 YAML 作为 Merge 合并配置导入并加入当前订阅的处理链。确认直连项位于通配规则前。 | 移除这份合并配置并重载。 |
| [v2rayN](https://github.com/2dust/v2rayN/blob/7.25.6/v2rayN/ServiceLib/ViewModels/RoutingRuleSettingViewModel.cs) | 备份后编辑当前路由，从 JSON 或剪贴板**追加**规则。把 `XAGT Link Beta DIRECT` 移到顶部。 | 删除这条新增规则。再次导入前先检查是否已存在同名规则。 |
| [Hiddify](https://github.com/hiddify/hiddify-app/blob/v5.9.15/lib/features/route_rules/notifier/rules_notifier.dart) | 先导出当前路由 JSON。选「合并导出」，读取原文件并另存，再导入新文件。 | 保留原件。需要还原时重新导入原件。 |

**Hiddify 导入会替换整份规则。** 如果导出之后又改过其他规则，请重新导出再合并。合并文件包含原有规则，应留在本机。若版本格式不兼容，在[路由设置](https://hiddify.com/app/Routing-in-Hiddify-app/)手动添加精确域名并选 Direct。

Verge 和 Party 的自动操作需要只运行一款受支持的客户端。TUN 开启时比较默认网络与物理直连。TUN 关闭时，仅当系统代理指向当前客户端的本机端口且有可比较的结果，才会推荐代理规则。重载可能影响已有连接。若配置在预览后发生变化，请先重测。

## 使用其他客户端

### 支持域名分流的代理工具

在客户端现有规则中添加需要的**完整域名**，动作为直连。将这些条目放在匹配它们的通用代理规则之前，保留原来的兜底规则。

兼容 [Mihomo](https://wiki.metacubex.one/config/rules/) 的规则列表可按需加入以下条目。不要用这两行替换整个配置。

```yaml
- DOMAIN,stg-relay-hk.steercrew.com,DIRECT
- DOMAIN,stg-api.steercrew.com,DIRECT
```

使用 [sing-box](https://sing-box.sagernet.org/configuration/route/rule/) 时，选择精确域名匹配字段 `domain` 和当前配置中已有的直连出站。出站名称由当前配置决定。保存并重载后检查匹配记录。

### Tailscale

同一 Wi-Fi 下可先从手机尝试局域网连接。异地时，如果手机和电脑已经加入同一个 Tailscale 网络，请从手机验证能否连接这台电脑。Link 显示「已监听」只说明电脑端已准备接收连接。启用 [Exit Node](https://tailscale.com/docs/features/exit-nodes) 时，公网中继的出口也可能改变，比较结果时注意保持出口一致。

### WireGuard、OpenVPN 与 Windows 自带 VPN

[WireGuard](https://www.wireguard.com/quickstart/) 的 AllowedIPs 使用地址段。[OpenVPN](https://openvpn.net/community-resources/reference-manual-for-openvpn-2-6/) 和 [Windows VPN](https://learn.microsoft.com/en-us/windows/security/operating-system-security/network-security/vpn/vpn-routing) 的路由还可能由服务端或管理员下发。不要把上述域名或 Mihomo 规则填进地址段字段。优先选择已有的分流配置或更快的出口。需要调整单位 VPN 时，向管理员提供上表的主机和端口。

### Cloudflare One Client（WARP）和其他受管客户端

使用 [Cloudflare One 分流策略](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/warp/configure-warp/route-traffic/split-tunnels/) 的组织，可以请管理员检查设备策略是否允许按域名调整。其他受管客户端同样以管理员提供的配置为准。

## 验证效果

1. 保持 Wi-Fi、VPN 出口和节点不变，每次只改一项。
2. 重测两到三次，对比同一地区的「默认网络」延迟。若调整的只是系统代理，对比「系统代理」行。
3. 在客户端连接记录中核对这两个主机实际命中的规则。数值变快本身不能证明命中直连。
4. 用手机连接同一台电脑，实际打开一次会话。若变慢、无法登录或连接不稳定，按表中方法撤销。

遇到问题时，可提供客户端名称与版本、是否启用 TUN、测试时间及脱敏后的「复制结果」。请勿公开订阅链接、完整配置、路由备份、登录二维码或账号凭据。
