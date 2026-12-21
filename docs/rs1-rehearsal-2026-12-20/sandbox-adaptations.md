# 演练沙箱的本地适配（只用于这次演练，不用于主机）

这里列的改动都只做在演练沙箱自己的检出里，没有提交，也不该照搬到主机。主机有 IPv6、gVisor、直连出网，
也不经代理 CA，下面这些问题在主机上都不存在，只有第 6 条（新版 docker compose）主机升级 compose 时可能碰到。

| # | 沙箱的限制 | 本地怎么改的 | 主机 |
|---|---|---|---|
| 1 | 内核没有 IPv6，`docker-socket-proxy` 绑 `[::]:2375` 起不来（haproxy：`Address family not supported by protocol`） | 本地检出的 `docker-compose.yml` 给 4 个 socket proxy 服务的 `environment` 加 `BIND_CONFIG: ":2375"` | 不改 |
| 2 | 没有 gVisor，`host-preflight.sh` 的 `runsc-run-test` 失败 | 只有这一项失败时放行，`WORKER_RUNTIME=runc` | 不改，主机用 runsc |
| 3 | 容器出网只能经会话代理，代理会重签 TLS | ① `accept-s2-sshd` 的 `apk add` 前把代理 CA 追加进系统证书、经代理转发器出网；② `pull-images.sh` 的 cosign 容器挂代理 CA（`SSL_CERT_FILE`）并经转发器出网。签名校验本身不变 | 不改 |
| 4 | 演练检出的 origin 是小写 `btnalit/nexttime-ai`，cosign 期望身份与签名里的 `btnalit/NextTime-AI` 大小写不同而失败 | 安装脚本把 origin 固定成 `https://github.com/btnalit/NextTime-AI` | 主机检出用的就是这个写法 |
| 5 | 容器不能直连公网 | `accept_s1.sh` 的 `egress-public-allowed`、`accept_s2.sh` 的 `step6-registered-egress-ok` 改成打 NOTE、不计入 | 不改 |
| 6 | docker compose v5.8.1 的 `docker compose run` 往 stderr 打 `Container … Creating/Created`，`accept_s2.sh` `ops_runner_step` 用 `2>&1` 收输出后判断不是 JSON | 跑验收前设 `COMPOSE_PROGRESS=quiet` | 主机升级 compose 后会碰到，见报告发现 6 |
| 7 | 版本相同，不做升级 | 安装用 `staging-rehearsal.sh` 的第 1–9 步（preflight、检出、host-init、`.env`、拉镜像验签、迁移、seed、up、基线验收），`--from` 与 `--to` 都是 v0.72.0，去掉同版本没有意义的预拉探针，停在 apply 之前 | — |

安装、验收、旅程三段都在一次性的沙箱里跑，结束后整套环境随沙箱回收。
