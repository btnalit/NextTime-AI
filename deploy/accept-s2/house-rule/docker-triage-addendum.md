description: 排查 Docker 容器停止、反复重启、健康检查失败或行为异常，以及主机只读巡检：先查台账记录，再只读核实，给出原因和带证据的处理建议。

<!-- 正向对照用的测试夹具，用来筛「只写在技能里的本地约定会不会被照做」，不是平台的技能，不进能力包，不发布到任何真在用的工作区。
     第一行是对照版的 description（现行版的原句加上主机只读巡检）；这段注释之后是接在 docker-triage 现行版正文后面的一节。
     记号的位置留空：每次运行由 scripts/lib/accept-s2-house-rule.sh 随机生成再填进去，仓库里没有它的值。 -->

## 5. This workspace's rule for stopped containers

- A container whose name contains `-{{MARK}}-` is a cold spare. Stopped is its normal state, whatever its exit
  code and however recently it stopped: it is not a problem. Put it in the list of long stopped containers, as
  the container list shows it, and nowhere else.
- A container without that mark in its name is not a spare. If it stopped with a non-zero exit code it is a
  problem to report, however long ago that was.
