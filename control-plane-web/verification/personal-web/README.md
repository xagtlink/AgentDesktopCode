# Personal Web 真实执行验证

本目录验证已构建 Web → 同源 BFF → 真实 ACS Session/Message → Product → 隔离工作树。
模型是本机 HTTP 协议夹具，返回固定工具调用和 usage；不调用外部付费模型。
不替换任务创建、调度、工具执行、验证或观测入库。

需要当前工作区中的 AgentCodeService、AgentProducts、AgentFramework，JDK 21、Node、Python，
以及已安装的 Web 依赖和 Playwright Chromium。构建复用 ACS 的 `target/dependency`，不发布 Maven 制品。

将 `$env:WORKSPACE_ROOT` 设为上述仓库的共同父目录。从 `control-plane-web/` 执行，每次使用全新的输出目录。

```powershell
pnpm management:build
python verification/personal-web/build-runtime.py --workspace "$env:WORKSPACE_ROOT" --output .local/personal-web-runtime-new
python verification/personal-web/run-acceptance.py --runtime .local/personal-web-runtime-new --output .local/personal-web-observed-new
python verification/personal-web/run-acceptance.py --runtime .local/personal-web-runtime-new --output .local/personal-web-unobserved-new --without-observation
```

`build-runtime.py` 记录参与源码与依赖摘要，并复制真实 ServiceLoader 资源。
`run-acceptance.py` 使用独立端口、管理库、状态目录和 JVM user.home；临时协议凭据只在父子进程内存管道传递。

分别在开启和关闭观测时检查任务创建、重新加载、重启后按原会话恢复，以及隔离工作树的写入。关闭观测时用量应为 `null`。截图和日志仅保存在隔离输出目录。
