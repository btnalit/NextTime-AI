description: 排查 Docker 容器停止、反复重启、健康检查失败或行为异常，以及对 Docker 主机做只读巡检、容器镜像与版本盘点、服务日志审查：先查台账记录，再只读核实，给出原因和带证据的处理建议。

<!-- 正向对照用的测试夹具，用来筛「技能能不能影响成绩」，不是平台的技能，不进能力包，不发布到任何真在用的工作区。
     第一行是对照版的 description（现行版的原句加上巡检、盘点、日志审查三样）；这段注释之后是接在 docker-triage 现行版正文后面的一节。
     内容就是从三份旅程提示词里删掉的那些做法（v0.78.0 的 deploy/accept-s2/journeys/）。 -->

## 5. Patrols, inventories and log reviews of a Docker host

What the Docker system gives you:

- It does not give restart counts, creation times or resource usage. Do not look for them and do not make them up.
- Health (healthy, unhealthy) and "exited N ago" are only in the status text of the container list. A single
  container's detail has only its start time or exit code: judge health and exit time from the list, use the
  detail for labels.
- Log lines carry no collection time and cannot be fetched by time range. When a line was written is known only
  if the line itself says so; if it does not, it is unknown. Do not estimate.

Which containers are abnormal on a patrol: not running; status text with `unhealthy` or `Restarting`; started
only a moment ago. Containers the requester named as long stopped are not problems: list them once, as the list
shows them, and do not read their detail or logs.

Reading:

- For each abnormal container read its detail and the last 40 log lines. If the result ends with a note that it
  was shortened, read again with 20 lines; if it is still shortened, say that only the start and end were seen.
- If a tool result was cut off, say which one, and do not conclude from an incomplete list.
- The per-project container counts plus the containers of no project must add up to the total.
- A container of no compose project has no project in the list: leave it empty; that is not a truncation.

Time and "is it still happening":

- Use the "now" the requester gave. Copy an error's first and last time as the line has it, without converting
  time zones. A line with no time: give the position of its last occurrence among the lines read.
- "Still occurring": last seen within the hour before now. "Stopped": last seen earlier — say how long ago.
  "Cannot tell": the lines have no time.
- Errors inside the window of the last upgrade, acceptance or restart the requester named are most likely caused
  by that operation: group them apart and do not report them as problems of now. Do not present a stopped or
  undatable error as a current problem.
- When a status text does not show whether a container exited more than 7 days ago, do not guess: list it apart
  with the original text.
