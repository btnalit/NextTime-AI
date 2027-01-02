# Changelog

## [0.81.0](https://github.com/btnalit/NextTime-AI/compare/v0.80.0...v0.81.0) (2027-01-02)


### Features

* checks per Procedure version, and the verdict each Skill version was published on (RS4-2) ([#2051](https://github.com/btnalit/NextTime-AI/issues/2051)) ([1e1c80b](https://github.com/btnalit/NextTime-AI/commit/1e1c80bd212e092d13c2ad6c799f74e0e682baee))
* **deploy:** docker-socket-proxy-collector lets through only what the collector sends (legacy 1281) ([#2057](https://github.com/btnalit/NextTime-AI/issues/2057)) ([d7df400](https://github.com/btnalit/NextTime-AI/commit/d7df400ab272d37ece22f61b4a3ebf8b206e4ae5))
* **deploy:** docker-socket-proxy-gate lets through only what the docker gate sends (legacies 1164, 1221, 1245) ([#2045](https://github.com/btnalit/NextTime-AI/issues/2045)) ([55b9e9c](https://github.com/btnalit/NextTime-AI/commit/55b9e9c2513d72df6ac47ef65ab687e73edec79d))
* **deploy:** the two docker socket proxies of the runtime let through only what their clients send (legacy 1281) ([#2063](https://github.com/btnalit/NextTime-AI/issues/2063)) ([34f18ca](https://github.com/btnalit/NextTime-AI/commit/34f18ca6a9e6ee30f433c5107bd5f95de65d9503))
* **gates:** the docker gate reads a platform service’s log only once an administrator named it (legacy 1164) ([#2060](https://github.com/btnalit/NextTime-AI/issues/2060)) ([fa057c8](https://github.com/btnalit/NextTime-AI/commit/fa057c87e4274e48cec8b1dca64f71fc08063d0f))
* **goal:** a goal made from a Procedure holds its operation and approval steps (GO19b-3) ([#2061](https://github.com/btnalit/NextTime-AI/issues/2061)) ([df963f8](https://github.com/btnalit/NextTime-AI/commit/df963f837e139560ad0078c6a2ef0768cc3772ac))
* **goal:** a plan written by hand holds actions, and the plan editor edits them (GO19b-4-3) ([#2067](https://github.com/btnalit/NextTime-AI/issues/2067)) ([b27a908](https://github.com/btnalit/NextTime-AI/commit/b27a908818d42b38edaed1238257c8675b38766b))
* **goal:** a Procedure with actions and checkpoints makes goals and runs on a schedule (GO19b-4-4) ([#2068](https://github.com/btnalit/NextTime-AI/issues/2068)) ([ab29a6f](https://github.com/btnalit/NextTime-AI/commit/ab29a6f9cb9d72338839436d9b8d5281c5181aa6))
* **goal:** read reading-compare checks stored by a later version (OC-0) ([#2022](https://github.com/btnalit/NextTime-AI/issues/2022)) ([ab5114c](https://github.com/btnalit/NextTime-AI/commit/ab5114c69df7ff009595128a590c00eac703505c))
* **goal:** the advancer runs a goal's operation steps (GO19b-2) ([#2058](https://github.com/btnalit/NextTime-AI/issues/2058)) ([b73259f](https://github.com/btnalit/NextTime-AI/commit/b73259fc892e9c325eb114ff16bd7a7ef12f02b5))
* **goal:** the database holds a goal step's own request to what its plan confirmed (GO19b-2) ([#2052](https://github.com/btnalit/NextTime-AI/issues/2052)) ([d2a5201](https://github.com/btnalit/NextTime-AI/commit/d2a520132a38f00a99959956279255469c2ae2a5))
* **goal:** what a plan's actions come to is said before it is confirmed and at each checkpoint (GO19b-4-2) ([#2066](https://github.com/btnalit/NextTime-AI/issues/2066)) ([fd1ebae](https://github.com/btnalit/NextTime-AI/commit/fd1ebae63a1eb4dd7405f0c41530d433a862ebc3))
* **kernel:** how the workspace's goals have done (RS4-1, AN5) ([#2040](https://github.com/btnalit/NextTime-AI/issues/2040)) ([4d743c5](https://github.com/btnalit/NextTime-AI/commit/4d743c52da0b6cd243a7ba688cd2c9655f32b033))
* **llm-proxy:** account for the entry agent's memory calls on their own, outside any Turn (E4-1b) ([#2046](https://github.com/btnalit/NextTime-AI/issues/2046)) ([40a6641](https://github.com/btnalit/NextTime-AI/commit/40a664180644ed11da5f692322fd389f9d7abe5f))
* **loop:** 流程改动账本，到期由巡检按读数下结论 ([#2033](https://github.com/btnalit/NextTime-AI/issues/2033)) ([e708114](https://github.com/btnalit/NextTime-AI/commit/e708114d4d358d7d62ffe63cb2ec9d0bae4f5cae))
* **loop:** 巡检报 token 花在哪、常驻会话过没过轮换线 ([#2050](https://github.com/btnalit/NextTime-AI/issues/2050)) ([ebcae65](https://github.com/btnalit/NextTime-AI/commit/ebcae654fe3d647cf08be412502e52bbaca6d361))
* members follow their own action requests, and both audit logs filter by time (C-017, C-021) ([#2029](https://github.com/btnalit/NextTime-AI/issues/2029)) ([09e550e](https://github.com/btnalit/NextTime-AI/commit/09e550e9dda30c6b0e7c8bd0a100819e6cc4921e))
* **task:** a Worker whose capabilities leave out assert_fact writes no Facts (legacy 1186) ([#2028](https://github.com/btnalit/NextTime-AI/issues/2028)) ([b3dc89a](https://github.com/btnalit/NextTime-AI/commit/b3dc89a92ad303a938f20ebd1ab4d97a9f1478ad))
* **web:** catalog and packs follow the design (console-14b) ([#2027](https://github.com/btnalit/NextTime-AI/issues/2027)) ([7aaa59e](https://github.com/btnalit/NextTime-AI/commit/7aaa59e9a158e45b1ef7c31cb77839079e2af9dd))
* **web:** connections and evaluation follow the design (console-14d) ([#2044](https://github.com/btnalit/NextTime-AI/issues/2044)) ([417209a](https://github.com/btnalit/NextTime-AI/commit/417209ad46d757a62a8bf637872a07cfe9e5c2b0))
* **web:** one word for each concept across the console (console batch 12, part 2) ([#2053](https://github.com/btnalit/NextTime-AI/issues/2053)) ([00fa554](https://github.com/btnalit/NextTime-AI/commit/00fa554af7582ac22decd0886a683f948eb9b677))
* **web:** platform overview, status and settings follow the design (console-10b) ([#2019](https://github.com/btnalit/NextTime-AI/issues/2019)) ([9698c0e](https://github.com/btnalit/NextTime-AI/commit/9698c0eaf63e34a8be296a68c010c4dd888d8375))
* **web:** reconnect by itself, missing tips, and text that knows who reads it (console batch 12, part 1) ([#2048](https://github.com/btnalit/NextTime-AI/issues/2048)) ([51dc592](https://github.com/btnalit/NextTime-AI/commit/51dc5926671ad7c36f65beafcac75dfce14afe4d))
* **web:** say which reported facts are not in the graph, and which step writes none (legacy 1186) ([#2042](https://github.com/btnalit/NextTime-AI/issues/2042)) ([73328f9](https://github.com/btnalit/NextTime-AI/commit/73328f98f4a6e29e22a2ab5dc1bc143eb657334f))
* **web:** the graph page follows the design (console-14c) ([#2035](https://github.com/btnalit/NextTime-AI/issues/2035)) ([e2673d1](https://github.com/btnalit/NextTime-AI/commit/e2673d14a3dfc83efa33f5f6fa773359e5acb2bd))
* **web:** the other platform pages follow the design (console-10c) ([#2037](https://github.com/btnalit/NextTime-AI/issues/2037)) ([a519366](https://github.com/btnalit/NextTime-AI/commit/a519366dd748319308e92d732c3910f3432e6630))
* **web:** the results tab of 目标 (RS4-1) ([#2049](https://github.com/btnalit/NextTime-AI/issues/2049)) ([acdcd71](https://github.com/btnalit/NextTime-AI/commit/acdcd71e1057702082943f260ea0f96eac34b0da))
* what goals cost, by model, for the owner (RS4-3) ([#2055](https://github.com/btnalit/NextTime-AI/issues/2055)) ([16e6b9d](https://github.com/btnalit/NextTime-AI/commit/16e6b9dacc86b202f2a6385fa4093a12d225e349))
* **workspace:** an owner can add a removed member back, and disconnect a system (C-010, C-011) ([#2026](https://github.com/btnalit/NextTime-AI/issues/2026)) ([c9bbdba](https://github.com/btnalit/NextTime-AI/commit/c9bbdbae3108397671a965648759b7d662f2bb5f))


### Bug Fixes

* **goal:** a Procedure step waits for the steps it takes from, in the kernel and on the console (GO19b-4-1) ([#2064](https://github.com/btnalit/NextTime-AI/issues/2064)) ([d8a57fd](https://github.com/btnalit/NextTime-AI/commit/d8a57fd490644ad3b1b4d93aff0c02b7141db5e3))
* **goal:** a second goal proposed in one turn is refused with a code, not a 500 (legacy 1268) ([#2031](https://github.com/btnalit/NextTime-AI/issues/2031)) ([1bec0f8](https://github.com/btnalit/NextTime-AI/commit/1bec0f8d5e32fe792c9d26f2720413b3f082a2b8))
* **goal:** what publishing a Procedure is refused for no longer copies the draft (legacy 1202) ([#2070](https://github.com/btnalit/NextTime-AI/issues/2070)) ([f5883f9](https://github.com/btnalit/NextTime-AI/commit/f5883f9700b9fc09c82777a452e56d5d41b16787))
* **kernel:** complete the masking of tool-call records (legacy 1239) ([#2030](https://github.com/btnalit/NextTime-AI/issues/2030)) ([4511157](https://github.com/btnalit/NextTime-AI/commit/45111576e8093e9a549877783cde48a2fd080259))
* **loop:** a merge of main that drops one of its files is told apart when compare calls it a rename (legacy 1301) ([#2071](https://github.com/btnalit/NextTime-AI/issues/2071)) ([a3c1b10](https://github.com/btnalit/NextTime-AI/commit/a3c1b1078568c6dd024e2a4c77ac5accc7df853f))
* **redaction:** complete where a value may start, and number like-named fields (legacies 1269, 1273) ([#2038](https://github.com/btnalit/NextTime-AI/issues/2038)) ([30f720a](https://github.com/btnalit/NextTime-AI/commit/30f720a3aaed1066ad8d0219063750719a1c810e))
* **redaction:** value rules, tail check and stream agree on where a value may start (legacy 1016) ([#2032](https://github.com/btnalit/NextTime-AI/issues/2032)) ([e17dae3](https://github.com/btnalit/NextTime-AI/commit/e17dae3bcd63af1fd232c795a5e936c468d0344b))
* show a gate that refuses its own operations as misconfigured ([#2023](https://github.com/btnalit/NextTime-AI/issues/2023)) ([b4e1648](https://github.com/btnalit/NextTime-AI/commit/b4e16485d95c88b99d3a87652937044af3baaef4))

## [0.80.0](https://github.com/btnalit/NextTime-AI/compare/v0.79.0...v0.80.0) (2027-01-01)


### Features

* **goal:** look at a goal's own checks before its work, and pause when one is not as it says (RS2-1) ([#1986](https://github.com/btnalit/NextTime-AI/issues/1986)) ([d50a163](https://github.com/btnalit/NextTime-AI/commit/d50a163970b990b073598024037cbc19669c7468))
* **goal:** the agents write what a goal's checks expect, and staging holds it to them (RS2-3) ([#2015](https://github.com/btnalit/NextTime-AI/issues/2015)) ([093cf3e](https://github.com/btnalit/NextTime-AI/commit/093cf3e0e8220f84db9ddce987a9e4dcf950afff))
* **loop:** a seat is not asked again about a commit that changed none of its files (loop-review-rounds) ([#2013](https://github.com/btnalit/NextTime-AI/issues/2013)) ([c5fd10a](https://github.com/btnalit/NextTime-AI/commit/c5fd10abaad1658a554be121d4cac7a025813388))
* **task:** put the text of the Skills a WorkerDefinition names into the Worker's system prompt (legacy 1238) ([#1988](https://github.com/btnalit/NextTime-AI/issues/1988)) ([3e2dd8d](https://github.com/btnalit/NextTime-AI/commit/3e2dd8df13725462f561d892d6c149c05e99c9a2))
* **web:** audit opens on its records, one table with the filters above it (console-9d) ([#2003](https://github.com/btnalit/NextTime-AI/issues/2003)) ([8d29b88](https://github.com/btnalit/NextTime-AI/commit/8d29b88bde56fc73d45ed137fd5aa199f778026d))
* **web:** members table with roles in the row, what a member can do, and the role matrix (console-9a) ([#2000](https://github.com/btnalit/NextTime-AI/issues/2000)) ([b05f5cd](https://github.com/btnalit/NextTime-AI/commit/b05f5cde9423e6707b836eafc20588c78769ba8d))
* **web:** platform users and workspaces follow the design (console-10a) ([#2005](https://github.com/btnalit/NextTime-AI/issues/2005)) ([61d3906](https://github.com/btnalit/NextTime-AI/commit/61d390636e43b658a9520b7f43f4592333c52d3d))
* **web:** show what the platform saw of a goal's checks before its work (RS2-2) ([#2007](https://github.com/btnalit/NextTime-AI/issues/2007)) ([41c37c7](https://github.com/btnalit/NextTime-AI/commit/41c37c75dd30c10759678cf789a542a191826071))
* **web:** sign-in pages as designed (console-11c) ([#1990](https://github.com/btnalit/NextTime-AI/issues/1990)) ([a703e5c](https://github.com/btnalit/NextTime-AI/commit/a703e5c5c78776adcbab05915a87078024425e01))
* **web:** split models and quotas into four tabs, with rule filters and the always-allow list ([#2001](https://github.com/btnalit/NextTime-AI/issues/2001)) ([6e2c145](https://github.com/btnalit/NextTime-AI/commit/6e2c145c2362b432519853511fdbed6c0d6042fb))
* **web:** systems & access as designed (console-9c) ([#1993](https://github.com/btnalit/NextTime-AI/issues/1993)) ([752e3ee](https://github.com/btnalit/NextTime-AI/commit/752e3ee6411bd1fa5ccdf1bbff9db93fb289ffe6))


### Bug Fixes

* **auth:** one answer for every sign-in that is turned down, and an audit row for a locked account (legacy 1248) ([#1998](https://github.com/btnalit/NextTime-AI/issues/1998)) ([1c8dcf2](https://github.com/btnalit/NextTime-AI/commit/1c8dcf2f141febdae6f4d7a69645146bf284daf1))
* **deps:** raise ws, minimatch, hono and grpc-js past the advisories of 2026-12-31 ([#2014](https://github.com/btnalit/NextTime-AI/issues/2014)) ([7ba849b](https://github.com/btnalit/NextTime-AI/commit/7ba849bcc435a4b3b4c4272ee229282a883f02ea))
* make the ssh onboarding checklist work end to end and rehearse it on staging ([#1999](https://github.com/btnalit/NextTime-AI/issues/1999)) ([3adcba4](https://github.com/btnalit/NextTime-AI/commit/3adcba49073172678ba951dcbe6341dd8b2e2481))
* **policy:** how an approval rule for one system joins the one for every system (legacy 1251) ([#2002](https://github.com/btnalit/NextTime-AI/issues/2002)) ([1d36112](https://github.com/btnalit/NextTime-AI/commit/1d361128bf53c45d2167fa52e8b3d0642e611baa))
* **staging:** right answers of real-model runs no longer read as failures ([#1979](https://github.com/btnalit/NextTime-AI/issues/1979)) ([f43a466](https://github.com/btnalit/NextTime-AI/commit/f43a46643b8121fc4f73f89934720be9926ff0ed))
* **web:** a list that arrives late no longer undoes a click or a change ([#2012](https://github.com/btnalit/NextTime-AI/issues/2012)) ([bc86dcf](https://github.com/btnalit/NextTime-AI/commit/bc86dcfb1219de5eec5033313f070efbd8c5529b))
* **web:** say whom a goal at a checkpoint waits for, and clear six small console legacies ([#1996](https://github.com/btnalit/NextTime-AI/issues/1996)) ([d29e23e](https://github.com/btnalit/NextTime-AI/commit/d29e23e28d637d167c1f98d025ec46d5484d1586))

## [0.79.0](https://github.com/btnalit/NextTime-AI/compare/v0.78.0...v0.79.0) (2026-12-26)


### Features

* **gatekeepers:** container logs carry their time and can be read since a moment (legacy 1187) ([#1977](https://github.com/btnalit/NextTime-AI/issues/1977)) ([3bd78c8](https://github.com/btnalit/NextTime-AI/commit/3bd78c803c370a450ce0ac62d8b258d3ff8fd0a8))
* **goals:** a plan may stop for a person, who decides in the console (GO19a-2) ([#1970](https://github.com/btnalit/NextTime-AI/issues/1970)) ([4ae4c9a](https://github.com/btnalit/NextTime-AI/commit/4ae4c9a75510d0fde95f6aa527c6b8c85ebc4e2b))
* **goals:** a step starts with text in which a credential was redacted (legacy 1215) ([#1972](https://github.com/btnalit/NextTime-AI/issues/1972)) ([d707d9d](https://github.com/btnalit/NextTime-AI/commit/d707d9d6f7f4c3e95f9ec100f67f26f920570724))
* **goals:** say which step a paused goal could not start, and why (legacy 1216, 1227, 1228) ([#1962](https://github.com/btnalit/NextTime-AI/issues/1962)) ([228d4ab](https://github.com/btnalit/NextTime-AI/commit/228d4ab9b5a01238142e35e7621f9aaa0ba17204))
* **kernel:** people decide the checkpoints of a goal, second slice (GO19a-1) ([#1959](https://github.com/btnalit/NextTime-AI/issues/1959)) ([3464709](https://github.com/btnalit/NextTime-AI/commit/346470962f72ebaeb2a9cc757ef76d613e707b97))
* **loop:** the merge gate refuses a third record PR in a day ([#1966](https://github.com/btnalit/NextTime-AI/issues/1966)) ([3d25c84](https://github.com/btnalit/NextTime-AI/commit/3d25c8435613012bf9a4d4541cfb58244a7b23d4))
* **task:** a Task names the goal it works for (C-038) ([#1978](https://github.com/btnalit/NextTime-AI/issues/1978)) ([19a1c88](https://github.com/btnalit/NextTime-AI/commit/19a1c88bc6d18f82d5935224c8dabc77692550b6))
* **task:** record whether a Worker read each Skill it loaded, and count the rest apart (legacy 1238) ([#1980](https://github.com/btnalit/NextTime-AI/issues/1980)) ([fd3f4a5](https://github.com/btnalit/NextTime-AI/commit/fd3f4a53dc48721af3d9c28e80316620869f5702))
* **web:** empty states on the page, one shape of page header (console batch 8b) ([#1969](https://github.com/btnalit/NextTime-AI/issues/1969)) ([d5e0658](https://github.com/btnalit/NextTime-AI/commit/d5e06586a624db3749c4c17be4bdb51f914bbc4a))
* **web:** goals as a table, tasks by what was asked, reviews that lead to their goal (console batches 11b, 11d) ([#1984](https://github.com/btnalit/NextTime-AI/issues/1984)) ([513b63a](https://github.com/btnalit/NextTime-AI/commit/513b63a58750a1350ff0272dc6a2ed4476dc19b7))
* **web:** lay out approvals as designed (console-11a) ([#1985](https://github.com/btnalit/NextTime-AI/issues/1985)) ([7c9d95d](https://github.com/btnalit/NextTime-AI/commit/7c9d95d0562cc80789cc993b02faab4d8d0c8920))
* **web:** relay the today page and say what the agent can use only there (console batch 14a) ([#1971](https://github.com/btnalit/NextTime-AI/issues/1971)) ([b184914](https://github.com/btnalit/NextTime-AI/commit/b184914fcd0e8a33ea2e3b1c8788c0355556d7e3))


### Bug Fixes

* **goals:** the hint on a long wait compares it with the time the goal has left (legacy 1233) ([#1982](https://github.com/btnalit/NextTime-AI/issues/1982)) ([e0964ff](https://github.com/btnalit/NextTime-AI/commit/e0964ffd0b13f2c16490f7d86357c7539d93a015))
* **kernel:** keep a Worker's gate result as long as the Worker read it (legacy 1218) ([#1973](https://github.com/btnalit/NextTime-AI/issues/1973)) ([a984183](https://github.com/btnalit/NextTime-AI/commit/a984183a04e9bb97eaad4eab2808d05e9f9063a5))
* **platform-extension:** a compaction keeps the end of a long tool result, and a Turn has a most of them (legacy 1213, 1214) ([#1974](https://github.com/btnalit/NextTime-AI/issues/1974)) ([e9ba4c4](https://github.com/btnalit/NextTime-AI/commit/e9ba4c4b033cbfcadfb3e9ac70529cd50906031e))
* **web:** open explanations on tap and Tab, not only on hover (legacy 1143) ([#1975](https://github.com/btnalit/NextTime-AI/issues/1975)) ([11e8f4b](https://github.com/btnalit/NextTime-AI/commit/11e8f4b53ec573d8fbdf2975ecb2c56c61bc9151))
* **web:** open the explanations of grants, providers and admin pages too (legacy 1143) ([#1981](https://github.com/btnalit/NextTime-AI/issues/1981)) ([524f831](https://github.com/btnalit/NextTime-AI/commit/524f83194ae3431273b00c7c7eeb62f884a2b1af))
* **web:** 对话审批卡片的参数显示补全 (legacy 1242) ([#1989](https://github.com/btnalit/NextTime-AI/issues/1989)) ([487f26d](https://github.com/btnalit/NextTime-AI/commit/487f26da73bd6451c8ae2625ec3ac6a4c87d2236))
* **web:** 能力目录的 Skill / 流程发布框，按草稿摘要重置核对状态，和 Operation 一致 ([#1963](https://github.com/btnalit/NextTime-AI/issues/1963)) ([4d6d790](https://github.com/btnalit/NextTime-AI/commit/4d6d790d54cab4f8ec24c6773ec8ae984910b591))

## [0.78.0](https://github.com/btnalit/NextTime-AI/compare/v0.77.0...v0.78.0) (2026-12-25)


### Features

* **kernel:** a goal can wait for a person's decision, first slice (GO19a-1) ([#1949](https://github.com/btnalit/NextTime-AI/issues/1949)) ([fac08a7](https://github.com/btnalit/NextTime-AI/commit/fac08a77673372b796d1c03d926847d8bb454fa6))
* **loop:** a seat looks again at an R3 file that main changed under its pass ([#1952](https://github.com/btnalit/NextTime-AI/issues/1952)) ([c64c6be](https://github.com/btnalit/NextTime-AI/commit/c64c6be14b5044c7ea4a71bcd903859d20361e25))
* **loop:** the seats' verdicts are a status on the pull request ([#1955](https://github.com/btnalit/NextTime-AI/issues/1955)) ([16e452b](https://github.com/btnalit/NextTime-AI/commit/16e452bb7ddccf4bf360d96a0e0dcc98d43b972f))
* **runtime:** upgrade pi from 1.1.0 to 1.11.0 ([#1947](https://github.com/btnalit/NextTime-AI/issues/1947)) ([a29ffea](https://github.com/btnalit/NextTime-AI/commit/a29ffeabaa9e44314cf0a314c856a9d325d0bb63))
* **web:** one filter bar, one table frame and row menus across the console (batch 8a) ([#1943](https://github.com/btnalit/NextTime-AI/issues/1943)) ([7f0671a](https://github.com/btnalit/NextTime-AI/commit/7f0671a73f293d91738eb649f02abe12600ed4b5))
* **web:** the chat page's message box, header, empty chat and list as designed (batch 13c) ([#1954](https://github.com/btnalit/NextTime-AI/issues/1954)) ([be84ea4](https://github.com/btnalit/NextTime-AI/commit/be84ea43a3e632ff12974b6b1528a32e7dd11f2e))
* **web:** the requester marks an achieved goal as not achieved, and takes it back (RS3-3) ([#1961](https://github.com/btnalit/NextTime-AI/issues/1961)) ([966232d](https://github.com/btnalit/NextTime-AI/commit/966232d3cd6091294b682290d1219fcf108a0ea2))


### Bug Fixes

* **deploy:** the platform installs on a host whose kernel has no IPv6 (legacy 1219) ([#1942](https://github.com/btnalit/NextTime-AI/issues/1942)) ([542f9d5](https://github.com/btnalit/NextTime-AI/commit/542f9d5619036be2ae5056c1f3dd16f6a0f8497a))
* **goal:** say when a review cannot see a step its subject works from (legacy 1182) ([#1956](https://github.com/btnalit/NextTime-AI/issues/1956)) ([669490d](https://github.com/btnalit/NextTime-AI/commit/669490d6f1127c27ffcc8d232f329f8c6b69b0de))
* **web:** the first row opens with the list, so a click right after is not undone ([#1958](https://github.com/btnalit/NextTime-AI/issues/1958)) ([c028b45](https://github.com/btnalit/NextTime-AI/commit/c028b454b9bf64e629fdd9b17a6adb4b44f3da9c))

## [0.77.0](https://github.com/btnalit/NextTime-AI/compare/v0.76.0...v0.77.0) (2026-12-25)


### Features

* **chat:** queue a person's Turns across their Chats instead of refusing the later ones ([#1910](https://github.com/btnalit/NextTime-AI/issues/1910)) ([9e8e7fd](https://github.com/btnalit/NextTime-AI/commit/9e8e7fd0aadf038da29da0f4cd0d58695c83fc8d))
* **dev:** a verify skill, so cloud authors check their own change end to end ([#1916](https://github.com/btnalit/NextTime-AI/issues/1916)) ([175538f](https://github.com/btnalit/NextTime-AI/commit/175538fb19da83f49ad758eba55115634ac43d8a))
* **dev:** a verify skill, so cloud authors check their own change end to end ([#1916](https://github.com/btnalit/NextTime-AI/issues/1916)) ([175538f](https://github.com/btnalit/NextTime-AI/commit/175538fb19da83f49ad758eba55115634ac43d8a))
* **goal:** let a requester mark an achieved goal as not achieved after all, and stop it counting as a good precedent ([#1932](https://github.com/btnalit/NextTime-AI/issues/1932)) ([a2afbc7](https://github.com/btnalit/NextTime-AI/commit/a2afbc73c83cae7e48e3f02b645569babb0dc186))
* **goals:** a plan names the text the goal hands its requester (A3-1) ([#1915](https://github.com/btnalit/NextTime-AI/issues/1915)) ([398d3e0](https://github.com/btnalit/NextTime-AI/commit/398d3e07be73bca860e6ae110c0be9a140d223a9))
* **goals:** a plan names the text the goal hands its requester (A3-1) ([#1915](https://github.com/btnalit/NextTime-AI/issues/1915)) ([398d3e0](https://github.com/btnalit/NextTime-AI/commit/398d3e07be73bca860e6ae110c0be9a140d223a9))
* **goals:** a refuted goal counts as not achieved in every statistic (RS3-2) ([#1940](https://github.com/btnalit/NextTime-AI/issues/1940)) ([6251747](https://github.com/btnalit/NextTime-AI/commit/6251747a8529fb1759dc2d57df5ecff45cdadc64))
* **goals:** a refuted goal counts as not achieved in every statistic (RS3-2) ([#1940](https://github.com/btnalit/NextTime-AI/issues/1940)) ([6251747](https://github.com/btnalit/NextTime-AI/commit/6251747a8529fb1759dc2d57df5ecff45cdadc64))
* **goals:** the requester may say an achieved goal was not (RS3-1) ([#1932](https://github.com/btnalit/NextTime-AI/issues/1932)) ([a2afbc7](https://github.com/btnalit/NextTime-AI/commit/a2afbc73c83cae7e48e3f02b645569babb0dc186))
* **loop:** a CI failure that leaves its workflow green says where it goes ([#1923](https://github.com/btnalit/NextTime-AI/issues/1923)) ([6677431](https://github.com/btnalit/NextTime-AI/commit/667743135edfbb1ca329ef5524ed79616cba4c06))
* **loop:** a CI failure that leaves its workflow green says where it goes (legacy 1188) ([#1923](https://github.com/btnalit/NextTime-AI/issues/1923)) ([6677431](https://github.com/btnalit/NextTime-AI/commit/667743135edfbb1ca329ef5524ed79616cba4c06))
* **loop:** one command prints what a queue item asks its author to read (task-brief) ([#1912](https://github.com/btnalit/NextTime-AI/issues/1912)) ([e727d76](https://github.com/btnalit/NextTime-AI/commit/e727d76a388593af1c998f35f65615834296961c))
* **loop:** one meaning of lane — the split by account is gone ([#1937](https://github.com/btnalit/NextTime-AI/issues/1937)) ([4a7d6c9](https://github.com/btnalit/NextTime-AI/commit/4a7d6c949edc2d64e36a1f6ab12a6f5c5a3b6a2b))
* **loop:** one meaning of lane, and only the owner's verdicts count ([#1937](https://github.com/btnalit/NextTime-AI/issues/1937)) ([4a7d6c9](https://github.com/btnalit/NextTime-AI/commit/4a7d6c949edc2d64e36a1f6ab12a6f5c5a3b6a2b))
* **loop:** the patrol reports one number each for speed, quality and completeness ([#1944](https://github.com/btnalit/NextTime-AI/issues/1944)) ([d705664](https://github.com/btnalit/NextTime-AI/commit/d7056645c7fd0c6d34e55d47a552edf953d169c0))
* **loop:** where each journey is verified is checked data, and a ux verdict says what it was judged against ([#1929](https://github.com/btnalit/NextTime-AI/issues/1929)) ([d933334](https://github.com/btnalit/NextTime-AI/commit/d933334f54c12b70fd890b67596960a1d4b9a174))
* **loop:** where each journey is verified is checked data, and a ux verdict says what it was judged against ([#1929](https://github.com/btnalit/NextTime-AI/issues/1929)) ([d933334](https://github.com/btnalit/NextTime-AI/commit/d933334f54c12b70fd890b67596960a1d4b9a174))
* **models:** read each model's context window from its provider and compact at 600K ([#1927](https://github.com/btnalit/NextTime-AI/issues/1927)) ([07515ba](https://github.com/btnalit/NextTime-AI/commit/07515bafc689e4e24d91aed57f1de88cd5fe2443))
* **models:** read each model's context window from its provider and compact at 600K ([#1927](https://github.com/btnalit/NextTime-AI/issues/1927)) ([07515ba](https://github.com/btnalit/NextTime-AI/commit/07515bafc689e4e24d91aed57f1de88cd5fe2443))
* **web:** a chat reads as text, with the agent's work in one line and its tools folded away ([#1935](https://github.com/btnalit/NextTime-AI/issues/1935)) ([5392a2d](https://github.com/btnalit/NextTime-AI/commit/5392a2d24be252c4bfcc7505f0c70d5c3e666ab4))
* **web:** a chat reads as text, with the agent's work in one line and its tools folded away ([#1935](https://github.com/btnalit/NextTime-AI/issues/1935)) ([5392a2d](https://github.com/btnalit/NextTime-AI/commit/5392a2d24be252c4bfcc7505f0c70d5c3e666ab4))
* **web:** copy, quote and ask again under a chat's messages ([#1938](https://github.com/btnalit/NextTime-AI/issues/1938)) ([8008b14](https://github.com/btnalit/NextTime-AI/commit/8008b14e79b4113d015a99ed6162db9cd0d8c2dc))
* **web:** copy, quote and ask again under a chat's messages ([#1938](https://github.com/btnalit/NextTime-AI/issues/1938)) ([8008b14](https://github.com/btnalit/NextTime-AI/commit/8008b14e79b4113d015a99ed6162db9cd0d8c2dc))
* **web:** read, copy and download the long texts of a step's output ([#1918](https://github.com/btnalit/NextTime-AI/issues/1918)) ([570bf6c](https://github.com/btnalit/NextTime-AI/commit/570bf6c4b9c3b780a4c4a595c7df09f66f27b129))
* **web:** rebuild the console shell — workspace switcher, foldable drawer, connection bar ([#1921](https://github.com/btnalit/NextTime-AI/issues/1921)) ([b59ca71](https://github.com/btnalit/NextTime-AI/commit/b59ca71b9805f682857736573c9c22baa8103be2))
* **web:** rebuild the console shell — workspace switcher, foldable drawer, connection bar ([#1921](https://github.com/btnalit/NextTime-AI/issues/1921)) ([b59ca71](https://github.com/btnalit/NextTime-AI/commit/b59ca71b9805f682857736573c9c22baa8103be2))
* **web:** the goal page opens with the text its plan names as the deliverable ([#1931](https://github.com/btnalit/NextTime-AI/issues/1931)) ([26b1fdd](https://github.com/btnalit/NextTime-AI/commit/26b1fdd446fcf6a747488cebcaed719049242a4c))
* **web:** the goal page opens with the text its plan names as the deliverable ([#1931](https://github.com/btnalit/NextTime-AI/issues/1931)) ([26b1fdd](https://github.com/btnalit/NextTime-AI/commit/26b1fdd446fcf6a747488cebcaed719049242a4c))


### Bug Fixes

* **chat:** a waiting message is checked against the call that sent it, and a Turn begins after the one before it ends ([#1925](https://github.com/btnalit/NextTime-AI/issues/1925)) ([ad67dcf](https://github.com/btnalit/NextTime-AI/commit/ad67dcfbfb8dfda644685d6349f85b78818c55b3))
* **chat:** a waiting message is checked against the call that sent it, and a Turn begins after the one before it ends ([#1925](https://github.com/btnalit/NextTime-AI/issues/1925)) ([ad67dcf](https://github.com/btnalit/NextTime-AI/commit/ad67dcfbfb8dfda644685d6349f85b78818c55b3))
* **loop:** a merged slice of a queue item does not finish the item (legacy 1208) ([#1930](https://github.com/btnalit/NextTime-AI/issues/1930)) ([3f6c5b8](https://github.com/btnalit/NextTime-AI/commit/3f6c5b85361e38293dfddbf8734072c00e6ef1ff))
* **loop:** a merged slice of a queue item is not the whole item ([#1930](https://github.com/btnalit/NextTime-AI/issues/1930)) ([3f6c5b8](https://github.com/btnalit/NextTime-AI/commit/3f6c5b85361e38293dfddbf8734072c00e6ef1ff))
* **loop:** a verdict line nobody can read holds the merge, and the journeys table guards its own gaps ([#1934](https://github.com/btnalit/NextTime-AI/issues/1934)) ([8a26260](https://github.com/btnalit/NextTime-AI/commit/8a26260b4109c81858f5aa5cabcd1b472c497efa))
* **loop:** a verdict line nobody can read holds the merge, and the journeys table guards its own gaps (legacy 1211) ([#1934](https://github.com/btnalit/NextTime-AI/issues/1934)) ([8a26260](https://github.com/btnalit/NextTime-AI/commit/8a26260b4109c81858f5aa5cabcd1b472c497efa))
* **loop:** the gate reads a merge's whole file list when GitHub cuts it ([#1926](https://github.com/btnalit/NextTime-AI/issues/1926)) ([03f1857](https://github.com/btnalit/NextTime-AI/commit/03f18574941a6582863df43641b9859412654dd1))
* **loop:** the gate reads a merge's whole file list when GitHub cuts it (legacy 1203) ([#1926](https://github.com/btnalit/NextTime-AI/issues/1926)) ([03f1857](https://github.com/btnalit/NextTime-AI/commit/03f18574941a6582863df43641b9859412654dd1))
* **platform-extension:** interactive mode never changes what was sent either (legacy 1194) ([#1941](https://github.com/btnalit/NextTime-AI/issues/1941)) ([160255f](https://github.com/btnalit/NextTime-AI/commit/160255f692ea707691498f85d2da5d0d7a679667))
* **platform-extension:** interactive mode never changes what was sent either (legacy 1194) ([#1941](https://github.com/btnalit/NextTime-AI/issues/1941)) ([160255f](https://github.com/btnalit/NextTime-AI/commit/160255f692ea707691498f85d2da5d0d7a679667))
* **platform-extension:** never change what was already sent to the model (legacy 1191, 1195) ([#1920](https://github.com/btnalit/NextTime-AI/issues/1920)) ([1a87b07](https://github.com/btnalit/NextTime-AI/commit/1a87b07fae22a9a65610c24e3389273687eccf99))
* **runtime:** a conversation goes on with a model of a much shorter context window ([#1933](https://github.com/btnalit/NextTime-AI/issues/1933)) ([c151cb6](https://github.com/btnalit/NextTime-AI/commit/c151cb648c41492f4e76f84a503b59fd927e6f2c))
* **runtime:** a conversation goes on with a model of a much shorter context window (legacy 1207) ([#1933](https://github.com/btnalit/NextTime-AI/issues/1933)) ([c151cb6](https://github.com/btnalit/NextTime-AI/commit/c151cb648c41492f4e76f84a503b59fd927e6f2c))
* **runtime:** only ever add to a conversation already sent to the model (legacy 1191, 1195) ([#1920](https://github.com/btnalit/NextTime-AI/issues/1920)) ([1a87b07](https://github.com/btnalit/NextTime-AI/commit/1a87b07fae22a9a65610c24e3389273687eccf99))

## [0.76.0](https://github.com/btnalit/NextTime-AI/compare/v0.75.0...v0.76.0) (2026-12-24)


### Features

* **kernel:** find_procedures says whether a Procedure makes a goal, with its steps and parameters (legacy 1175) ([#1906](https://github.com/btnalit/NextTime-AI/issues/1906)) ([19638c9](https://github.com/btnalit/NextTime-AI/commit/19638c9cb2808f4ebd9b623db39b4da93e15580e))
* **loop:** the stage's exits and lane queues are checked data, and a repeated alert has a consequence ([#1899](https://github.com/btnalit/NextTime-AI/issues/1899)) ([f3c2ef1](https://github.com/btnalit/NextTime-AI/commit/f3c2ef1a71e851d96551bb43e52632cfea259029))
* **loop:** the upgrade brief says how far back a rollback may go ([#1908](https://github.com/btnalit/NextTime-AI/issues/1908)) ([9d04fca](https://github.com/btnalit/NextTime-AI/commit/9d04fcabaa42b186e5fb4fd145fa80df013f9009))
* **shared:** read a goal plan's deliverable in stored plans and Procedures (A3-0) ([#1907](https://github.com/btnalit/NextTime-AI/issues/1907)) ([a56dcd4](https://github.com/btnalit/NextTime-AI/commit/a56dcd45bb54af33f9d9c817eeed179f56295c59))
* **web:** the round-4 colours, warm neutrals and a flat primary ([#1902](https://github.com/btnalit/NextTime-AI/issues/1902)) ([1c62531](https://github.com/btnalit/NextTime-AI/commit/1c625319cc76d9812c730d2e4b5f881c30b100a0))


### Bug Fixes

* **gates:** tell a purged workspace's gate records from lost ones after a restore ([#1901](https://github.com/btnalit/NextTime-AI/issues/1901)) ([f7a00b9](https://github.com/btnalit/NextTime-AI/commit/f7a00b97afc15d002f22dfe1de31cce09ef0de4b))

## [0.75.0](https://github.com/btnalit/NextTime-AI/compare/v0.74.0...v0.75.0) (2026-12-23)


### Features

* **goal:** read operation and approval steps stored by a later version (GO19-0) ([#1893](https://github.com/btnalit/NextTime-AI/issues/1893)) ([d627dfe](https://github.com/btnalit/NextTime-AI/commit/d627dfe1a3b703ff12cb7ac1807fa2a2c1b05a20))
* **shared:** read an acceptance check's intent in stored plans and Procedures (RS2-0) ([#1904](https://github.com/btnalit/NextTime-AI/issues/1904)) ([1259c46](https://github.com/btnalit/NextTime-AI/commit/1259c467943152be03becc57598c053c9ccbd66c))


### Bug Fixes

* **kernel:** bring every workspace's platform ontology up to the release at start ([#1890](https://github.com/btnalit/NextTime-AI/issues/1890)) ([04bb900](https://github.com/btnalit/NextTime-AI/commit/04bb9000cb736a26297baef4c5ad36cbd71b983b))
* **web:** line up filter bars, fold the chat list away, name the actions column ([#1891](https://github.com/btnalit/NextTime-AI/issues/1891)) ([3a2cd34](https://github.com/btnalit/NextTime-AI/commit/3a2cd3429e8d15fe730eefb41cf207f1bb72d887))

## [0.74.0](https://github.com/btnalit/NextTime-AI/compare/v0.73.0...v0.74.0) (2026-12-23)


### Features

* **gates:** hold docker changes to the compose projects an administrator allowed (遗留 1153) ([#1845](https://github.com/btnalit/NextTime-AI/issues/1845)) ([8a32326](https://github.com/btnalit/NextTime-AI/commit/8a32326dd09f80096d0d86e40e279fe7cfa2ec5a))
* **kernel:** list_worker_definitions carries the workspace's declared-budget cap, so a builder sees it (legacy 1141, 1142) ([#1858](https://github.com/btnalit/NextTime-AI/issues/1858)) ([889303a](https://github.com/btnalit/NextTime-AI/commit/889303a95a72e31fb2d559b2e0b7c6cdf9126a68))
* **web:** the readiness card names the owners to ask for what only an owner does (legacy 245) ([#1879](https://github.com/btnalit/NextTime-AI/issues/1879)) ([d2ae0ca](https://github.com/btnalit/NextTime-AI/commit/d2ae0ca111be039e7246694ab535c40fa7ab73da))


### Bug Fixes

* **kernel:** a Fact a Worker run writes itself is the run's word, as its result's are (legacy 1167) ([#1876](https://github.com/btnalit/NextTime-AI/issues/1876)) ([f15a1fb](https://github.com/btnalit/NextTime-AI/commit/f15a1fb183696549da1ce33c44e00ec0a066ba9b))
* **kernel:** a goal's reviewer and planner read a step's report as every read shows it (legacy 1173) ([#1873](https://github.com/btnalit/NextTime-AI/issues/1873)) ([0d0291f](https://github.com/btnalit/NextTime-AI/commit/0d0291f62648c9e40da0e2e43de229219b3cae01))
* **kernel:** a service's session ends with its Handle (legacy 1139) ([#1871](https://github.com/btnalit/NextTime-AI/issues/1871)) ([36565cc](https://github.com/btnalit/NextTime-AI/commit/36565cc8de41349fd10451195f0a7a5f947693c2))
* **kernel:** a Worker's report is stored with its JSON text read by field name (legacy 1172) ([#1872](https://github.com/btnalit/NextTime-AI/issues/1872)) ([bcf8f06](https://github.com/btnalit/NextTime-AI/commit/bcf8f06ae3d71dae074d5a1ecc43f207bfb85ad1))
* **kernel:** a WorkerRun's own record reads by its Task's rule in provenance reads (legacy 1171) ([#1868](https://github.com/btnalit/NextTime-AI/issues/1868)) ([ecb960e](https://github.com/btnalit/NextTime-AI/commit/ecb960e52df18a2f01d2a354f31ed88b3809aa61))
* **kernel:** check a Fact's origin when it is superseded or invalidated (legacy 1127) ([#1856](https://github.com/btnalit/NextTime-AI/issues/1856)) ([1fe5ba2](https://github.com/btnalit/NextTime-AI/commit/1fe5ba20043d5bad00acfb606bc87786d8a60a83))
* **kernel:** give each set of invariants its own prefix, and hold the design's names to the code's (legacy 1165) ([#1878](https://github.com/btnalit/NextTime-AI/issues/1878)) ([aa8a16e](https://github.com/btnalit/NextTime-AI/commit/aa8a16ec6a215e901112d093f7a43693d52c3edf))
* **kernel:** null, a boolean or an empty container under a secret name keeps the rest of its JSON line (legacy 1174) ([#1875](https://github.com/btnalit/NextTime-AI/issues/1875)) ([d380361](https://github.com/btnalit/NextTime-AI/commit/d38036177c0bb5c9dd97b0b251dbfda65c25b15e))
* **kernel:** read a Worker's report by field name, as its input is (legacy 192) ([#1867](https://github.com/btnalit/NextTime-AI/issues/1867)) ([73a524d](https://github.com/btnalit/NextTime-AI/commit/73a524d18b79be156f26efdf26399937612f22da))
* **kernel:** the goal reviewer reads the artifacts of the steps it reviews, and no Task but its own (legacy 1150) ([#1851](https://github.com/btnalit/NextTime-AI/issues/1851)) ([9c8679a](https://github.com/btnalit/NextTime-AI/commit/9c8679aeb4f918793e6627f90926b1d7babbf635))
* **ontology:** the entry prompt proposes dependent steps as a goal from the first time on (legacy 1162) ([#1874](https://github.com/btnalit/NextTime-AI/issues/1874)) ([1c5e3d3](https://github.com/btnalit/NextTime-AI/commit/1c5e3d39dc618508b12742a7576a90ea5e4f6bd4))
* **web:** typing into a searchable select that shows a name starts a new search (legacy 1177) ([#1877](https://github.com/btnalit/NextTime-AI/issues/1877)) ([f403398](https://github.com/btnalit/NextTime-AI/commit/f4033987c7bca94ae4f2194ba5c0d7ba200e4440))
* **worker-runtime:** widen what a Worker limited to reading files searches (legacy 1160) ([#1853](https://github.com/btnalit/NextTime-AI/issues/1853)) ([5bb8f59](https://github.com/btnalit/NextTime-AI/commit/5bb8f59a0abbdeb11bd042ca518947a708eae890))
* **worker-supervisor:** log which platform check stopped a Worker before removing its container (legacy 1163) ([#1864](https://github.com/btnalit/NextTime-AI/issues/1864)) ([e47ac45](https://github.com/btnalit/NextTime-AI/commit/e47ac450d0b1cd11b17e3fd72109d8939623cf61))

## [0.73.0](https://github.com/btnalit/NextTime-AI/compare/v0.72.0...v0.73.0) (2026-12-22)


### Features

* **kernel:** a run a scheduled task started has no public internet access (legacy 1050) ([#1850](https://github.com/btnalit/NextTime-AI/issues/1850)) ([e738c5f](https://github.com/btnalit/NextTime-AI/commit/e738c5f8afd7a23c457e2febd396cf6110b2ea62))
* **loop:** handle parked rows that ran out in one Monday batch ([#1844](https://github.com/btnalit/NextTime-AI/issues/1844)) ([ebd3135](https://github.com/btnalit/NextTime-AI/commit/ebd3135810ba72ee0188c5bfdd7abc350ed9e6fc))
* **web:** the scheduled task's form and its proposal's confirm sheet say no run reaches the public internet (legacy 1050) ([#1857](https://github.com/btnalit/NextTime-AI/issues/1857)) ([881f921](https://github.com/btnalit/NextTime-AI/commit/881f921af276e62df759571fa5af5750de1e7fb6))


### Bug Fixes

* **accept:** accept_s2 ops-runner-yaml no longer fails on compose progress lines (legacy 1152) ([#1843](https://github.com/btnalit/NextTime-AI/issues/1843)) ([0bd0c79](https://github.com/btnalit/NextTime-AI/commit/0bd0c790b26b2fa647f698c0bdea85e3b7b3c846))
* **accept:** demo.sh survives compose progress lines; staging gVisor step no longer hits SIGPIPE (legacy 1156, 1157) ([#1852](https://github.com/btnalit/NextTime-AI/issues/1852)) ([d8e45d9](https://github.com/btnalit/NextTime-AI/commit/d8e45d9c68a412beb7b2199a2f82e1dce4ff7b29))
* **deps:** parse5 8.1.1 for the 0.73.0 pre-release audit ([#1859](https://github.com/btnalit/NextTime-AI/issues/1859)) ([6fa02dd](https://github.com/btnalit/NextTime-AI/commit/6fa02dd82a58f41ad234521e308ce2ec0fccd54d))
* **kernel:** ask the attachment parser before sending a file, so a busy parser's 503 is never lost (legacy 1146) ([#1846](https://github.com/btnalit/NextTime-AI/issues/1846)) ([c8316d2](https://github.com/btnalit/NextTime-AI/commit/c8316d2cf19f66a72ed171a761853ff83bcddeeb))
* **loop:** the patrol and stall alarm see the stalls and repository trouble they missed (legacy 1148) ([#1847](https://github.com/btnalit/NextTime-AI/issues/1847)) ([c6c534a](https://github.com/btnalit/NextTime-AI/commit/c6c534a372b942f583c08351d3cecf6cceb31405))
* **web:** say when a Worker's declared budget is above the workspace cap, and what its tasks get (legacy 1123) ([#1834](https://github.com/btnalit/NextTime-AI/issues/1834)) ([bec1bf3](https://github.com/btnalit/NextTime-AI/commit/bec1bf3b1b1b5474770fd72367a0326e6c062be0))
* **web:** the users table's pinned 管理 column is as wide as its button, so 创建 is no longer cut off (legacy 1140) ([#1836](https://github.com/btnalit/NextTime-AI/issues/1836)) ([142e14b](https://github.com/btnalit/NextTime-AI/commit/142e14b26f07ca077bf31d642866e942a7bf5c7a))
* **worker-runtime:** harden how the agent container starts (legacy 1159) ([#1849](https://github.com/btnalit/NextTime-AI/issues/1849)) ([4db66a3](https://github.com/btnalit/NextTime-AI/commit/4db66a3876b88a41e5be816330540a7fba9e9d2b))

## [0.72.0](https://github.com/btnalit/NextTime-AI/compare/v0.71.0...v0.72.0) (2026-12-19)


### Features

* **platform:** external runtimes list each session's short id and note (legacy 904) ([#1822](https://github.com/btnalit/NextTime-AI/issues/1822)) ([d9009be](https://github.com/btnalit/NextTime-AI/commit/d9009be18f56349b16b1eef2aa306ac8c8b9accd))
* **web:** set a model's price in the provider form (legacy 1104) ([#1827](https://github.com/btnalit/NextTime-AI/issues/1827)) ([fcad050](https://github.com/btnalit/NextTime-AI/commit/fcad050b618b7b38e0faa1b5fa702e697a1430ca))


### Bug Fixes

* **gates:** only a gate instance that runs on each member's own account offers "enter my credential" (legacy 1025) ([#1820](https://github.com/btnalit/NextTime-AI/issues/1820)) ([febf932](https://github.com/btnalit/NextTime-AI/commit/febf93256405a3073e23400a9530193e56432aef))
* **gate:** the RAGFlow gate's upload masks its own credential in what RAGFlow answers (legacy 1047) ([#1824](https://github.com/btnalit/NextTime-AI/issues/1824)) ([e60e8c4](https://github.com/btnalit/NextTime-AI/commit/e60e8c403749e153082eb75d7987ea1d65b029b5))
* **platform:** the overview shows llm-proxy's health from the status probe, not the model files (legacy 909) ([#1825](https://github.com/btnalit/NextTime-AI/issues/1825)) ([171033d](https://github.com/btnalit/NextTime-AI/commit/171033db6c1a1c2641679a23628ce5e9ac2d6293))
* **web:** finish the model price form: no 0 placeholder, models named by id, tiers shown (legacy 1138) ([#1830](https://github.com/btnalit/NextTime-AI/issues/1830)) ([bcef360](https://github.com/btnalit/NextTime-AI/commit/bcef36053c31f92b09b15fe56d3605ee89ccba20))
* **web:** say a packaged gate runs on its own credential, and where a platform administrator sees a Handle note (legacy 1131, 1134) ([#1831](https://github.com/btnalit/NextTime-AI/issues/1831)) ([c878cac](https://github.com/btnalit/NextTime-AI/commit/c878cac2dbb709b6940f937c0b8f047e560f510b))
* **web:** the palette's recent workspaces are the signed-in user's and leave at sign-out (legacy 1024) ([#1817](https://github.com/btnalit/NextTime-AI/issues/1817)) ([9586b60](https://github.com/btnalit/NextTime-AI/commit/9586b6027306a1c11da784b0c5ac2f1f38c8b1c9))

## [0.71.0](https://github.com/btnalit/NextTime-AI/compare/v0.70.1...v0.71.0) (2026-12-18)


### Features

* **attachment-parser:** add the parse service package with its readers and tests ([#1772](https://github.com/btnalit/NextTime-AI/issues/1772)) ([496f038](https://github.com/btnalit/NextTime-AI/commit/496f038da38361c9a646b2bc8c3102b9f5d96a6b))
* **attachment-parser:** run the parser as the twelfth image, probed in the compose stack ([#1773](https://github.com/btnalit/NextTime-AI/issues/1773)) ([01cd15b](https://github.com/btnalit/NextTime-AI/commit/01cd15b882c859f962e1335b9173cd3416fbd548))
* **attachments:** AT4a contract — parser protocol, documents switch, failure reason, processing readout (C-005 AT4) ([#1761](https://github.com/btnalit/NextTime-AI/issues/1761)) ([ceaaf01](https://github.com/btnalit/NextTime-AI/commit/ceaaf01d2bf2937b47e427e1c88447e781ff85c8))
* **kernel:** a continuation sees and reuses its chain's execute requests (legacy 967 stage 3, W3-3d) ([#1805](https://github.com/btnalit/NextTime-AI/issues/1805)) ([4706088](https://github.com/btnalit/NextTime-AI/commit/470608811eab08d3e36551474f1c832762038885))
* **kernel:** a delegation stops once the grant it was started under is taken back (legacy 1118) ([#1801](https://github.com/btnalit/NextTime-AI/issues/1801)) ([36e7301](https://github.com/btnalit/NextTime-AI/commit/36e73018604c2497f2912e5b702278724ce7f290))
* **kernel:** a request a goal step made names the goal and the step (legacy 1052, C-006 TR4b) ([#1755](https://github.com/btnalit/NextTime-AI/issues/1755)) ([a4687c5](https://github.com/btnalit/NextTime-AI/commit/a4687c59d432f7b2e45a1fee9c4542a477161012))
* **kernel:** a scheduled task can hand a sentence to the read-only Worker (C-006 TR3b-2) ([#1723](https://github.com/btnalit/NextTime-AI/issues/1723)) ([1976921](https://github.com/btnalit/NextTime-AI/commit/19769210ca7213078a96b60a0bc59b7f8592a87d))
* **kernel:** a scheduled task's read-only run ends as reported (C-006 TR3b-1) ([#1721](https://github.com/btnalit/NextTime-AI/issues/1721)) ([e5d1a8f](https://github.com/btnalit/NextTime-AI/commit/e5d1a8fb4a234371eb1b7cb599042da72c7e8ea3))
* **kernel:** a Task that reports unfinished work is judged once whether it stopped near its token budget (legacy 967 stage 3, W3-1) ([#1789](https://github.com/btnalit/NextTime-AI/issues/1789)) ([4b43a69](https://github.com/btnalit/NextTime-AI/commit/4b43a693a2bbc051ffdcdd32fc445ac73e4bc442))
* **kernel:** a Worker's child Task borrows its budget from its caller and gives back what it did not spend (legacy 971, 365) ([#1788](https://github.com/btnalit/NextTime-AI/issues/1788)) ([da59d16](https://github.com/btnalit/NextTime-AI/commit/da59d1683c9cb494f214108de92eb2f96a684186))
* **kernel:** an entry agent proposes a scheduled task its person confirms (C-006 TR3c) ([#1725](https://github.com/btnalit/NextTime-AI/issues/1725)) ([2718c2f](https://github.com/btnalit/NextTime-AI/commit/2718c2f6aba3926e5ef41049647c4a26cc61f10f))
* **kernel:** chat attachments are stored, listed, downloaded and removed (C-005 AT1) ([#1731](https://github.com/btnalit/NextTime-AI/issues/1731)) ([42e35a8](https://github.com/btnalit/NextTime-AI/commit/42e35a8333cfb123aa017dba3104d632ca026a48))
* **kernel:** chat attachments AT2: text files screened, read and sent to the entry agent (C-005) ([#1732](https://github.com/btnalit/NextTime-AI/issues/1732)) ([1b527da](https://github.com/btnalit/NextTime-AI/commit/1b527da6722acb5ada3c43ea28221cf12a5e57cf))
* **kernel:** continue a goal step's attempt that handed off near its budget (legacy 967 stage 3, W3-2) ([#1790](https://github.com/btnalit/NextTime-AI/issues/1790)) ([00a5f1f](https://github.com/btnalit/NextTime-AI/commit/00a5f1f7ff048e692d9c3f1411c2d53ab144a78d))
* **kernel:** continue a top-level delegation that handed off near its budget (legacy 967 stage 3, W3-3a) ([#1793](https://github.com/btnalit/NextTime-AI/issues/1793)) ([a124837](https://github.com/btnalit/NextTime-AI/commit/a1248379a08a00385b4e5be2ba59842b469e76b1))
* **kernel:** end a continuation chain that made no progress over its earlier segments (legacy 967 stage 3, W3-3b) ([#1796](https://github.com/btnalit/NextTime-AI/issues/1796)) ([2dc279c](https://github.com/btnalit/NextTime-AI/commit/2dc279c9ef04b870d344deb059698be27d2af906))
* **kernel:** guard external calls inside transactions (legacy 1074, 1046) ([#1762](https://github.com/btnalit/NextTime-AI/issues/1762)) ([492e169](https://github.com/btnalit/NextTime-AI/commit/492e16948ca66b64053b3e1fff44f10d59bb31d4))
* **kernel:** hand documents, tables and PDFs to the attachment parser ([#1774](https://github.com/btnalit/NextTime-AI/issues/1774)) ([0d2cc36](https://github.com/btnalit/NextTime-AI/commit/0d2cc3608c18b266bb936ffb459f39c113cbc9f5))
* **kernel:** images can be uploaded to chats, behind their own switch (C-005 AT3) ([#1736](https://github.com/btnalit/NextTime-AI/issues/1736)) ([bf47ecb](https://github.com/btnalit/NextTime-AI/commit/bf47ecb6018827e57f433f39eec642ec37951227))
* **kernel:** images go to the model with the prompt (C-005 AT3) ([#1737](https://github.com/btnalit/NextTime-AI/issues/1737)) ([281e8f3](https://github.com/btnalit/NextTime-AI/commit/281e8f3059e080f610295c0a9d87875f4d86596a))
* **kernel:** in-app notifications for seven events, list and mark read (CB7, C-007) ([#1703](https://github.com/btnalit/NextTime-AI/issues/1703)) ([c5b16ae](https://github.com/btnalit/NextTime-AI/commit/c5b16ae227cfa2535e19070f4a1614ed6a2e712e))
* **kernel:** insert an Operation row only as a draft (legacy 484 step 2, core 0065) ([#1637](https://github.com/btnalit/NextTime-AI/issues/1637)) ([2e83e05](https://github.com/btnalit/NextTime-AI/commit/2e83e05807eee5db609e7c7bde88487efbf36584))
* **kernel:** model usage per UTC day for the owner and the platform (C-029, C-031, CB8) ([#1757](https://github.com/btnalit/NextTime-AI/issues/1757)) ([922c6c8](https://github.com/btnalit/NextTime-AI/commit/922c6c819518c84bdf518085a5c0a0ae099056c8))
* **kernel:** new workspaces get a $10 daily cost cap and a warning at 80% (M2) ([#1698](https://github.com/btnalit/NextTime-AI/issues/1698)) ([97e785f](https://github.com/btnalit/NextTime-AI/commit/97e785f09a7230f47b1714453476ddbf3969748a))
* **kernel:** read documents, tables and PDFs by page and row, and take them where a parser is configured (C-005 AT4c-2) ([#1775](https://github.com/btnalit/NextTime-AI/issues/1775)) ([5f5a1d2](https://github.com/btnalit/NextTime-AI/commit/5f5a1d265889c7c6c42f21783ba89b56e9da2160))
* **kernel:** scheduled tasks a person creates, revises, pauses, resumes and deletes (C-006 TR2) ([#1707](https://github.com/btnalit/NextTime-AI/issues/1707)) ([05fb9a3](https://github.com/btnalit/NextTime-AI/commit/05fb9a312e7c2bd7c76e3c126dc527ecc35a96c6))
* **kernel:** scheduled tasks fire on time, record missed times, check before starting, pause themselves and notify (C-006 TR3) ([#1709](https://github.com/btnalit/NextTime-AI/issues/1709)) ([7ba5474](https://github.com/btnalit/NextTime-AI/commit/7ba5474dfca668fb29209dce9d21a2fc776c0720))
* **kernel:** Tasks and requests a scheduled run made name it (C-006 TR4a) ([#1754](https://github.com/btnalit/NextTime-AI/issues/1754)) ([cf1a3a5](https://github.com/btnalit/NextTime-AI/commit/cf1a3a5eed6f5e998c3f7aacaaff8e8786f93e20))
* **kernel:** tell the requester and owners when a delegation's chain stops for no progress (legacy 967 stage 3, W3-3c) ([#1804](https://github.com/btnalit/NextTime-AI/issues/1804)) ([4723db4](https://github.com/btnalit/NextTime-AI/commit/4723db423d97a36b50b1953365b7e9a84005fedc))
* **kernel:** the model catalog says which models have no price, and the console shows they are outside the daily cost budget (legacy 967 stage 5) ([#1787](https://github.com/btnalit/NextTime-AI/issues/1787)) ([f25c44c](https://github.com/btnalit/NextTime-AI/commit/f25c44c1a1dfb361da292fa4ca7b0d7831207a9f))
* **kernel:** token budgets count a cache re-read at one tenth (legacy 967 stage 2) ([#1785](https://github.com/btnalit/NextTime-AI/issues/1785)) ([870babf](https://github.com/btnalit/NextTime-AI/commit/870babf36ae76a5f39bf53817c572e1e3944a33e))
* **llm-proxy:** enforce the workspace's allowed models from the Handle (M1) ([#1693](https://github.com/btnalit/NextTime-AI/issues/1693)) ([2fce873](https://github.com/btnalit/NextTime-AI/commit/2fce873f39d01e149fb3915b02ab9b91ccd7d05d))
* **loop:** release.md 节首行的「主机配置依赖」标签，升级简报出只读核对，守卫要求带标签 ([#1694](https://github.com/btnalit/NextTime-AI/issues/1694)) ([6eff317](https://github.com/btnalit/NextTime-AI/commit/6eff3174b58a125bd4a8744bc8d8e36ebde62f9b))
* **loop:** 可选的评审建议只记在 PR 评论里，主题词第二次出现由巡检报出 ([#1642](https://github.com/btnalit/NextTime-AI/issues/1642)) ([e598caf](https://github.com/btnalit/NextTime-AI/commit/e598cafc963050b6eed1e2845beaae490c937766))
* models can be marked as taking images (legacy 1012, C-005 AT3) ([#1735](https://github.com/btnalit/NextTime-AI/issues/1735)) ([3d5a8d5](https://github.com/btnalit/NextTime-AI/commit/3d5a8d52b2bd2a62fc60a8e5bc71e23cff89db28))
* **shared:** chat attachment contract, capabilities answer 501 until AT1 (AT0, C-005) ([#1730](https://github.com/btnalit/NextTime-AI/issues/1730)) ([aaab8c5](https://github.com/btnalit/NextTime-AI/commit/aaab8c5141aaa2a71470c5ed1fbc6e02d10be590))
* **shared:** scheduled task (Trigger) contract, capabilities answer 501 until TR2 (TR1, C-006) ([#1705](https://github.com/btnalit/NextTime-AI/issues/1705)) ([76c19e9](https://github.com/btnalit/NextTime-AI/commit/76c19e9061bb30833cb92307bd85d2f2ad0d2653))
* **task:** a WorkerDefinition declares the token budget its Tasks start with (legacy 967 stage 4) ([#1809](https://github.com/btnalit/NextTime-AI/issues/1809)) ([4140809](https://github.com/btnalit/NextTime-AI/commit/41408096b1bcb68037ae38a8103830e67a4b4ac7))
* **task:** the console shows a continued delegation as one piece of work in segments (legacy 967 stage 3, W3-4) ([#1807](https://github.com/btnalit/NextTime-AI/issues/1807)) ([982afa2](https://github.com/btnalit/NextTime-AI/commit/982afa24d8f7474c26e8481fb7bdb13d7f22248d))
* the owner's daily usage splits by scheduled task (C-006 TR4c, C-029) ([#1759](https://github.com/btnalit/NextTime-AI/issues/1759)) ([88a7e83](https://github.com/btnalit/NextTime-AI/commit/88a7e837a23977ce6fc733fcba96b5d1dc1ff34b))
* **web:** a "!" beside the settings and labels the design review named ([#1671](https://github.com/btnalit/NextTime-AI/issues/1671)) ([bf3711a](https://github.com/btnalit/NextTime-AI/commit/bf3711a911af28c61f6fc8e642f54dfc26bd8095))
* **web:** a scheduled task can hand a sentence to the read-only Worker (TR3b) ([#1724](https://github.com/btnalit/NextTime-AI/issues/1724)) ([27ec0ab](https://github.com/btnalit/NextTime-AI/commit/27ec0ab4a053c50d13b40644d07dce7ad91a3dc0))
* **web:** an approval a goal step made names its goal, step and scheduled task (legacy 1052, C-006 TR4b) ([#1756](https://github.com/btnalit/NextTime-AI/issues/1756)) ([6b1563e](https://github.com/btnalit/NextTime-AI/commit/6b1563e21ce92c5aaebd7c3481aafe977e3887ce))
* **web:** chat files in the console: upload, send, download, remove (C-005) ([#1733](https://github.com/btnalit/NextTime-AI/issues/1733)) ([1f3b4ae](https://github.com/btnalit/NextTime-AI/commit/1f3b4aede123ad3a5e9546460688a789bf39e09b))
* **web:** documents, tables and PDFs in chats, with a plain-text preview (C-005 AT4d) ([#1776](https://github.com/btnalit/NextTime-AI/issues/1776)) ([aad79a5](https://github.com/btnalit/NextTime-AI/commit/aad79a5135b2feb8ae6b815f86288e7a3aa8538c))
* **web:** draw where models come from on the models page (console batch 5) ([#1675](https://github.com/btnalit/NextTime-AI/issues/1675)) ([39ce09c](https://github.com/btnalit/NextTime-AI/commit/39ce09c97286d63c2510ebead5cd60c0e6f9e19c))
* **web:** edit a member's agent from their member page (console batch 5) ([#1676](https://github.com/btnalit/NextTime-AI/issues/1676)) ([2527d82](https://github.com/btnalit/NextTime-AI/commit/2527d82e2ed823aa4ac104c2abdb5cf53e2f2f39))
* **web:** filter and page the Operation list; a pack's dependency install steps back (console batch 4b) ([#1669](https://github.com/btnalit/NextTime-AI/issues/1669)) ([b21b3dc](https://github.com/btnalit/NextTime-AI/commit/b21b3dce11995e400365f1548f3aa4cf94659445))
* **web:** images in chats — previews, the platform switch, and which models take them (C-005 AT3) ([#1738](https://github.com/btnalit/NextTime-AI/issues/1738)) ([17c08ab](https://github.com/btnalit/NextTime-AI/commit/17c08ab6562c56cf40d055141bb7101899207771))
* **web:** its person confirms or turns down a scheduled task the entry agent proposed (C-006 TR3c) ([#1726](https://github.com/btnalit/NextTime-AI/issues/1726)) ([0d31bc9](https://github.com/btnalit/NextTime-AI/commit/0d31bc98f2a5949a8b13af5100614739931eff13))
* **web:** move the Explorer link into the graph page header (console batch 5) ([#1674](https://github.com/btnalit/NextTime-AI/issues/1674)) ([be9a52a](https://github.com/btnalit/NextTime-AI/commit/be9a52a1f6cb36eee250228faa5a7c98e725295f))
* **web:** name the definition an older pending request was made under (legacy 216) ([#1608](https://github.com/btnalit/NextTime-AI/issues/1608)) ([e1d995e](https://github.com/btnalit/NextTime-AI/commit/e1d995eb903e844a526982c71f5f7844cfdfbf86))
* **web:** one primary button per page, checked on every gate surface (console batch 5) ([#1678](https://github.com/btnalit/NextTime-AI/issues/1678)) ([bb697bb](https://github.com/btnalit/NextTime-AI/commit/bb697bb4ef1ae7c1823bc7f4a19bbaa57346525e))
* **web:** packs get their own nav item, admin proposals move to approvals (console batch 4b) ([#1673](https://github.com/btnalit/NextTime-AI/issues/1673)) ([d92d326](https://github.com/btnalit/NextTime-AI/commit/d92d326c179cf9b5b8a4472d82980c3bf02f759c))
* **web:** platform settings turn scheduled tasks on and set their two limits (TR2b-1) ([#1716](https://github.com/btnalit/NextTime-AI/issues/1716)) ([908d052](https://github.com/btnalit/NextTime-AI/commit/908d052b6e1b9914f348b89c4476a72c0bc4e56b))
* **web:** regroup the console nav and give platform admin its own shell (console batch 1) ([#1662](https://github.com/btnalit/NextTime-AI/issues/1662)) ([bc6ca58](https://github.com/btnalit/NextTime-AI/commit/bc6ca58e972af5fc5db5516e8c62f05bc7897946))
* **web:** role changes by impact, member addresses, graph marks and role-aware empty states (console batch 5) ([#1670](https://github.com/btnalit/NextTime-AI/issues/1670)) ([57be2e5](https://github.com/btnalit/NextTime-AI/commit/57be2e5dfcf5b5f5809e68c7a132ce56274b44d3))
* **web:** scheduled task pages in the console (S11 TR2b-2, C-006) ([#1718](https://github.com/btnalit/NextTime-AI/issues/1718)) ([86bcba0](https://github.com/btnalit/NextTime-AI/commit/86bcba0332efa8462e0b4cb58b21e50430d32775))
* **web:** show what a published Skill version was published on (legacy 539) ([#1569](https://github.com/btnalit/NextTime-AI/issues/1569)) ([7f39bfa](https://github.com/btnalit/NextTime-AI/commit/7f39bfa1a13d0eaf968cedd819f24f5f0a6a4719))
* **web:** split 系统与授权 into tabs: connected, available, requests (console batch 5) ([#1677](https://github.com/btnalit/NextTime-AI/issues/1677)) ([5b9c4cc](https://github.com/btnalit/NextTime-AI/commit/5b9c4ccb7f92d1249be017731376b343cf2b2986))
* **web:** the bell's 通知 tab — your notifications, an unread dot, mark read (CB7, C-007) ([#1713](https://github.com/btnalit/NextTime-AI/issues/1713)) ([7e82b5f](https://github.com/btnalit/NextTime-AI/commit/7e82b5f3f6e94e0b8e8402ce63cd6dbea856dfe7))
* **web:** the full notifications page (C-036) ([#1719](https://github.com/btnalit/NextTime-AI/issues/1719)) ([c802d9c](https://github.com/btnalit/NextTime-AI/commit/c802d9caef8e7090275f2a66cab820f5d7442231))
* **web:** theme picker and collapsible sidebar (console batch 6, D6 + D8) ([#1679](https://github.com/btnalit/NextTime-AI/issues/1679)) ([5937fcd](https://github.com/btnalit/NextTime-AI/commit/5937fcd3e6aa2a8a94cf049c3592ee564fa781e3))
* **web:** usage trend on the models page and the platform overview, today's spend against the daily limit (C-029, C-031, C-032, CB8) ([#1758](https://github.com/btnalit/NextTime-AI/issues/1758)) ([b6044cc](https://github.com/btnalit/NextTime-AI/commit/b6044cc26286657425c4f43bba34c8ab056f29c2))
* **web:** 今天, 等你决定 and the ⌘K palette — console redesign batch 1b ([#1663](https://github.com/btnalit/NextTime-AI/issues/1663)) ([4906a4b](https://github.com/btnalit/NextTime-AI/commit/4906a4b648bdf25b8ad39da1fc8180d5be6baee7))
* **web:** 审批中心 — actions, admin proposals and connection requests side by side (console batch 3) ([#1668](https://github.com/btnalit/NextTime-AI/issues/1668)) ([e55ad50](https://github.com/btnalit/NextTime-AI/commit/e55ad500b6cb0af79c34b832aaaca0596359a891))
* **web:** 设置 — account, appearance, agent, connections and security in their own shell (console batch 2) ([#1665](https://github.com/btnalit/NextTime-AI/issues/1665)) ([c7c3bd1](https://github.com/btnalit/NextTime-AI/commit/c7c3bd1ad203067f3eae6779cb1524a2b05b04de))


### Bug Fixes

* a goal that waits for its requester's word asks them, and a decided request's notification reads as read (legacy 1065, 1036) ([#1749](https://github.com/btnalit/NextTime-AI/issues/1749)) ([cedb81f](https://github.com/btnalit/NextTime-AI/commit/cedb81fb5909d7638491b2c516fd1ef84516fd2f))
* an entry Turn whose last model call errored ends failed and says why ([#1748](https://github.com/btnalit/NextTime-AI/issues/1748)) ([448a0ed](https://github.com/btnalit/NextTime-AI/commit/448a0ed075769a31c1a96ad8c33914a9ed414376))
* **attachment:** an attachment processing keeps throwing on is failed after three tries (legacy 1059) ([#1815](https://github.com/btnalit/NextTime-AI/issues/1815)) ([2cdb788](https://github.com/btnalit/NextTime-AI/commit/2cdb788515489ec285b59b902cd91707cd197ea3))
* back up gate-host, stop runtime containers on a live restore, drill the files archive, cap Docker logs (legacy 1070, 1071) ([#1750](https://github.com/btnalit/NextTime-AI/issues/1750)) ([0c48050](https://github.com/btnalit/NextTime-AI/commit/0c480503c11caa053e4a64c43374477693b1dd71))
* **connections:** say in the refusal's details when a credential stayed on the gate ([#1771](https://github.com/btnalit/NextTime-AI/issues/1771)) ([a0e2a75](https://github.com/btnalit/NextTime-AI/commit/a0e2a75b024c65f563b6ba56ffd1d932dcf52097))
* **deps:** semver 7.8.6 in the pi runtime's lockfile, and the release gate audits that lockfile ([#1806](https://github.com/btnalit/NextTime-AI/issues/1806)) ([201ae64](https://github.com/btnalit/NextTime-AI/commit/201ae64f2123b23784110a4284f9e8abc36187db))
* **deps:** vite 7.3.8 and semver 7.8.6 for the 0.71.0 pre-release audit ([#1802](https://github.com/btnalit/NextTime-AI/issues/1802)) ([8048fa0](https://github.com/btnalit/NextTime-AI/commit/8048fa046bb5c91e73b886480fb7728131100605))
* **deps:** 抬 ws、minimatch、cross-spawn 的安全下限 ([#1692](https://github.com/btnalit/NextTime-AI/issues/1692)) ([10da951](https://github.com/btnalit/NextTime-AI/commit/10da951ca0b12eb874268a094a54ced1712e4dce))
* **gate:** an ssh command_template refuses a param value that could cut the line or read as an option (legacy 1006) ([#1813](https://github.com/btnalit/NextTime-AI/issues/1813)) ([61c135e](https://github.com/btnalit/NextTime-AI/commit/61c135ea03095e14035d80a9c828722a0db0ff00))
* **gatekeeper-base:** mask the gate's own injected credential in answers (legacy 961) ([#1618](https://github.com/btnalit/NextTime-AI/issues/1618)) ([8e0532c](https://github.com/btnalit/NextTime-AI/commit/8e0532c3bb15e7d7a2f1e887fe49253d4ad13385))
* **gatekeeper-base:** ssh policy table classifies each part of the line (legacy 148) ([#1687](https://github.com/btnalit/NextTime-AI/issues/1687)) ([004ba11](https://github.com/btnalit/NextTime-AI/commit/004ba114eb9369e4a67f4d8200d348e2539b7a6c))
* **gates:** docker gate lists return a summary per container, labels only in container.inspect (legacy 966) ([#1625](https://github.com/btnalit/NextTime-AI/issues/1625)) ([1e389fd](https://github.com/btnalit/NextTime-AI/commit/1e389fd5d8d82cb108f3744de5ee9620b18fb60a))
* **kernel:** a --flag's value is read after = or : with blanks around them, the separator written once (legacy 994) ([#1658](https://github.com/btnalit/NextTime-AI/issues/1658)) ([68110e7](https://github.com/btnalit/NextTime-AI/commit/68110e7274473dcce66fb56649a7212323d31f26))
* **kernel:** a call that fails after it committed leaves an audit row saying so ([#1782](https://github.com/btnalit/NextTime-AI/issues/1782)) ([7dbf97c](https://github.com/btnalit/NextTime-AI/commit/7dbf97c712bcbab204aa0a4e4c8096e5a3ab87a6))
* **kernel:** a database error in the kernel's log keeps no value of its row ([#1779](https://github.com/btnalit/NextTime-AI/issues/1779)) ([0122766](https://github.com/btnalit/NextTime-AI/commit/0122766b2a8ae61aefa063d779f40e228693c03b))
* **kernel:** a new ontology name is visible text on one line (legacy 938) ([#1649](https://github.com/btnalit/NextTime-AI/issues/1649)) ([a13a3e6](https://github.com/btnalit/NextTime-AI/commit/a13a3e68f2fb1345d1664a4e88abfdc0a73de4bb))
* **kernel:** a platform API key minted before the ntk_ prefix no longer authenticates ([#1643](https://github.com/btnalit/NextTime-AI/issues/1643)) ([05063ec](https://github.com/btnalit/NextTime-AI/commit/05063ec4319cd33cd6bf25488d575288653d2a32))
* **kernel:** a scheduled run that throws is recorded failed; failures counted per revision (TR3 follow-up) ([#1714](https://github.com/btnalit/NextTime-AI/issues/1714)) ([055bca9](https://github.com/btnalit/NextTime-AI/commit/055bca990dcba20d4b5b63f6cdf4799a105893d8))
* **kernel:** a self-service password change writes a platform audit row (legacy 965) ([#1627](https://github.com/btnalit/NextTime-AI/issues/1627)) ([c4e3299](https://github.com/btnalit/NextTime-AI/commit/c4e3299d7f7d6ab3e580c8d84b40196060d9e353))
* **kernel:** a transaction left idle is ended, a wait for a connection is bounded, and neither can crash the kernel (legacy 1069) ([#1751](https://github.com/btnalit/NextTime-AI/issues/1751)) ([286da52](https://github.com/btnalit/NextTime-AI/commit/286da52cc3eb3983ffaf20c2eccf95a2df8e9ed0))
* **kernel:** a value that does not close cleanly is hidden to the line end, in the whole text and the stream (redaction boundary stage 1b) ([#1631](https://github.com/btnalit/NextTime-AI/issues/1631)) ([2e3455b](https://github.com/btnalit/NextTime-AI/commit/2e3455b6a69337d80db48427a5f9f6c6bfb80d87))
* **kernel:** a Worker of a definition without capabilities starts no Worker of its own (legacy 642) ([#1729](https://github.com/btnalit/NextTime-AI/issues/1729)) ([ac594e5](https://github.com/btnalit/NextTime-AI/commit/ac594e55e37eb27478ee1f1c61d0590562e0b417))
* **kernel:** an image with nothing that draws is not given, and kept PNG chunks hold only their numbers (C-005 AT3) ([#1744](https://github.com/btnalit/NextTime-AI/issues/1744)) ([cdc2ebf](https://github.com/btnalit/NextTime-AI/commit/cdc2ebf72af1551a06c91423d2a3fcbd1c3641a6))
* **kernel:** ask the gate and worker-supervisor after the call commits (legacy 1074 sites 7, 11, 12) ([#1764](https://github.com/btnalit/NextTime-AI/issues/1764)) ([3d12bb1](https://github.com/btnalit/NextTime-AI/commit/3d12bb146cedd42dd6e03b9a1de16a9b0fa123fe))
* **kernel:** ask the gates about the requester's accounts after the goal call commits (legacy 1074 site 16) ([#1765](https://github.com/btnalit/NextTime-AI/issues/1765)) ([5471ffc](https://github.com/btnalit/NextTime-AI/commit/5471ffc80c9c2790260c2124ce8c89922d0d9bc9))
* **kernel:** ask the worker-supervisor about steps' files after the advance commits (legacy 1074 sites 3+5) ([#1767](https://github.com/btnalit/NextTime-AI/issues/1767)) ([0c6f3c0](https://github.com/btnalit/NextTime-AI/commit/0c6f3c0d05dc90d4465fbb631d7c8af4ae889888))
* **kernel:** callers can no longer register or observe through the platform's own Source kinds ([#1734](https://github.com/btnalit/NextTime-AI/issues/1734)) ([f7bf2c5](https://github.com/btnalit/NextTime-AI/commit/f7bf2c547ae4b9a3ae99ec1557e20c0c7993c9a9))
* **kernel:** crash retries never re-ask for an action; outbox retries back off (legacy 1064, 1068) ([#1746](https://github.com/btnalit/NextTime-AI/issues/1746)) ([61d916d](https://github.com/btnalit/NextTime-AI/commit/61d916df0526316fc0decd04f3e300fb7b4bbc0d))
* **kernel:** identity routes' audit rows act through the person (legacy 977) ([#1645](https://github.com/btnalit/NextTime-AI/issues/1645)) ([ba6878a](https://github.com/btnalit/NextTime-AI/commit/ba6878a7271b459fcf5141aff06a5d79ea741df3))
* **kernel:** invoke_worker queues its Task in the call's own transaction ([#1783](https://github.com/btnalit/NextTime-AI/issues/1783)) ([31ae8ae](https://github.com/btnalit/NextTime-AI/commit/31ae8ae76f025ada7fadacddeb83f5be5b2992ca))
* **kernel:** probe gates before locking the segment or the self connection (legacy 1074 sites 2+8) ([#1766](https://github.com/btnalit/NextTime-AI/issues/1766)) ([20afdf1](https://github.com/btnalit/NextTime-AI/commit/20afdf167898d020c1e37a11b7ca052654a8dbed))
* **kernel:** read an escaped-quote value on to the end of the word closed right against it (legacy 948) ([#1600](https://github.com/btnalit/NextTime-AI/issues/1600)) ([673d3cc](https://github.com/btnalit/NextTime-AI/commit/673d3ccef20f814002c0571e114cc2670756f444))
* **kernel:** refuse a nested goal step instead of starting it silently (legacy 981 step 1) ([#1635](https://github.com/btnalit/NextTime-AI/issues/1635)) ([cd9e181](https://github.com/btnalit/NextTime-AI/commit/cd9e181f90e391f210f9c20e099422bcf83e86ef))
* **kernel:** request_action holds its caller's session and Handle until it commits ([#1747](https://github.com/btnalit/NextTime-AI/issues/1747)) ([209f494](https://github.com/btnalit/NextTime-AI/commit/209f494f9d7736771d39a250fd73001f75e27959))
* **kernel:** roll entry containers outside the dispatch transaction (legacy 1074 site 14) ([#1768](https://github.com/btnalit/NextTime-AI/issues/1768)) ([5cf78bc](https://github.com/btnalit/NextTime-AI/commit/5cf78bc7e660c751f454a6b6181df5c933fcd5bb))
* **kernel:** stop taking a bare 43-character base64url run for a platform API key (legacy 906 step 2) ([#1640](https://github.com/btnalit/NextTime-AI/issues/1640)) ([3a54973](https://github.com/btnalit/NextTime-AI/commit/3a54973c9836b1562dabd0232c48ec9942486d42))
* **kernel:** store the member credential before the landing, outside any transaction (legacy 1074 site 10) ([#1769](https://github.com/btnalit/NextTime-AI/issues/1769)) ([0bd4a43](https://github.com/btnalit/NextTime-AI/commit/0bd4a43789cb4c7c3bcf0c76eb79df89c250fdf4))
* **kernel:** tail check reads a quoted key whole, its escapes in it (legacies 938, 943) ([#1648](https://github.com/btnalit/NextTime-AI/issues/1648)) ([d6ed989](https://github.com/btnalit/NextTime-AI/commit/d6ed9892d6e69672b431805ceea19e7d76c3f47e))
* **kernel:** tell a Task's own Worker which LinkTypes its Facts may use (legacy 968) ([#1633](https://github.com/btnalit/NextTime-AI/issues/1633)) ([b3824b0](https://github.com/btnalit/NextTime-AI/commit/b3824b034d7441c18be83b25be75672344e89791))
* **kernel:** the tail check hides a line whose outer close is followed by the repair's shape, unpaired (legacy 993) ([#1656](https://github.com/btnalit/NextTime-AI/issues/1656)) ([ca77d37](https://github.com/btnalit/NextTime-AI/commit/ca77d37d83fd07be6297baef10e2242f912dd1b9))
* **kernel:** the tail check reads a bare name by the field rule too (redaction stage 2) ([#1647](https://github.com/btnalit/NextTime-AI/issues/1647)) ([1fcf119](https://github.com/btnalit/NextTime-AI/commit/1fcf1194635fae187ed8bcd3f2daa3796a267208))
* **kernel:** the tail check reads an env name that ends a longer key (legacy 990 follow-up, review [#501](https://github.com/btnalit/NextTime-AI/issues/501) on [#1650](https://github.com/btnalit/NextTime-AI/issues/1650)) ([#1651](https://github.com/btnalit/NextTime-AI/issues/1651)) ([67db519](https://github.com/btnalit/NextTime-AI/commit/67db5199c156928ffaf1f7dbe016bded7bf6074d))
* **kernel:** the tail check starts a name where the value rules do (legacy 990) ([#1650](https://github.com/btnalit/NextTime-AI/issues/1650)) ([3a0d431](https://github.com/btnalit/NextTime-AI/commit/3a0d4314767140f81b35cad2bcc930421d7b86d2))
* **packs:** built-in Workers write Facts with the workspace's LinkTypes and search one embedding model per call (legacy 968, 969) ([#1810](https://github.com/btnalit/NextTime-AI/issues/1810)) ([ee1e3ac](https://github.com/btnalit/NextTime-AI/commit/ee1e3ac767cf7408cec7e45a66634d7ce2520cf9))
* **platform-extension:** gate tool results as compact JSON cut by whole items; Worker told to report before its budget runs out (legacy 967 stage 1) ([#1629](https://github.com/btnalit/NextTime-AI/issues/1629)) ([9e67893](https://github.com/btnalit/NextTime-AI/commit/9e678936a64c400c295b08668cab7d0028ab8239))
* **pr-gate:** a base merge that keeps the branch side needs a new verdict (遗留 1013) ([#1702](https://github.com/btnalit/NextTime-AI/issues/1702)) ([23a24d9](https://github.com/btnalit/NextTime-AI/commit/23a24d910bd1c302d1fa93ff3747bb3d07d291a6))
* **pr-gate:** read a pull request's commits past 250 (遗留 1018) ([#1706](https://github.com/btnalit/NextTime-AI/issues/1706)) ([21ab995](https://github.com/btnalit/NextTime-AI/commit/21ab995ec7b406d651f6185fedbf78a487a18354))
* **redaction:** a governance setting named after a secret shows in the audit and the console (legacy 194) ([#1814](https://github.com/btnalit/NextTime-AI/issues/1814)) ([dbe9614](https://github.com/btnalit/NextTime-AI/commit/dbe9614fdcbbd8d5794ed4780e8200f71875fa64))
* **redaction:** read JSON text in tool args and audit copies as JSON (legacy 1011) ([#1700](https://github.com/btnalit/NextTime-AI/issues/1700)) ([fe6bcb9](https://github.com/btnalit/NextTime-AI/commit/fe6bcb9c1a0ba5903f047d082ba50c25bc68c6c4))
* **redaction:** read JSON text inside a decoded string as JSON (legacy 917) ([#1699](https://github.com/btnalit/NextTime-AI/issues/1699)) ([6d24158](https://github.com/btnalit/NextTime-AI/commit/6d241588f765242e6449175c90d7cac079f87c3f))
* **staging:** the rollback drill removes the services --from does not define before its apply ([#1781](https://github.com/btnalit/NextTime-AI/issues/1781)) ([356d6ef](https://github.com/btnalit/NextTime-AI/commit/356d6efea1c7889d4ce2f2928bafd20c1cc2d838))
* **web:** a goal that waits for its requester alone reads as that wait, and its page speaks to the requester as 你 ([#1752](https://github.com/btnalit/NextTime-AI/issues/1752)) ([1c75e67](https://github.com/btnalit/NextTime-AI/commit/1c75e672c80d01bdea10bf77cb21f5c218d90edc))
* **web:** a goal's token budget reads counted / limit, the full amount under the bar (legacy 967 stage 2 follow-up) ([#1786](https://github.com/btnalit/NextTime-AI/issues/1786)) ([2a50347](https://github.com/btnalit/NextTime-AI/commit/2a50347434c6659257361199555638a6c15b9a27))
* **web:** console naming details, a sidebar that fits 900px, and gate screenshots with data (legacy 1022, 1023) ([#1711](https://github.com/btnalit/NextTime-AI/issues/1711)) ([345d257](https://github.com/btnalit/NextTime-AI/commit/345d257e7eda5c8e351f34ba294f1af729960f22))
* **web:** console redesign review follow-ups ([#1695](https://github.com/btnalit/NextTime-AI/issues/1695)) ([6eda906](https://github.com/btnalit/NextTime-AI/commit/6eda9065c440d8e08a08956d2ca16ff486ba6a17))
* **web:** form controls outline at 3:1 and dark chips clear 4.5:1 on a card (design review P1-12, P2-11) ([#1666](https://github.com/btnalit/NextTime-AI/issues/1666)) ([f6cdb4b](https://github.com/btnalit/NextTime-AI/commit/f6cdb4b1ea7a3018bece60ee3409ac9ff9532f7b))
* **web:** scheduled tasks say who paused them and which Procedures cannot run ([#1720](https://github.com/btnalit/NextTime-AI/issues/1720)) ([605a682](https://github.com/btnalit/NextTime-AI/commit/605a682b27da4d5140cba1d45839fd9b38e30cb6))
* **web:** tell same-name workspaces apart in the users page's workspace picker (C-002) ([#1661](https://github.com/btnalit/NextTime-AI/issues/1661)) ([9c2dbc9](https://github.com/btnalit/NextTime-AI/commit/9c2dbc90f5ec076511d56b83bab67ab8ed5752a6))
* **web:** the shell's toasts reach the reader — 新对话 failing and the switch notice (legacy 1045) ([#1728](https://github.com/btnalit/NextTime-AI/issues/1728)) ([2130790](https://github.com/btnalit/NextTime-AI/commit/2130790b8463be136b160309a521c73a3e6c90ad))


### Performance Improvements

* **pr-gate:** ask each compare once across seats (遗留 1019) ([#1708](https://github.com/btnalit/NextTime-AI/issues/1708)) ([a52cddd](https://github.com/btnalit/NextTime-AI/commit/a52cdddf956da251b84c9cc33347362f0a81c4c2))

## [0.70.1](https://github.com/btnalit/NextTime-AI/compare/v0.70.0...v0.70.1) (2026-11-27)


### Bug Fixes

* **kernel:** read a bare value on past a next pair whose value opens with a secret's key (legacy 930, 931) ([#1589](https://github.com/btnalit/NextTime-AI/issues/1589)) ([4b2774c](https://github.com/btnalit/NextTime-AI/commit/4b2774c85badbbfcd1c18df18a572fedb77a95b6))
* **kernel:** read a quoted value on to the end of the word closed right against it (legacy 937) ([#1597](https://github.com/btnalit/NextTime-AI/issues/1597)) ([45a1c0c](https://github.com/btnalit/NextTime-AI/commit/45a1c0c06b80e145881020f32c8c6e699a13a07d))
* **kernel:** read every text with v0.70.0's rules as well, as a floor (legacy 939) ([#1595](https://github.com/btnalit/NextTime-AI/issues/1595)) ([3be2483](https://github.com/btnalit/NextTime-AI/commit/3be248353e1c4d37816bcabcbb82f4e4012e97c3))
* **kernel:** read the JSON pairs with the name rules on the text as written (legacy 930) ([#1593](https://github.com/btnalit/NextTime-AI/issues/1593)) ([901884a](https://github.com/btnalit/NextTime-AI/commit/901884a7bc8ed45e6dac078a756fc592e432f3c4))
* **kernel:** read the name, --flag and env rules together on the text as written (legacy 928, 929) ([#1586](https://github.com/btnalit/NextTime-AI/issues/1586)) ([7bbb27a](https://github.com/btnalit/NextTime-AI/commit/7bbb27a5c420957cbaa8a880a3445663215d26c4))
* **kernel:** read the pair that starts inside a value and goes on past it (legacy 934) ([#1591](https://github.com/btnalit/NextTime-AI/issues/1591)) ([1abbb25](https://github.com/btnalit/NextTime-AI/commit/1abbb25beccfda89e850b9e4d6b1f3811dfce677))

## [0.70.0](https://github.com/btnalit/NextTime-AI/compare/v0.69.2...v0.70.0) (2026-11-21)


### Features

* **audit:** explaining an agent Turn lists the tool calls it made (legacy 255) ([#1517](https://github.com/btnalit/NextTime-AI/issues/1517)) ([11c7d89](https://github.com/btnalit/NextTime-AI/commit/11c7d89b4bad6fc042977f98cca092576a582f19))
* **connections:** a non-owner asks the workspace owner to enable a platform gate instance (legacy 254) ([#1521](https://github.com/btnalit/NextTime-AI/issues/1521)) ([169616d](https://github.com/btnalit/NextTime-AI/commit/169616dc8fa16b1d6403c4b66dff75e3394eba3e))
* **gates:** list the workspaces a platform gate instance awaits (legacy 223) ([#1536](https://github.com/btnalit/NextTime-AI/issues/1536)) ([d36a00f](https://github.com/btnalit/NextTime-AI/commit/d36a00f98519a1820582109191074cc9d3a3cd9d))
* **goal:** goal page says when the evaluation seal pauses the requester's agents (legacy 861) ([#1497](https://github.com/btnalit/NextTime-AI/issues/1497)) ([bad5b3b](https://github.com/btnalit/NextTime-AI/commit/bad5b3b6f7d780c2cc0dec0446c32a2a29167f54))
* **governance:** list a person's Handles and end a bearer one (legacy 168) ([#1539](https://github.com/btnalit/NextTime-AI/issues/1539)) ([3b1657a](https://github.com/btnalit/NextTime-AI/commit/3b1657a451aec78b2ce733a91285ed82eed3d2d3))
* **kernel:** a pending request says which definition it was made under (legacy 216) ([#1565](https://github.com/btnalit/NextTime-AI/issues/1565)) ([2bb1d1a](https://github.com/btnalit/NextTime-AI/commit/2bb1d1aee7bf511f86abcd8bddc07d5aa95f5df0))
* **kernel:** get_agent_profile says how each offered gate stands ([#1389](https://github.com/btnalit/NextTime-AI/issues/1389)) ([ea32c42](https://github.com/btnalit/NextTime-AI/commit/ea32c4251aae2bcfaf09c21c00fa070039f6f493))
* **kernel:** get_skill says what a published version was published on (legacy 539) ([#1563](https://github.com/btnalit/NextTime-AI/issues/1563)) ([5f3a689](https://github.com/btnalit/NextTime-AI/commit/5f3a689439017ee6c65b04f7b92ebe34eb58d95c))
* **kernel:** Handle sessions carry a short id and an optional note (legacy 168) ([#1549](https://github.com/btnalit/NextTime-AI/issues/1549)) ([cc36427](https://github.com/btnalit/NextTime-AI/commit/cc36427abca177d6962073a7842cdf7f4c2e2571))
* **kernel:** Operation summaries list their params, with type and the ones only the gate sets (legacy 465) ([#1293](https://github.com/btnalit/NextTime-AI/issues/1293)) ([412b327](https://github.com/btnalit/NextTime-AI/commit/412b327652b79018107333d88391c1a67c6071c2))
* **kernel:** platform API keys carry an ntk_ prefix (legacy 906, step 1) ([#1571](https://github.com/btnalit/NextTime-AI/issues/1571)) ([32d810a](https://github.com/btnalit/NextTime-AI/commit/32d810af09cd3ac7a5e23692ca341777c5e8f006))
* **kernel:** readiness names the owners and says when one's agents are paused (legacy 245, 538) ([#1567](https://github.com/btnalit/NextTime-AI/issues/1567)) ([4d0c311](https://github.com/btnalit/NextTime-AI/commit/4d0c311b7e968111a2d7974c28770e9727080d49))
* **kernel:** the upgrade scrub lists stored platform API keys still issued (legacy 168) ([#1553](https://github.com/btnalit/NextTime-AI/issues/1553)) ([e9e69cf](https://github.com/btnalit/NextTime-AI/commit/e9e69cfce155ff934198bdc2b1809b55eb4ee6a1))
* **members:** let an owner look up the users they can add (legacy 150) ([#1556](https://github.com/btnalit/NextTime-AI/issues/1556)) ([e41c462](https://github.com/btnalit/NextTime-AI/commit/e41c462ff224af26a698c6d76f523e47fc4b7451))
* **task:** keep a Worker run's tool calls, redacted, and read them by Task (legacy 155) ([#1531](https://github.com/btnalit/NextTime-AI/issues/1531)) ([7e8b760](https://github.com/btnalit/NextTime-AI/commit/7e8b7603c6e859f45f415747ab429b5490b42123))
* **web:** browse the graph by relationship type, and say a Handle's scope is fixed when issued (legacy 147) ([#1455](https://github.com/btnalit/NextTime-AI/issues/1455)) ([75b9557](https://github.com/btnalit/NextTime-AI/commit/75b9557a897d2fc72cc6e92a0756bcd793b24da3))
* **web:** fill in a platform check's Operation params one by one ([#1296](https://github.com/btnalit/NextTime-AI/issues/1296)) ([cd0a49c](https://github.com/btnalit/NextTime-AI/commit/cd0a49c4e581e3ab59b34f363143baf3af22c534))
* **web:** let an owner search for the person to add as a member (legacy 150) ([#1561](https://github.com/btnalit/NextTime-AI/issues/1561)) ([de711e0](https://github.com/btnalit/NextTime-AI/commit/de711e070214ec0927143d3d380097dd8be963eb))
* **web:** list and revoke Handles in 我的账户 and 成员与授权 (legacy 168) ([#1547](https://github.com/btnalit/NextTime-AI/issues/1547)) ([61031ca](https://github.com/btnalit/NextTime-AI/commit/61031caa22c41f0e56aeb6073e5a0f1fecc1ddba))
* **web:** name each Handle session by its short id and note (legacy 902) ([#1558](https://github.com/btnalit/NextTime-AI/issues/1558)) ([74514ef](https://github.com/btnalit/NextTime-AI/commit/74514efa55f1432b1f77cb98eb6357b02bd89d73))
* **web:** platform gate instances show the workspaces still to align (legacy 223) ([#1541](https://github.com/btnalit/NextTime-AI/issues/1541)) ([972e39d](https://github.com/btnalit/NextTime-AI/commit/972e39dc845e4ebffc62c4c4230cc63bacfb1cf5))
* **web:** task detail lists the tool calls the Worker reported (legacy 155) ([#1537](https://github.com/btnalit/NextTime-AI/issues/1537)) ([6f9f3ad](https://github.com/btnalit/NextTime-AI/commit/6f9f3ade6ded9f300774d253d50f3a56ab0ec2e1))


### Bug Fixes

* **agent:** tell the chat when the platform is reconnecting the agent (legacy 168) ([#1545](https://github.com/btnalit/NextTime-AI/issues/1545)) ([5dae7cc](https://github.com/btnalit/NextTime-AI/commit/5dae7cc321ea85fc41f94b7357454510b6fe4da4))
* **egress-proxy:** a plain http:// IPv6 target is read as the literal it is (legacy 786) ([#1324](https://github.com/btnalit/NextTime-AI/issues/1324)) ([b700823](https://github.com/btnalit/NextTime-AI/commit/b700823176edded7a69fe227b5a47fc7985d7465))
* **egress-proxy:** refuse to start on a malformed platform subnet; IPv6 allow-host spellings match (legacy 149) ([#1285](https://github.com/btnalit/NextTime-AI/issues/1285)) ([f020cb6](https://github.com/btnalit/NextTime-AI/commit/f020cb64f2782711c7cda51869713ea4f379e5a4))
* **egress-proxy:** the egress policy takes the brackets off an IPv6 host itself (legacy 788) ([#1328](https://github.com/btnalit/NextTime-AI/issues/1328)) ([1fd38bd](https://github.com/btnalit/NextTime-AI/commit/1fd38bdc42c2c9bac8192670d77572de87975974))
* **gatekeeper-base:** a $ref sibling that changes what a target keyword means is kept under allOf ([#1365](https://github.com/btnalit/NextTime-AI/issues/1365)) ([1a26c8f](https://github.com/btnalit/NextTime-AI/commit/1a26c8f41eb77da3382324a46142e736d5d5ec4c))
* **gatekeeper-base:** a gate refuses an unknown GATE_CREDENTIAL_MODE at startup (legacy 763, 764) ([#1261](https://github.com/btnalit/NextTime-AI/issues/1261)) ([2ac3ef8](https://github.com/btnalit/NextTime-AI/commit/2ac3ef859cd17f9df0d6a9ed68d78b1247f4e3d0))
* **gatekeeper-base:** an OpenAPI manifestSource document is read up to 16 MiB ([#1374](https://github.com/btnalit/NextTime-AI/issues/1374)) ([be0e277](https://github.com/btnalit/NextTime-AI/commit/be0e27728fc66a8a22d760b3ff847c53cd2c7edf))
* **gatekeeper-base:** an ssh command_pattern must match the whole command ([#1346](https://github.com/btnalit/NextTime-AI/issues/1346)) ([655dc6d](https://github.com/btnalit/NextTime-AI/commit/655dc6d6dbc0cbecdb7a05999a590e0b3d883158))
* **gatekeeper-base:** check a params_schema in its own JSON Schema dialect ([#1387](https://github.com/btnalit/NextTime-AI/issues/1387)) ([3e2236a](https://github.com/btnalit/NextTime-AI/commit/3e2236ae205d0ed7ce90883e2ad517a8f0cd3a9a))
* **gatekeeper-base:** declare digest checking in health and mark gates that do not declare it (legacy 215) ([#1506](https://github.com/btnalit/NextTime-AI/issues/1506)) ([ec5f55c](https://github.com/btnalit/NextTime-AI/commit/ec5f55cb6a07dd50ccb1570da0b5dfc34fb5ce15))
* **gatekeeper-base:** gate host does not follow a redirect when it fetches an OpenAPI manifestSource ([#1342](https://github.com/btnalit/NextTime-AI/issues/1342)) ([54be9cc](https://github.com/btnalit/NextTime-AI/commit/54be9cc8588f242302425cb6426f34684b18a8fd))
* **gatekeeper-base:** hash the answers that mean absent as a set, so reordering them changes nothing ([#1493](https://github.com/btnalit/NextTime-AI/issues/1493)) ([82cba27](https://github.com/btnalit/NextTime-AI/commit/82cba27fafa42bcc219439ee7fcf17b5817af900))
* **gatekeeper-base:** importOpenApi does not read a request body that cannot be a JSON object ([#1368](https://github.com/btnalit/NextTime-AI/issues/1368)) ([2ff2f51](https://github.com/btnalit/NextTime-AI/commit/2ff2f51cb242474e58583215bbf7e906096cf85e))
* **gatekeeper-base:** importOpenApi reads path item parameters and the document's own $refs ([#1354](https://github.com/btnalit/NextTime-AI/issues/1354)) ([b4f2690](https://github.com/btnalit/NextTime-AI/commit/b4f2690f6bfd00c58b7a06f43cf5503d198aa3e0))
* **gatekeeper-base:** the definition-mismatch refusal names a self-connected gate's way back (legacy 348) ([#1290](https://github.com/btnalit/NextTime-AI/issues/1290)) ([f8912b3](https://github.com/btnalit/NextTime-AI/commit/f8912b3ef15e06551061708d9d8cc8fe9e56795e))
* **gatekeeper-base:** the gate host's not-ready warning no longer calls every build failure unreachable ([#1350](https://github.com/btnalit/NextTime-AI/issues/1350)) ([287904a](https://github.com/btnalit/NextTime-AI/commit/287904a568d2182e93578e43cba3ef6434fe56f9))
* **gates:** docker gate refuses a container id that could leave its request path segment ([#1339](https://github.com/btnalit/NextTime-AI/issues/1339)) ([bf46cdf](https://github.com/btnalit/NextTime-AI/commit/bf46cdfa7fa89059c11e2fe13ef100a04a506840))
* **gates:** no two gate tools share a name, one naming rule for MCP and pi (legacy 768 / 769) ([#1275](https://github.com/btnalit/NextTime-AI/issues/1275)) ([302e122](https://github.com/btnalit/NextTime-AI/commit/302e122a8e74b162465595e7f07b7753ccc51696))
* **kernel:** a goal's new chat is named after the goal (legacy 467) ([#1269](https://github.com/btnalit/NextTime-AI/issues/1269)) ([71c7bff](https://github.com/btnalit/NextTime-AI/commit/71c7bff0e28518477ad18638dca5dc8fadcc2b11))
* **kernel:** a worker-supervisor non-JSON body stays out of the error message (legacy 766) ([#1271](https://github.com/btnalit/NextTime-AI/issues/1271)) ([c28753a](https://github.com/btnalit/NextTime-AI/commit/c28753a2090aa6311035b306257e2394d8384681))
* **kernel:** a Worker's proposed Operation holding U+0000 outside its description is refused, as an import refuses it (legacy 326) ([#1302](https://github.com/btnalit/NextTime-AI/issues/1302)) ([cbaac88](https://github.com/btnalit/NextTime-AI/commit/cbaac8831ca081b26478d4f67802b8d47fc85970))
* **kernel:** an absence passes only under the confirmation a version of its Operation records (legacy 496) ([#1289](https://github.com/btnalit/NextTime-AI/issues/1289)) ([2a95090](https://github.com/btnalit/NextTime-AI/commit/2a95090cfee318219b3f6bb9e0c7f3b115aad6d9))
* **kernel:** audit reads cut gate addresses in rows from before AA3c-1 (legacy 376) ([#1318](https://github.com/btnalit/NextTime-AI/issues/1318)) ([846680e](https://github.com/btnalit/NextTime-AI/commit/846680e15c3af6c2c1df75223f2eb437902c7467))
* **kernel:** audit the platform's own refusals of a gate call (legacy 220) ([#1452](https://github.com/btnalit/NextTime-AI/issues/1452)) ([197f4c5](https://github.com/btnalit/NextTime-AI/commit/197f4c515fc5304de7733265f7087dc9bcb5d6d4))
* **kernel:** bulk publishes leave a draft carrying suspected credentials for a person ([#1358](https://github.com/btnalit/NextTime-AI/issues/1358)) ([7bc27fe](https://github.com/btnalit/NextTime-AI/commit/7bc27fe99fe27a0021c50f217c28896c614c11bf))
* **kernel:** cap the names callers give new things (legacy 309) ([#1476](https://github.com/btnalit/NextTime-AI/issues/1476)) ([680240d](https://github.com/btnalit/NextTime-AI/commit/680240ddb9e25c714344ff11466668a627a9dc97))
* **kernel:** causal_chain explains a Fact a Decision names in two cases once (legacy 784) ([#1314](https://github.com/btnalit/NextTime-AI/issues/1314)) ([21e2e4d](https://github.com/btnalit/NextTime-AI/commit/21e2e4dfd74757a00a7a784dc9c2c47cbc13c195))
* **kernel:** connection requests say when their target is shown cut (legacy 247) ([#1444](https://github.com/btnalit/NextTime-AI/issues/1444)) ([7f7036a](https://github.com/btnalit/NextTime-AI/commit/7f7036a528e73c25af5423b574104893d485022c))
* **kernel:** execution_readiness names a gate the platform suspended and, when asked, each reachable gate's health (legacy 253, 675) ([#1510](https://github.com/btnalit/NextTime-AI/issues/1510)) ([54f63ea](https://github.com/btnalit/NextTime-AI/commit/54f63ea8d4a7a52b8bb0f9848d8bf1198b5ede11))
* **kernel:** explain shows an old landing Activity's target by the connection rule (legacy 375) ([#1322](https://github.com/btnalit/NextTime-AI/issues/1322)) ([010c856](https://github.com/btnalit/NextTime-AI/commit/010c856aaa18439f817858d6c02a491ab7831b3e))
* **kernel:** Fact identity lookups break ties by id and prefer a live row (legacy 143) ([#1283](https://github.com/btnalit/NextTime-AI/issues/1283)) ([d9c8d95](https://github.com/btnalit/NextTime-AI/commit/d9c8d95c966237f541b39c091d3bb708017dfede))
* **kernel:** get_operation_stats counts only observe calls that ran (legacy 222) ([#1448](https://github.com/btnalit/NextTime-AI/issues/1448)) ([a5f79e1](https://github.com/btnalit/NextTime-AI/commit/a5f79e191af496f5c55501673e587f4e78641585))
* **kernel:** give a Task the evaluation seal kept from starting its own failure reason (legacy 515) ([#1486](https://github.com/btnalit/NextTime-AI/issues/1486)) ([16d433d](https://github.com/btnalit/NextTime-AI/commit/16d433d0a86bf71f27e16ae7287b2b12624cef5e))
* **kernel:** Handle notes are refused as credentials_in_text and read as free text reads ([#1560](https://github.com/btnalit/NextTime-AI/issues/1560)) ([c07d6bd](https://github.com/btnalit/NextTime-AI/commit/c07d6bd20036cbe8d3c1251fc976f0ce1cde6e15))
* **kernel:** hide a value escaped twice, a JSON pair inside a string, and an unclosed escaped or JSON value (legacy 919, 921) ([#1577](https://github.com/btnalit/NextTime-AI/issues/1577)) ([79b53c4](https://github.com/btnalit/NextTime-AI/commit/79b53c4e0aa16fb7b60c28112a5e2b6714596282))
* **kernel:** keep a Worker's gate call Observation redacted ([#1396](https://github.com/btnalit/NextTime-AI/issues/1396)) ([d37dd9b](https://github.com/btnalit/NextTime-AI/commit/d37dd9b38ac60dba52e40d58e8182ad94eaeae25))
* **kernel:** keep the next pair's value hidden, whole and streamed (legacy 924, 925) ([#1581](https://github.com/btnalit/NextTime-AI/issues/1581)) ([506a3f2](https://github.com/btnalit/NextTime-AI/commit/506a3f2c4b89e6851b2cf51da78cf28a9826d271))
* **kernel:** list_operations says how many suspected credential values a draft carries ([#1372](https://github.com/btnalit/NextTime-AI/issues/1372)) ([3474c16](https://github.com/btnalit/NextTime-AI/commit/3474c166cd09e75262a442e8cc863d15cd13f399))
* **kernel:** mark the live-text delta that pauses a Turn's stream (legacy 162) ([#1501](https://github.com/btnalit/NextTime-AI/issues/1501)) ([f488b07](https://github.com/btnalit/NextTime-AI/commit/f488b07d15c0cd76a306637bf9c1a2da2c5d6954))
* **kernel:** read a backslash-quoted value in plain text as one value (legacy 918) ([#1575](https://github.com/btnalit/NextTime-AI/issues/1575)) ([380b055](https://github.com/btnalit/NextTime-AI/commit/380b055e1f4c9cddf7ed02e362331e8cf3022ac4))
* **kernel:** read a double-quoted value to the quote no backslash escapes ([#1579](https://github.com/btnalit/NextTime-AI/issues/1579)) ([1c1aa81](https://github.com/btnalit/NextTime-AI/commit/1c1aa81271cfef9ea64585c3d4a21d3c155733d0))
* **kernel:** record_decision refuses relatedFactIds that name no Fact the caller can read (legacy 308) ([#1309](https://github.com/btnalit/NextTime-AI/issues/1309)) ([119def7](https://github.com/btnalit/NextTime-AI/commit/119def790015058662b9f3c05fd42561887cf6ae))
* **kernel:** record_decision relates only a Task its caller can read; report_turn's decisions are Decision ids (legacy 783) ([#1466](https://github.com/btnalit/NextTime-AI/issues/1466)) ([e3880c6](https://github.com/btnalit/NextTime-AI/commit/e3880c66367cd0eda29d0847638c4e8f7a5399d7))
* **kernel:** refuse a malformed skill, procedure or operation payload as invalid params (legacy 857) ([#1482](https://github.com/btnalit/NextTime-AI/issues/1482)) ([2b63acd](https://github.com/btnalit/NextTime-AI/commit/2b63acdd77f47bb5d4a69a91a9816861efd2a911))
* **kernel:** refuse half of a surrogate pair where U+0000 is refused (legacy 837) ([#1457](https://github.com/btnalit/NextTime-AI/issues/1457)) ([015b48d](https://github.com/btnalit/NextTime-AI/commit/015b48daa2b5750e050f9537afa86e7954493543))
* **kernel:** scrub a tool result's escaped strings decoded (legacy 916) ([#1573](https://github.com/btnalit/NextTime-AI/issues/1573)) ([096f113](https://github.com/btnalit/NextTime-AI/commit/096f113cd7dc88a47d0ec6306206919ba61830e3))
* **kernel:** show the answers that mean absent in a gate manifest review (legacy 477) ([#1485](https://github.com/btnalit/NextTime-AI/issues/1485)) ([30bb712](https://github.com/btnalit/NextTime-AI/commit/30bb712e6c604222f26b3aaed2f74fc21cdb7502))
* **kernel:** small query defects from the [#514](https://github.com/btnalit/NextTime-AI/issues/514) audit (legacy 144 / 767) ([#1273](https://github.com/btnalit/NextTime-AI/issues/1273)) ([9f10d55](https://github.com/btnalit/NextTime-AI/commit/9f10d551fdbe22f5d78bd0da004d20a0542b4ef3))
* **kernel:** stop escape-read values before the next secret pair, take = after escaped JSON keys (legacy 926) ([#1583](https://github.com/btnalit/NextTime-AI/issues/1583)) ([4c07114](https://github.com/btnalit/NextTime-AI/commit/4c071148b04d0b8d5877099db879cc2dc8221b4c))
* **kernel:** tell the chat why the evaluation seal kept its agent from starting (legacy 515) ([#1498](https://github.com/btnalit/NextTime-AI/issues/1498)) ([d828009](https://github.com/btnalit/NextTime-AI/commit/d8280099945add59336b293f7bb942b2ea9f8b33))
* **kernel:** the image's /app and application code are root-owned too (legacy 765) ([#1281](https://github.com/btnalit/NextTime-AI/issues/1281)) ([46f104b](https://github.com/btnalit/NextTime-AI/commit/46f104b783eccf9c13268fb0c1bf0eedc6e34bf8))
* **kernel:** the image's shipped content stays root-owned (legacy 414) ([#1265](https://github.com/btnalit/NextTime-AI/issues/1265)) ([b015e2c](https://github.com/btnalit/NextTime-AI/commit/b015e2c5c94fd5a88d381a8659e279b369cb7d52))
* **llm-proxy:** an upstream redirect is reported with its status and where it pointed ([#1344](https://github.com/btnalit/NextTime-AI/issues/1344)) ([88b31a4](https://github.com/btnalit/NextTime-AI/commit/88b31a43845602c4170764048484127e07bfebb6))
* **llm-proxy:** do not label a decoded answer with the upstream's compression ([#1413](https://github.com/btnalit/NextTime-AI/issues/1413)) ([d260bbc](https://github.com/btnalit/NextTime-AI/commit/d260bbc37c066307a667f279358fbd88e2ef9333))
* **llm-proxy:** keep every provider audit row inside the kernel's limit ([#1409](https://github.com/btnalit/NextTime-AI/issues/1409)) ([978d23c](https://github.com/btnalit/NextTime-AI/commit/978d23c1ca3c178221ee2fdb00124e85529f111f))
* **llm-proxy:** replace text the kernel's audit cannot store ([#1417](https://github.com/btnalit/NextTime-AI/issues/1417)) ([1c5ab4e](https://github.com/btnalit/NextTime-AI/commit/1c5ab4ecf2c57e60c2b4fe3bb116c6b1a8c2ecb7))
* **llm-proxy:** send usage text the kernel can store ([#1421](https://github.com/btnalit/NextTime-AI/issues/1421)) ([34a3c16](https://github.com/btnalit/NextTime-AI/commit/34a3c16295b60537f00967421a2b0ed72b14fdfb))
* **llm-proxy:** show a provider test only for the key it ran with ([#1405](https://github.com/btnalit/NextTime-AI/issues/1405)) ([30d7f45](https://github.com/btnalit/NextTime-AI/commit/30d7f45a57ec8b939975123719b85621890f6714))
* **llm-proxy:** wait for slow clients and meter departed ones in full ([#1391](https://github.com/btnalit/NextTime-AI/issues/1391)) ([ff33bd2](https://github.com/btnalit/NextTime-AI/commit/ff33bd2776b9b25ae4ba76d995081923a356e4b6))
* **llm-usage:** one bad usage record no longer stalls every workspace's usage reporting ([#1427](https://github.com/btnalit/NextTime-AI/issues/1427)) ([2a83528](https://github.com/btnalit/NextTime-AI/commit/2a8352840658654eb05be790f43ecb70e75bf1a2))
* **redaction:** a cut never ends in the start of a secret (legacy 819) ([#1433](https://github.com/btnalit/NextTime-AI/issues/1433)) ([07efbf6](https://github.com/btnalit/NextTime-AI/commit/07efbf6d5718fe8015627b1c0fcc9f1a956f97ef))
* **scrub:** count Worker gate call Observations kept raw before legacy 237 (legacy 817) ([#1442](https://github.com/btnalit/NextTime-AI/issues/1442)) ([0e7854f](https://github.com/btnalit/NextTime-AI/commit/0e7854f644f436b8296753f4bb6fa28f69e2f48e))
* **shared:** a CIDR's prefix length is read strictly, one rule for the proxies and the kernel (legacy 772) ([#1298](https://github.com/btnalit/NextTime-AI/issues/1298)) ([9d9be90](https://github.com/btnalit/NextTime-AI/commit/9d9be90b45dba4706eb93231dc3e29cbae803d8d))
* **shared:** a leading-zero IPv4 part is not strict, and a target refusal's echo is bounded (legacy 777, 778) ([#1305](https://github.com/btnalit/NextTime-AI/issues/1305)) ([f5063b2](https://github.com/btnalit/NextTime-AI/commit/f5063b2212a478ada1a8009c812c1ca04b9143b8))
* **shared:** an IP entry in a host list matches its address exactly, in any spelling (legacy 785) ([#1320](https://github.com/btnalit/NextTime-AI/issues/1320)) ([5541b0f](https://github.com/btnalit/NextTime-AI/commit/5541b0f207312181df0e9ff018e58f832807101a))
* **shared:** bound the AgentProfile exclusion lists and the AgentPolicy cap lists (legacy 305) ([#1303](https://github.com/btnalit/NextTime-AI/issues/1303)) ([8e6a586](https://github.com/btnalit/NextTime-AI/commit/8e6a5862932b11c12721933d7fb7ee4a05aab87e))
* **shared:** read a bare 0x IPv4 part as 0, as a parsed URL does (legacy 781) ([#1316](https://github.com/btnalit/NextTime-AI/issues/1316)) ([995ec80](https://github.com/btnalit/NextTime-AI/commit/995ec808c058e91df917621420730311dd93de37))
* **storage:** half of an emoji never fails a jsonb write (legacy 834) ([#1436](https://github.com/btnalit/NextTime-AI/issues/1436)) ([103044f](https://github.com/btnalit/NextTime-AI/commit/103044f65fb54bacb92d1e92ee375b6a7cc3b6de))
* **task:** a Worker skips search when its Handle holds none (legacy 761) ([#1255](https://github.com/btnalit/NextTime-AI/issues/1255)) ([b7c3e44](https://github.com/btnalit/NextTime-AI/commit/b7c3e44e4da38f901a404b98024b9d95883b8277))
* **web:** 「我的智能体」 shows its form at once, and the gates' health follows (legacy 816) ([#1429](https://github.com/btnalit/NextTime-AI/issues/1429)) ([c92c5d2](https://github.com/btnalit/NextTime-AI/commit/c92c5d2adbefba1fc29957d6c6bc9d23b4e337f6))
* **web:** a decision pause with no failed step left no longer points at "steps marked below" (legacy 579) ([#1475](https://github.com/btnalit/NextTime-AI/issues/1475)) ([e962605](https://github.com/btnalit/NextTime-AI/commit/e9626056d0e701903830ab2ab95f8bfbb217aefa))
* **web:** a failure toast keeps the kernel's own text under its technical details (legacy 212) ([#1398](https://github.com/btnalit/NextTime-AI/issues/1398)) ([a6e70d0](https://github.com/btnalit/NextTime-AI/commit/a6e70d0b636001571e26c282eb1af6aa98c8302d))
* **web:** a goal planner's or reviewer's Task names its goal and the planner in the reader's language (legacy 550, 551) ([#1516](https://github.com/btnalit/NextTime-AI/issues/1516)) ([fd60c93](https://github.com/btnalit/NextTime-AI/commit/fd60c93c53d722fcb988d861863560387a1539cc))
* **web:** a list's detail sheet has its own close button (legacy 613) ([#1385](https://github.com/btnalit/NextTime-AI/issues/1385)) ([de8cf35](https://github.com/btnalit/NextTime-AI/commit/de8cf3517e289045427a91296d8d89d96e9a904e))
* **web:** a network blip while opening the console is tried again, not read as signed out (legacy 868) ([#1504](https://github.com/btnalit/NextTime-AI/issues/1504)) ([0b5b88c](https://github.com/btnalit/NextTime-AI/commit/0b5b88c10e6c3e6fbffe55d71cba384336e343c1))
* **web:** a page whose script fails to load reloads itself once (legacy 880) ([#1525](https://github.com/btnalit/NextTime-AI/issues/1525)) ([dcb8c12](https://github.com/btnalit/NextTime-AI/commit/dcb8c12fa559f4844d797a6da1d273bb03aa992c))
* **web:** a Principal chip reads as an account, not the member role (legacy 615) ([#1425](https://github.com/btnalit/NextTime-AI/issues/1425)) ([55044a3](https://github.com/btnalit/NextTime-AI/commit/55044a34fe9cf09a9cf99c7a5cb90d4d55dd78db))
* **web:** a published Worker's detail says which of its gates your entry agent cannot hand it (legacy 633) ([#1523](https://github.com/btnalit/NextTime-AI/issues/1523)) ([7e93759](https://github.com/btnalit/NextTime-AI/commit/7e937595c760717f4f9b9ed808a2fc08984345b7))
* **web:** a read whose answer lists a refused entry no longer reads as refused in the chat (legacy 779) ([#1348](https://github.com/btnalit/NextTime-AI/issues/1348)) ([0df1232](https://github.com/btnalit/NextTime-AI/commit/0df1232f364a62e55c0d5b4e8cdd4b85fbc59ccb))
* **web:** a ready step a paused goal held back reads "not started (held back)", not "ready" (legacy 582) ([#1473](https://github.com/btnalit/NextTime-AI/issues/1473)) ([0f38d22](https://github.com/btnalit/NextTime-AI/commit/0f38d222ac1a577219ad1a561ab93ca0aa3bb9b5))
* **web:** a rolled-back install record reads its verification as from before the roll-back, and its changes as taken back (legacy 603) ([#1478](https://github.com/btnalit/NextTime-AI/issues/1478)) ([26d21dc](https://github.com/btnalit/NextTime-AI/commit/26d21dc4886eed8c9c82bf96d6c18a3e1bbc5c3e))
* **web:** a running request holding another back is "another", not "an earlier", one; governance confirms mention queueing (legacy 573, 570) ([#1468](https://github.com/btnalit/NextTime-AI/issues/1468)) ([f494a64](https://github.com/btnalit/NextTime-AI/commit/f494a6448afeb1b048ee930910c2a957f08b1400))
* **web:** a superseded Worker draft is discarded from its 「我的草稿」 row (legacy 541) ([#1508](https://github.com/btnalit/NextTime-AI/issues/1508)) ([7dec5d2](https://github.com/btnalit/NextTime-AI/commit/7dec5d26ac5734570070d41c1ba5b1fe301bc48d))
* **web:** a system card says 「用不了」 for a gate that does not answer, and no read probes a gate the platform suspended (legacy 872) ([#1514](https://github.com/btnalit/NextTime-AI/issues/1514)) ([f18588c](https://github.com/btnalit/NextTime-AI/commit/f18588c54b8cd1fd6e2b44f967f8ac310151434a))
* **web:** a Task on a deprecated Worker version names it and says it is deprecated (legacy 264) ([#1419](https://github.com/btnalit/NextTime-AI/issues/1419)) ([170a31e](https://github.com/btnalit/NextTime-AI/commit/170a31ecd9404ff872a4079b65f63b6a48dec308))
* **web:** a toast's action is a secondary button, and its close button is named in the reader's language (legacy 652) ([#1423](https://github.com/btnalit/NextTime-AI/issues/1423)) ([3ac7eb9](https://github.com/btnalit/NextTime-AI/commit/3ac7eb9be1c9852e303e61e72807f7440a6dd2aa))
* **web:** address-change outcome, history rows, ontology refusals and connect-form focus (legacy 668) ([#1542](https://github.com/btnalit/NextTime-AI/issues/1542)) ([16ac196](https://github.com/btnalit/NextTime-AI/commit/16ac19626439cf6b3f46e3f469547a2b6ca2f7dd))
* **web:** an applied admin proposal reopened later says its install record's last verification (legacy 636) ([#1481](https://github.com/btnalit/NextTime-AI/issues/1481)) ([5686f58](https://github.com/btnalit/NextTime-AI/commit/5686f582fccd4fee928a9791c605b8156420b188))
* **web:** an Operation draft's 「和已发布版本相比」 compares its description too, and says what it compared (legacy 614) ([#1432](https://github.com/btnalit/NextTime-AI/issues/1432)) ([e95dcb5](https://github.com/btnalit/NextTime-AI/commit/e95dcb5e99adc8e457b5ee3626e21e763af6a050))
* **web:** an unstorable_text refusal for half of a surrogate pair names the field and reads as half a character (legacy 849) ([#1464](https://github.com/btnalit/NextTime-AI/issues/1464)) ([697c0f8](https://github.com/btnalit/NextTime-AI/commit/697c0f88fcd4b521464468da61cffa75f340b829))
* **web:** choosing admin agent targets no longer overwrites targets saved since the dialog opened (legacy 648) ([#1474](https://github.com/btnalit/NextTime-AI/issues/1474)) ([122fe81](https://github.com/btnalit/NextTime-AI/commit/122fe81ef7e4d07f49df29c0fefb9d04b609b46c))
* **web:** close a deprecated Worker's detail and share one readiness read (legacy 245) ([#1403](https://github.com/btnalit/NextTime-AI/issues/1403)) ([2a54a5d](https://github.com/btnalit/NextTime-AI/commit/2a54a5d5ead68b367b989849ebdb0ef6c35c50b1))
* **web:** connection requests say when their address was cut, and target refusals say which rule (legacy 247) ([#1450](https://github.com/btnalit/NextTime-AI/issues/1450)) ([eecf235](https://github.com/btnalit/NextTime-AI/commit/eecf235a30db18ddd85490fe75b3c65c77e15d98))
* **web:** every fieldset is plain by default and a grouped one takes the card's light rounded border (legacy 637) ([#1440](https://github.com/btnalit/NextTime-AI/issues/1440)) ([07576c7](https://github.com/btnalit/NextTime-AI/commit/07576c7a20872ab6b5444f94e3ab2e0ab05662c9))
* **web:** explain an upstream redirect llm-proxy did not follow, by where it pointed (legacy 795) ([#1363](https://github.com/btnalit/NextTime-AI/issues/1363)) ([37388a3](https://github.com/btnalit/NextTime-AI/commit/37388a3d27bac6e2724242d2f74cb2889bc162d3))
* **web:** first batch of the front-end review leftovers (legacy 668) ([#1527](https://github.com/btnalit/NextTime-AI/issues/1527)) ([3083ea0](https://github.com/btnalit/NextTime-AI/commit/3083ea04162194ae41c703fa7371c71ce1f94d72))
* **web:** move focus to the first problem a refused procedure form says (legacy 776) ([#1300](https://github.com/btnalit/NextTime-AI/issues/1300)) ([25eb180](https://github.com/btnalit/NextTime-AI/commit/25eb1808426c84a599936b578191e7a3d310d1d0))
* **web:** my agent's systems show a gate that is not healthy (legacy 200) ([#1383](https://github.com/btnalit/NextTime-AI/issues/1383)) ([2990274](https://github.com/btnalit/NextTime-AI/commit/2990274c42f309a6bbfd6e64a372d8314631c4bd))
* **web:** my agent's systems show a self-connected gate that is not healthy too (legacy 812) ([#1394](https://github.com/btnalit/NextTime-AI/issues/1394)) ([c751512](https://github.com/btnalit/NextTime-AI/commit/c75151277b51c7477c2c140304f859a823a3b8be))
* **web:** name the drafts 「发布清单」 leaves unpublished before the click (legacy 490) ([#1492](https://github.com/btnalit/NextTime-AI/issues/1492)) ([55c1c61](https://github.com/btnalit/NextTime-AI/commit/55c1c61afeeb81ec0f8fbb1882965aace337a795))
* **web:** name the drafts a manifest publish holds back for suspected credentials before publishing (legacy 805, 806, 807) ([#1377](https://github.com/btnalit/NextTime-AI/issues/1377)) ([84de550](https://github.com/btnalit/NextTime-AI/commit/84de550f6c46719a816957c69e0b6c90f446de04))
* **web:** offer the fix on the Worker editor's success screen when Publish names what is not there (legacy 542) ([#1512](https://github.com/btnalit/NextTime-AI/issues/1512)) ([c89167e](https://github.com/btnalit/NextTime-AI/commit/c89167ea5c25db2b3ee98b34e85d40cf259854df))
* **web:** on a narrow screen the workspaces table's pinned name shows the workspace's purpose (legacy 599) ([#1446](https://github.com/btnalit/NextTime-AI/issues/1446)) ([d1aabca](https://github.com/btnalit/NextTime-AI/commit/d1aabca50ebe5b55d1df74747f5238c6fca09c90))
* **web:** operation_definition_unavailable says publish a corrected revision when the stored definition does not parse (legacy 848) ([#1459](https://github.com/btnalit/NextTime-AI/issues/1459)) ([079b846](https://github.com/btnalit/NextTime-AI/commit/079b846757503fd9c16016d41c7b014a66b8d85d))
* **web:** page names and the entry model hint follow the console language (legacy 611, 572, 598, 622, 612) ([#1415](https://github.com/btnalit/NextTime-AI/issues/1415)) ([d54a19e](https://github.com/btnalit/NextTime-AI/commit/d54a19e2066cee4ede783b2eab2a42a63f9f3bec))
* **web:** reach the toasts from the keyboard over a modal (legacy 820) ([#1407](https://github.com/btnalit/NextTime-AI/issues/1407)) ([ef51e90](https://github.com/btnalit/NextTime-AI/commit/ef51e90823b1cb5bf0a304b301639d59ea735264))
* **web:** relative times and durations follow the console language (legacy 525, 594, 621) ([#1411](https://github.com/btnalit/NextTime-AI/issues/1411)) ([647dfa9](https://github.com/btnalit/NextTime-AI/commit/647dfa9c5923ae86394a468491cda1cc5a2fb685))
* **web:** say a refused value in the viewer's words where it is (legacy 528) ([#1488](https://github.com/btnalit/NextTime-AI/issues/1488)) ([62ec132](https://github.com/btnalit/NextTime-AI/commit/62ec132de5af8baa04e9fa5327f02425483a2c9c))
* **web:** say how a trial workspace gets its systems on the chat list's readiness strip (legacy 624) ([#1519](https://github.com/btnalit/NextTime-AI/issues/1519)) ([fddee59](https://github.com/btnalit/NextTime-AI/commit/fddee597f307267f6dc5db176ca999f3b53e3852))
* **web:** say on the field when a name is past the kernel's cap ([#1476](https://github.com/btnalit/NextTime-AI/issues/1476) follow-up) ([#1484](https://github.com/btnalit/NextTime-AI/issues/1484)) ([5e5c9a5](https://github.com/btnalit/NextTime-AI/commit/5e5c9a5f5585261c20da654bf23962656873ca75))
* **web:** say which drafts a bulk publish held back for suspected credentials (legacy 800) ([#1370](https://github.com/btnalit/NextTime-AI/issues/1370)) ([07a4a58](https://github.com/btnalit/NextTime-AI/commit/07a4a584f518bb8e7a3d29d8eb05c3eab776d283))
* **web:** say why a Skill or Worker version needs review, and what its run environment is, in words (legacy 495) ([#1500](https://github.com/btnalit/NextTime-AI/issues/1500)) ([46d1335](https://github.com/btnalit/NextTime-AI/commit/46d1335c421ac3c4b31147170313ed82a74c7271))
* **web:** second batch of the front-end review leftovers (legacy 668) ([#1530](https://github.com/btnalit/NextTime-AI/issues/1530)) ([f083ca0](https://github.com/btnalit/NextTime-AI/commit/f083ca0b5b1d5115d816b0284d5edb4e11a104a7))
* **web:** show what a gate manifest change or revision reads as absent (legacy 477, 475) ([#1490](https://github.com/btnalit/NextTime-AI/issues/1490)) ([1af6329](https://github.com/btnalit/NextTime-AI/commit/1af6329b1f504a8896b574b10b9b66e3582fffbf))
* **web:** the connection form suggests a manifest source only where the kernel will read it (legacy 844) ([#1454](https://github.com/btnalit/NextTime-AI/issues/1454)) ([0017a61](https://github.com/btnalit/NextTime-AI/commit/0017a613c1a89a1eb6c87b7e430bd6b02a5be283))
* **web:** the gate drawer counts Operations the way the system card does (legacy 383) ([#1495](https://github.com/btnalit/NextTime-AI/issues/1495)) ([62d7f66](https://github.com/btnalit/NextTime-AI/commit/62d7f6672a8767f3678d5aee1a38bb94b1902781))
* **web:** the narrow detail sheet's close button takes a 44px tap without looking bigger (legacy 814) ([#1438](https://github.com/btnalit/NextTime-AI/issues/1438)) ([1c3d87d](https://github.com/btnalit/NextTime-AI/commit/1c3d87d5a1e469548eb6aa1946d3aab5f24b5949))
* **web:** the plan-revision confirm leaves ended steps out of its contract notes; "Still needed" in English matches the Chinese (legacy 571, 634) ([#1470](https://github.com/btnalit/NextTime-AI/issues/1470)) ([32aff03](https://github.com/btnalit/NextTime-AI/commit/32aff039fd49a10dbcbde9029acb1076245ab305))
* **web:** the requester's link opens that gate's own 「录入我的凭证」, focused (legacy 520) ([#1503](https://github.com/btnalit/NextTime-AI/issues/1503)) ([698bb46](https://github.com/btnalit/NextTime-AI/commit/698bb46967865468175a3a7e468a9645a7a37ad9))
* **worker-supervisor:** a container's egress unregistration leaves the entry of the next container at its address (legacy 169) ([#1336](https://github.com/btnalit/NextTime-AI/issues/1336)) ([c479d87](https://github.com/btnalit/NextTime-AI/commit/c479d878f3eafbf7179f55839844f58130766241))
* **worker-supervisor:** a failed directory mark no longer fails a Task spawn, and a 409 log names whose container (legacy 435) ([#1330](https://github.com/btnalit/NextTime-AI/issues/1330)) ([cd36b23](https://github.com/btnalit/NextTime-AI/commit/cd36b23d54c0945554093626b46a5f739bbb01f1))
* **worker-supervisor:** the retention sweep never takes a Task being spawned, and each directory is marked on its own (legacy 791) ([#1334](https://github.com/btnalit/NextTime-AI/issues/1334)) ([14d4c66](https://github.com/btnalit/NextTime-AI/commit/14d4c6601d99e7680a0acb78457c4990b8bfdd8c))


### Performance Improvements

* **epistemic:** a since or a cursor bounds the Decision index scan (legacy 760) ([#1252](https://github.com/btnalit/NextTime-AI/issues/1252)) ([0ccb10a](https://github.com/btnalit/NextTime-AI/commit/0ccb10aa12327a84ad9b5cf6d5a3596a9ddcca60))
* **gateway:** a call's Turn attribution reuses dispatch's session read (legacy 759, 762) ([#1259](https://github.com/btnalit/NextTime-AI/issues/1259)) ([1699f6b](https://github.com/btnalit/NextTime-AI/commit/1699f6bdcdd8e32b37e1eab4b31a4fb5170313c8))
* **kernel:** index active Facts for list_facts and the entry context's recent Facts (legacy 146) ([#1471](https://github.com/btnalit/NextTime-AI/issues/1471)) ([cdfbafb](https://github.com/btnalit/NextTime-AI/commit/cdfbafbb714858ddd8eb833981f45e42eb5b4280))

## [0.69.2](https://github.com/btnalit/NextTime-AI/compare/v0.69.1...v0.69.2) (2026-11-15)


### Bug Fixes

* a gate instance's audit row says which credential mode it was created with (legacy 606) ([#1243](https://github.com/btnalit/NextTime-AI/issues/1243)) ([9f9b3ee](https://github.com/btnalit/NextTime-AI/commit/9f9b3ee038a831128fa8873eb0a55e8b41d86426))
* a WorkerDefinition draft below the published head is not published, and the entry version in use is the entry family's head (legacy 742) ([#1221](https://github.com/btnalit/NextTime-AI/issues/1221)) ([0a8faf1](https://github.com/btnalit/NextTime-AI/commit/0a8faf18f776ea113f4af27608812b4391fa6a5c))
* an agent Turn whose definition, profile or platform settings cannot be read is not started (legacy 434) ([#1229](https://github.com/btnalit/NextTime-AI/issues/1229)) ([20097bd](https://github.com/btnalit/NextTime-AI/commit/20097bdae306d21fe418aa832ee2bfd0f7ad2f35))
* an Operation draft a service account's API key proposes is recorded as agent-written (legacy 616) ([#1234](https://github.com/btnalit/NextTime-AI/issues/1234)) ([a2c5e08](https://github.com/btnalit/NextTime-AI/commit/a2c5e08a0d5478ef8cca5ebfc73ac1c23c6c23a9))
* deprecate_operation locks the live version and refuses version_changed when it is not the one the caller looked at (legacy 423) ([#1223](https://github.com/btnalit/NextTime-AI/issues/1223)) ([2bef11a](https://github.com/btnalit/NextTime-AI/commit/2bef11ac24276fab0a649dbde3436d89c543de36))
* invalid_step_reference says which step, why and what it names in its details (legacy 502) ([#1240](https://github.com/btnalit/NextTime-AI/issues/1240)) ([6923a28](https://github.com/btnalit/NextTime-AI/commit/6923a28941165cd8df4cb4421441063d4b9e5733))
* **kernel:** a repeat call that changes nothing writes nothing (legacy 679 / 685 / 686 / 689) ([#1214](https://github.com/btnalit/NextTime-AI/issues/1214)) ([195da73](https://github.com/btnalit/NextTime-AI/commit/195da7300870bae9f9f66c3ce6ddb27e26dc189e))
* **kernel:** a Turn issues its Handle only after every read it is prepared from (legacy 751) ([#1237](https://github.com/btnalit/NextTime-AI/issues/1237)) ([8c2a4bc](https://github.com/btnalit/NextTime-AI/commit/8c2a4bc5f9a590f7947240214bea1146906d4622))
* one pending WorkerDefinition draft per proposer, edited by replacing it; a confirmation retry after completion is a no-op (legacy 680 / 682) ([#1218](https://github.com/btnalit/NextTime-AI/issues/1218)) ([a23d20f](https://github.com/btnalit/NextTime-AI/commit/a23d20fedf4850b8cfa68550e28f95bf7944466d))
* only a call through the agent's own session comes from its Turn (legacy 443) ([#1245](https://github.com/btnalit/NextTime-AI/issues/1245)) ([95cb9ae](https://github.com/btnalit/NextTime-AI/commit/95cb9ae2a846406f33e132b7f1648eb297759bc3))
* **task:** report_task_result answers with the refused entries (legacy 650) ([#1249](https://github.com/btnalit/NextTime-AI/issues/1249)) ([edd0fc6](https://github.com/btnalit/NextTime-AI/commit/edd0fc675faf978d0bc38bec2ec94237a4734baa))
* **web:** a deprecated Operation says what is true of its name, and its detail title carries the version (legacy 749, 750) ([#1231](https://github.com/btnalit/NextTime-AI/issues/1231)) ([c19e76b](https://github.com/btnalit/NextTime-AI/commit/c19e76b2348ea38868abc915a8cb4deddc04cf84))
* **web:** a Worker draft row says a newer version is published; a draft whose definition went can start a new one (legacy 746, 747) ([#1225](https://github.com/btnalit/NextTime-AI/issues/1225)) ([9143aaa](https://github.com/btnalit/NextTime-AI/commit/9143aaa918bb02403c369ba869aae356576749aa))
* **web:** link the live version named in a deprecated Operation's note ([#1235](https://github.com/btnalit/NextTime-AI/issues/1235)) ([66478d8](https://github.com/btnalit/NextTime-AI/commit/66478d8b2f75de3ee6b574bbe37343a0c486f03c))
* **web:** migration-written audit rows say so; the Worker editor keeps what was written when its draft went (legacy 740, 743, 744, 745) ([#1220](https://github.com/btnalit/NextTime-AI/issues/1220)) ([60d2e32](https://github.com/btnalit/NextTime-AI/commit/60d2e32e13bf5c368f595dd4b57f2e824a12ec97))


### Performance Improvements

* list Decisions newest first from an index (legacy 429) ([#1247](https://github.com/btnalit/NextTime-AI/issues/1247)) ([2d09b0b](https://github.com/btnalit/NextTime-AI/commit/2d09b0bb894f0d332d967ef842d6405d67fc49e5))

## [0.69.1](https://github.com/btnalit/NextTime-AI/compare/v0.69.0...v0.69.1) (2026-11-14)


### Bug Fixes

* **kernel:** a disabled principal holds no API key, kept by the database (legacy 738) ([#1210](https://github.com/btnalit/NextTime-AI/issues/1210)) ([6ec2150](https://github.com/btnalit/NextTime-AI/commit/6ec2150c8133572ee060840998041e20bfc44faa))
* **kernel:** a removed member can be added back to their workspace (legacy 725) ([#1193](https://github.com/btnalit/NextTime-AI/issues/1193)) ([4f651e5](https://github.com/btnalit/NextTime-AI/commit/4f651e543bb98fc4af834ea6e20b602cf8243fa4))
* **kernel:** a removed membership stays as it was (legacy 687 / 729 / 730) ([#1198](https://github.com/btnalit/NextTime-AI/issues/1198)) ([f6b3e98](https://github.com/btnalit/NextTime-AI/commit/f6b3e98b2731fe34287bdbe42af1a32a14645718))
* **kernel:** audit a failed create_workspace bootstrap; entry draft lookup under the registry lock (legacy 735 / 736) ([#1206](https://github.com/btnalit/NextTime-AI/issues/1206)) ([92b023f](https://github.com/btnalit/NextTime-AI/commit/92b023fd67c64717cd91fa48bf1ba0e91d68c1e6))
* **kernel:** entry draft dedupe, owner lock on create_workspace, bind contention code (legacy 691 / 726 / 727 / 728) ([#1200](https://github.com/btnalit/NextTime-AI/issues/1200)) ([ebd1e6a](https://github.com/btnalit/NextTime-AI/commit/ebd1e6afca941a08a6b167715ab1649897657c8f))
* **kernel:** no key for a disabled service account; platform membership writes name the membership read (legacy 734 / 732) ([#1204](https://github.com/btnalit/NextTime-AI/issues/1204)) ([e4013be](https://github.com/btnalit/NextTime-AI/commit/e4013be075995a80c2ad837a5efec09c0c6bb932))
* **web:** audit rows that changed nothing say so, and a membership refused as removed says it once (legacy 731, 733) ([#1203](https://github.com/btnalit/NextTime-AI/issues/1203)) ([1b2b1b1](https://github.com/btnalit/NextTime-AI/commit/1b2b1b172d180fbc2ce2613d9d0c7b2022a8b6c5))

## [0.69.0](https://github.com/btnalit/NextTime-AI/compare/v0.68.0...v0.69.0) (2026-11-14)


### Features

* **gates:** move a self-connected gate to a new address through a platform-approved proposal (legacy 701, kernel) ([#1156](https://github.com/btnalit/NextTime-AI/issues/1156)) ([ddc35d5](https://github.com/btnalit/NextTime-AI/commit/ddc35d5f90cc6d85b96a2a7b8ddaa7c071fb9c07))
* **kernel:** an owner reads how a gate's last address change ended (legacy 715) ([#1166](https://github.com/btnalit/NextTime-AI/issues/1166)) ([7989193](https://github.com/btnalit/NextTime-AI/commit/7989193412b764de5e509221ab57da90f577b655))
* **web:** an owner sees how a gate's last address change ended (legacy 715) ([#1168](https://github.com/btnalit/NextTime-AI/issues/1168)) ([3d0265f](https://github.com/btnalit/NextTime-AI/commit/3d0265f6b68c74edb2df9368414bb01b755f4ca6))
* **web:** an owner's gate card says when its move to a new address awaits approval (legacy 716) ([#1187](https://github.com/btnalit/NextTime-AI/issues/1187)) ([a48f403](https://github.com/btnalit/NextTime-AI/commit/a48f403e26306488083af6e68d4148d23ded7b50))
* **web:** move a self-connected gate to a new address from the console, decided by a platform administrator (legacy 701) ([#1158](https://github.com/btnalit/NextTime-AI/issues/1158)) ([e73487b](https://github.com/btnalit/NextTime-AI/commit/e73487bc3735e54e3cd5745f20ba3e3d3247a93d))
* **web:** the platform sees the moves to a new address that ended, beside the open ones (legacy 717) ([#1191](https://github.com/btnalit/NextTime-AI/issues/1191)) ([fff093d](https://github.com/btnalit/NextTime-AI/commit/fff093d94285dba4a55e333fe83356ed0268ab01))


### Bug Fixes

* **deps:** lift hono to 4.13.16 and @hono/node-server to 2.1.6 (pre-release audit) ([#1192](https://github.com/btnalit/NextTime-AI/issues/1192)) ([db2220b](https://github.com/btnalit/NextTime-AI/commit/db2220b419a782486d5ee52d1650720d9e4bc6b7))
* **gateway:** say a gate's address is not an allowed target as 424 target_refused (legacy 700) ([#1131](https://github.com/btnalit/NextTime-AI/issues/1131)) ([a8fe301](https://github.com/btnalit/NextTime-AI/commit/a8fe3019a92fcb6b2a5356a485c9f6fbef15a45d))
* **goal:** hold a goal's reviewer to its wall clock and tokens and to read-only pi tools (S11 GO18a P3) ([#1123](https://github.com/btnalit/NextTime-AI/issues/1123)) ([3e2790a](https://github.com/btnalit/NextTime-AI/commit/3e2790aedaed8a7757289d060c42e0d05235b4ee))
* **goal:** read a fact check's Objects for its requester, hiding Operation drafts they may not see (legacy 704) ([#1146](https://github.com/btnalit/NextTime-AI/issues/1146)) ([8ebb882](https://github.com/btnalit/NextTime-AI/commit/8ebb882c976eb72b1fd1f73ce9c11612edb482c4))
* **goal:** refuse a fact check whose identity cannot match any Object (legacy 466) ([#1139](https://github.com/btnalit/NextTime-AI/issues/1139)) ([d083290](https://github.com/btnalit/NextTime-AI/commit/d08329069dfa9c367f7b67bc2ddd6ea0c1d0de79))
* **goal:** start a goal planner with read-only pi tools, as a reviewer (legacy 697) ([#1148](https://github.com/btnalit/NextTime-AI/issues/1148)) ([67f1f0e](https://github.com/btnalit/NextTime-AI/commit/67f1f0e4e62321820e579a390d22c65ae4187105))
* **kernel:** a connection secret binds one gate, within 24 hours (legacy 711) ([#1176](https://github.com/btnalit/NextTime-AI/issues/1176)) ([f056515](https://github.com/btnalit/NextTime-AI/commit/f056515f8ed844e7b852440b62cb51f94008c34c))
* **kernel:** a pack's LinkType ends name only the families it requires; ontology families get a lasting name (legacy 705, 706) ([#1154](https://github.com/btnalit/NextTime-AI/issues/1154)) ([dc36bee](https://github.com/btnalit/NextTime-AI/commit/dc36beeb7a5f0a86eb1aa8ba2c79ac8947351c07))
* **kernel:** a person's own call gets a Handle only while its console session or API key is live (legacy 712) ([#1180](https://github.com/btnalit/NextTime-AI/issues/1180)) ([9652eb2](https://github.com/btnalit/NextTime-AI/commit/9652eb24d077471acb32af579a7f568cb370917c))
* **kernel:** a removed membership no longer blocks merging two users (legacy 723, 724) ([#1189](https://github.com/btnalit/NextTime-AI/issues/1189)) ([a937c72](https://github.com/btnalit/NextTime-AI/commit/a937c7261f7b94fe392f3beac6358391ec89d4ae))
* **kernel:** a revoked session has no valid Handle, and a role change ends only what it must (legacy 699, 707) ([#1150](https://github.com/btnalit/NextTime-AI/issues/1150)) ([59b7979](https://github.com/btnalit/NextTime-AI/commit/59b797949187c5d877d134fd4790080a4beeefd9))
* **kernel:** Handle governance P3s — authority_changed is a 409, merge_user refuses a disabled target, Worker tree revoke reaches late children (legacy 708, 713, 714) ([#1172](https://github.com/btnalit/NextTime-AI/issues/1172)) ([8db3ec0](https://github.com/btnalit/NextTime-AI/commit/8db3ec093c97dec8b91ed811dc98bfe224b45d67))
* **kernel:** I6 reads one transaction's transitions in lifecycle order; tests on a filled database read only their own rows (legacy 720, 721) ([#1182](https://github.com/btnalit/NextTime-AI/issues/1182)) ([b60d616](https://github.com/btnalit/NextTime-AI/commit/b60d616919ec4f9efa1ad890cc8e6796fde69833))
* **kernel:** issuing a Handle and changing its authority serialise; a disabled authority has no valid Handle (legacy 702) ([#1152](https://github.com/btnalit/NextTime-AI/issues/1152)) ([450a96c](https://github.com/btnalit/NextTime-AI/commit/450a96c56144218135ead72bad270fe81e58dcc9))
* **kernel:** merging a disabled user into an active one records each membership it makes usable again (legacy 719) ([#1185](https://github.com/btnalit/NextTime-AI/issues/1185)) ([b4985a6](https://github.com/btnalit/NextTime-AI/commit/b4985a6efaf8ca6be61c5f3e27a72dad5288aefc))
* **kernel:** refuse LinkType ends that name no declared ObjectType (legacy 303) ([#1141](https://github.com/btnalit/NextTime-AI/issues/1141)) ([b5c2619](https://github.com/btnalit/NextTime-AI/commit/b5c26190e44057a916a20e6663f5435d6e446922))
* **kernel:** require the previewed manifestDigest to enable a gate instance (legacy 311) ([#1143](https://github.com/btnalit/NextTime-AI/issues/1143)) ([546c63e](https://github.com/btnalit/NextTime-AI/commit/546c63eb3a06f9a5ac5417fb1e5bcc978e6457eb))
* **kernel:** set_membership_role to the role a member already has changes nothing (legacy 696) ([#1126](https://github.com/btnalit/NextTime-AI/issues/1126)) ([707de72](https://github.com/btnalit/NextTime-AI/commit/707de72d3b78554331bcf62aef34b2ca5e0e3103))
* refuse plain http:// to a public gate address and scan JSON keys for credentials (legacies 413, 444) ([#1129](https://github.com/btnalit/NextTime-AI/issues/1129)) ([13ecde8](https://github.com/btnalit/NextTime-AI/commit/13ecde8a9631d0f1d78fba9ceee8303c7292bbcb))
* **task:** a crash retry holds only what its person may hold now (legacy 289/290/292) ([#1135](https://github.com/btnalit/NextTime-AI/issues/1135)) ([3bd14b5](https://github.com/btnalit/NextTime-AI/commit/3bd14b5709ef799f5f92651eebd293a3b965c4e1))
* **task:** end a live WorkerRun left under a decided Task (legacy 206) ([#1133](https://github.com/btnalit/NextTime-AI/issues/1133)) ([dfd472e](https://github.com/btnalit/NextTime-AI/commit/dfd472ef92895bec2ce8db06db406add5a53230d))
* **worker-runtime:** install a pinned fd so pi's find tool works offline (legacy 698) ([#1137](https://github.com/btnalit/NextTime-AI/issues/1137)) ([df6d76d](https://github.com/btnalit/NextTime-AI/commit/df6d76d74ace213e5a463c4526ae3de7d48f823b))

## [0.68.0](https://github.com/btnalit/NextTime-AI/compare/v0.67.0...v0.68.0) (2026-11-12)


### Features

* **goal:** independent review acceptance checks (S11 GO18a) ([#1102](https://github.com/btnalit/NextTime-AI/issues/1102)) ([6087d7e](https://github.com/btnalit/NextTime-AI/commit/6087d7ed2b76e98da0c08aae69c586f6408737c8))
* **web:** independent review in the plan editor and on the goal page, accept_s2 S15 (S11 GO18b) ([#1111](https://github.com/btnalit/NextTime-AI/issues/1111)) ([451921c](https://github.com/btnalit/NextTime-AI/commit/451921c58b0726dba6becd5ce63a8537a614308a))


### Bug Fixes

* **goal:** freeze a review Task's report and keep the reviewer out of the planner's Workers; reverse tests for the review guards (S11 GO18a) ([#1108](https://github.com/btnalit/NextTime-AI/issues/1108)) ([cde94d6](https://github.com/btnalit/NextTime-AI/commit/cde94d6e417bec22ff1aac778e605b2d93b3365a))

## [0.67.0](https://github.com/btnalit/NextTime-AI/compare/v0.66.0...v0.67.0) (2026-11-08)


### Features

* **kernel,shared,web:** record which earlier goals a plan was written from (S11 GO17b) ([#1087](https://github.com/btnalit/NextTime-AI/issues/1087)) ([d7c0874](https://github.com/btnalit/NextTime-AI/commit/d7c087446af16d25fc0ea88601571375bea41c5f))
* **kernel,shared:** give whoever writes a goal's plan the requester's earlier goals of the same kind (S11 GO17a) ([#1080](https://github.com/btnalit/NextTime-AI/issues/1080)) ([3ae2454](https://github.com/btnalit/NextTime-AI/commit/3ae2454ce1f5f636fe4fe9891a3b91842dd8231e))


### Bug Fixes

* **kernel:** give a service Handle the gates its Principal was granted (legacy 690) ([#1091](https://github.com/btnalit/NextTime-AI/issues/1091)) ([f5fce7a](https://github.com/btnalit/NextTime-AI/commit/f5fce7a1ee5195ad8d738beedc602403d295afee))

## [0.66.0](https://github.com/btnalit/NextTime-AI/compare/v0.65.0...v0.66.0) (2026-11-07)


### Features

* **kernel,shared,web:** keep a combination that kept working as a new Worker definition (S11 GO16b) ([#1071](https://github.com/btnalit/NextTime-AI/issues/1071)) ([767ac12](https://github.com/btnalit/NextTime-AI/commit/767ac12f7d3e71f4b54e71535f570022175c74fd))
* **kernel,shared,web:** Worker usage per version, run environment and combination (S11 GO16a, legacy 569) ([#1064](https://github.com/btnalit/NextTime-AI/issues/1064)) ([fa28987](https://github.com/btnalit/NextTime-AI/commit/fa289877f00e70f50f5933f444bd5a5e23fd49db))


### Bug Fixes

* **kernel,shared,web:** show a WorkerSpec's digest only to readers of a goal it ran in ([#1069](https://github.com/btnalit/NextTime-AI/issues/1069)) ([ac9639b](https://github.com/btnalit/NextTime-AI/commit/ac9639b972e98dfe6dc70eddeeb96231618ab6d6))
* **web:** editor drafts keep within the tab's storage, row keys cannot stall, a restored Skill body set back keeps nothing (legacy 667) ([#1062](https://github.com/btnalit/NextTime-AI/issues/1062)) ([171b834](https://github.com/btnalit/NextTime-AI/commit/171b834803ad3f0915ef3213d8d97ba97b98e3ce))

## [0.65.0](https://github.com/btnalit/NextTime-AI/compare/v0.64.0...v0.65.0) (2026-11-07)


### Features

* **kernel:** answer a WS ping so the console can tell a dead socket (legacy 672) ([#1054](https://github.com/btnalit/NextTime-AI/issues/1054)) ([5368e65](https://github.com/btnalit/NextTime-AI/commit/5368e653c4bbdf2f42b8d27a9b03fa2b41ad5e08))


### Bug Fixes

* an owner sees that the platform suspended a self-connected gate, when and why (legacy 674) ([#1051](https://github.com/btnalit/NextTime-AI/issues/1051)) ([da9fde5](https://github.com/btnalit/NextTime-AI/commit/da9fde5960b715e0cfe280b5f38127074339391f))
* **kernel,web:** the audit streams leave reads out before paging (legacy 669) ([#1040](https://github.com/btnalit/NextTime-AI/issues/1040)) ([0c0ffff](https://github.com/btnalit/NextTime-AI/commit/0c0ffffa5ee72f6386ce74f9b4fca3d4d22de434))
* **kernel:** close a console socket when its session expires by itself (legacy 677) ([#1057](https://github.com/btnalit/NextTime-AI/issues/1057)) ([a176bff](https://github.com/btnalit/NextTime-AI/commit/a176bff151def179e86b2e09914282e4898807d7))
* **kernel:** grant a scope once, so a repeated grant returns the grant held (legacy 647) ([#1036](https://github.com/btnalit/NextTime-AI/issues/1036)) ([12c4b1a](https://github.com/btnalit/NextTime-AI/commit/12c4b1a24b8a2f3f5d6168a852e3bd1bfe487751))
* **kernel:** renaming or archiving a Chat to the state it is in records no transition (legacy 665) ([#1060](https://github.com/btnalit/NextTime-AI/issues/1060)) ([7a6afd0](https://github.com/btnalit/NextTime-AI/commit/7a6afd0f016ad06a181528d2fc7b65e954d2600f))
* **kernel:** send a chat message once, so a resend with its idempotencyKey returns the message sent (legacy 673) ([#1050](https://github.com/btnalit/NextTime-AI/issues/1050)) ([7a8444f](https://github.com/btnalit/NextTime-AI/commit/7a8444f82b34f9e6dba5a7d329c11a85b7809435))
* **web:** a send with no answer says its outcome is not known and resends once; a dropped connection shows promptly (legacies 673, 672) ([#1053](https://github.com/btnalit/NextTime-AI/issues/1053)) ([5a5a81c](https://github.com/btnalit/NextTime-AI/commit/5a5a81c379335d604cb2d08fa795bf7841a68048))

## [0.64.0](https://github.com/btnalit/NextTime-AI/compare/v0.63.0...v0.64.0) (2026-11-07)


### Features

* **admin-agent:** let the admin agent see capability packs and propose installing them (AA5g) ([#1002](https://github.com/btnalit/NextTime-AI/issues/1002)) ([6705498](https://github.com/btnalit/NextTime-AI/commit/6705498e8e17359628c5087bf904eabd286e33a6))
* **kernel:** record what an audited act came through and audit refused Handle calls ([#1028](https://github.com/btnalit/NextTime-AI/issues/1028)) ([6c6beb2](https://github.com/btnalit/NextTime-AI/commit/6c6beb2a3f24ff14659f61f7bc389602091b8c98))
* **web,kernel:** a refused audit row says why, and a Worker's or service account's act names it (legacy 666, 670) ([#1038](https://github.com/btnalit/NextTime-AI/issues/1038)) ([3d11bd7](https://github.com/btnalit/NextTime-AI/commit/3d11bd706d304ab4d3628942ccf648dc4eeab068))
* **web:** show and filter what an audited act came through on both audit pages (legacy 666) ([#1035](https://github.com/btnalit/NextTime-AI/issues/1035)) ([70479cd](https://github.com/btnalit/NextTime-AI/commit/70479cd2a1da54b5d15eea3db1c53e509daac215))


### Bug Fixes

* **accept:** stop fake-llm once the production provider is back (legacy 643) ([#1001](https://github.com/btnalit/NextTime-AI/issues/1001)) ([01f16f2](https://github.com/btnalit/NextTime-AI/commit/01f16f2bfbf304b205c9c66ab2d657a3fcac6fb5))
* **goal:** say where propose_goal's acceptance goes and that paths are JMESPath (legacy 645) ([#1000](https://github.com/btnalit/NextTime-AI/issues/1000)) ([8e048d4](https://github.com/btnalit/NextTime-AI/commit/8e048d4f6d6d13d5afe68c22a645463ef5bfbe5d))
* **web,kernel:** offer a reload when a workspace switch cannot reach the platform ([#1003](https://github.com/btnalit/NextTime-AI/issues/1003)) ([4015564](https://github.com/btnalit/NextTime-AI/commit/4015564874424b9bb50dfd82f29c8b031f63ff3b))
* **web:** keep the chat draft and say why across a session that expires (legacy 658, 659) ([#1023](https://github.com/btnalit/NextTime-AI/issues/1023)) ([c77ed15](https://github.com/btnalit/NextTime-AI/commit/c77ed152d710e44c81bfa4d3aa03ed7f359577da))
* **web:** keep the skill, procedure and goal plan editors' unsaved work across an expired session (legacy 662) ([#1029](https://github.com/btnalit/NextTime-AI/issues/1029)) ([dfe80d4](https://github.com/btnalit/NextTime-AI/commit/dfe80d4733f67e2a46eae3eea6e6a9910a46f710))
* **web:** pick the member to grant in one searchable list on Systems & access ([#997](https://github.com/btnalit/NextTime-AI/issues/997)) ([729bae9](https://github.com/btnalit/NextTime-AI/commit/729bae93b396d0683dfc478923f469dc11341d6a))

## [0.63.0](https://github.com/btnalit/NextTime-AI/compare/v0.62.0...v0.63.0) (2026-11-06)


### Features

* **kernel:** bind a proposed Worker's gates when its admin proposal is applied (AA5f) ([#968](https://github.com/btnalit/NextTime-AI/issues/968)) ([673a436](https://github.com/btnalit/NextTime-AI/commit/673a43685cb22376e8e6ead57f4f025bfa198f45))
* **kernel:** export an applied admin proposal segment as a pack (S11 AA5d-2) ([#976](https://github.com/btnalit/NextTime-AI/issues/976)) ([5c80a43](https://github.com/btnalit/NextTime-AI/commit/5c80a43c66bac4ddbff534ea14ae95d878f846de))
* **kernel:** extra packs dir beside the image's packs (S11 AA5d-1) ([#971](https://github.com/btnalit/NextTime-AI/issues/971)) ([18c69e6](https://github.com/btnalit/NextTime-AI/commit/18c69e6f45e67b1a461e13d625ddb50e39c7e776))
* **web:** choose a proposed Worker's gates before applying an admin proposal (AA5f-2) ([#969](https://github.com/btnalit/NextTime-AI/issues/969)) ([8780d6b](https://github.com/btnalit/NextTime-AI/commit/8780d6b4d701e0d91680ba0772c92cf2e0e48b2c))
* **web:** pack source label, extra packs on the platform, export an admin proposal as a pack (S11 AA5d-3) ([#977](https://github.com/btnalit/NextTime-AI/issues/977)) ([4a93d34](https://github.com/btnalit/NextTime-AI/commit/4a93d342d620f77a5b9f49d959a1258548fa96ed))


### Bug Fixes

* **kernel:** offer execute tools only to a Handle that can request actions ([#989](https://github.com/btnalit/NextTime-AI/issues/989)) ([4ec8cd9](https://github.com/btnalit/NextTime-AI/commit/4ec8cd9ab27b765d44c58505ef07879d6b534aa9))

## [0.62.0](https://github.com/btnalit/NextTime-AI/compare/v0.61.0...v0.62.0) (2026-11-05)


### Features

* **admin-agent:** admin agent chats, targets, status and stop in the kernel (S11 AA4c-1) ([#937](https://github.com/btnalit/NextTime-AI/issues/937)) ([1bd1754](https://github.com/btnalit/NextTime-AI/commit/1bd17542781d10088ae43cc4a15416a2394a2bcf))
* **admin-agent:** agent observations record their session; rollback preview names workspaces (S11 AA4-0) ([#933](https://github.com/btnalit/NextTime-AI/issues/933)) ([5afa987](https://github.com/btnalit/NextTime-AI/commit/5afa9875c132997581d3aa8d7cc610743ce4115e))
* **admin-agent:** new installs start with the admin agent switched on ([#957](https://github.com/btnalit/NextTime-AI/issues/957)) ([0ac9e0e](https://github.com/btnalit/NextTime-AI/commit/0ac9e0e0312fcf8bc27bcfcd13c97e89eb211635))
* **admin-agent:** run admin agent turns in their own container (S11 AA4c-2) ([#941](https://github.com/btnalit/NextTime-AI/issues/941)) ([e2a9e1a](https://github.com/btnalit/NextTime-AI/commit/e2a9e1a142571f094d055f8b898b24f8cefefd14))
* **console:** admin proposal handoffs — owner count badge, chat proposal link, trial return, targets deep links (S11 AA4e) ([#947](https://github.com/btnalit/NextTime-AI/issues/947)) ([d73af4d](https://github.com/btnalit/NextTime-AI/commit/d73af4da8e399edfe04417412827351d5e20e904))
* **console:** admin proposal rows show the platform part apart, with a filter for the ones awaiting you (legacy 619) ([#951](https://github.com/btnalit/NextTime-AI/issues/951)) ([7ecb8bc](https://github.com/btnalit/NextTime-AI/commit/7ecb8bcabde4e91d2f7792369b3fa4a5a4a3b05b))
* **console:** platform administrators review admin proposals on the platform (S11 AA4b) ([#936](https://github.com/btnalit/NextTime-AI/issues/936)) ([5de733e](https://github.com/btnalit/NextTime-AI/commit/5de733ed08a4ce1cb5efc89e3b5728bed07f39d3))
* **console:** platform administrators run their admin agent from the console (S11 AA4c-3) ([#943](https://github.com/btnalit/NextTime-AI/issues/943)) ([608f460](https://github.com/btnalit/NextTime-AI/commit/608f46081bcf4ea348c710dba12eeef82d2442a8))
* **kernel:** admin agent trial runs — request_connection and invoke_worker in its trial workspace (AA5a-1) ([#954](https://github.com/btnalit/NextTime-AI/issues/954)) ([4b07111](https://github.com/btnalit/NextTime-AI/commit/4b071114fd88a65e89e668253e85a488c76513f5))
* **kernel:** close a target to an admin agent after repeated rejections (AA5a-2) ([#956](https://github.com/btnalit/NextTime-AI/issues/956)) ([2c7ab3c](https://github.com/btnalit/NextTime-AI/commit/2c7ab3c4593f13a27f5a85c83577455ee7f40dc4))
* **web:** admin chat links to the Task and to completing a connection; trial exception copy (AA5b) ([#961](https://github.com/btnalit/NextTime-AI/issues/961)) ([91862e2](https://github.com/btnalit/NextTime-AI/commit/91862e28b26aa915de088caf3296afe66fc115b8))


### Bug Fixes

* **kernel:** verify an applied admin proposal by probing the gates it runs through (legacy 630) ([#966](https://github.com/btnalit/NextTime-AI/issues/966)) ([846b7d0](https://github.com/btnalit/NextTime-AI/commit/846b7d0fe8943391e3614df627819a3871214772))
* **web:** mark refused calls in the audit streams (legacy 628) ([#964](https://github.com/btnalit/NextTime-AI/issues/964)) ([4297b34](https://github.com/btnalit/NextTime-AI/commit/4297b349cfc7f173c43a8e00b39f9db29e7224c2))

## [0.61.0](https://github.com/btnalit/NextTime-AI/compare/v0.60.0...v0.61.0) (2026-11-02)


### Features

* **admin-agent:** admin proposals an admin agent makes, reads back and withdraws (S11 AA3b-1) ([#916](https://github.com/btnalit/NextTime-AI/issues/916)) ([36666f8](https://github.com/btnalit/NextTime-AI/commit/36666f8e2220f16ba42dd264ecc957261512f2bd))
* **admin-agent:** owners preview, apply, reject and roll back admin proposal segments (S11 AA3b-2) ([#920](https://github.com/btnalit/NextTime-AI/issues/920)) ([ee71a62](https://github.com/btnalit/NextTime-AI/commit/ee71a6249a41e21e9763fe6ae2e178f38e021ae4))
* **admin-agent:** platform segment of admin proposals (S11 AA3c-1) ([#921](https://github.com/btnalit/NextTime-AI/issues/921)) ([305e6ad](https://github.com/btnalit/NextTime-AI/commit/305e6ad2937082ed34863c59d43e1ca08249f754))
* **admin-agent:** workspace parts of an admin proposal hold to its platform part (S11 AA3c-2) ([#923](https://github.com/btnalit/NextTime-AI/issues/923)) ([65ab5f7](https://github.com/btnalit/NextTime-AI/commit/65ab5f750f3962cb22042b56bbfa5b6070a51603))
* **console:** mark trial workspaces in memberships (legacy 596) ([#924](https://github.com/btnalit/NextTime-AI/issues/924)) ([375d247](https://github.com/btnalit/NextTime-AI/commit/375d2471a68d6c4ec68469fa25d93f075e00f029))
* **console:** owner reviews admin proposals in the catalog (S11 AA4a) ([#929](https://github.com/btnalit/NextTime-AI/issues/929)) ([a69027d](https://github.com/btnalit/NextTime-AI/commit/a69027db07fd644a80944b8eacd0173e57f92079))
* **console:** show who wrote a draft on review pages (legacy 597) ([#927](https://github.com/btnalit/NextTime-AI/issues/927)) ([d0b622b](https://github.com/btnalit/NextTime-AI/commit/d0b622b5127325bd67d9d7a34693c862c08e1192))
* **kernel:** admin trial workspaces, I-A6 and draft origin (S11 AA3a) ([#914](https://github.com/btnalit/NextTime-AI/issues/914)) ([fd90b8e](https://github.com/btnalit/NextTime-AI/commit/fd90b8e2c80c3538a6d8169fad1911b6efd749d7))

## [0.60.0](https://github.com/btnalit/NextTime-AI/compare/v0.59.0...v0.60.0) (2026-11-01)


### Features

* **kernel:** admin agent reads platform runtime, updates and invariant checks (S11 AA2b) ([#903](https://github.com/btnalit/NextTime-AI/issues/903)) ([a301144](https://github.com/btnalit/NextTime-AI/commit/a301144d89050678b94f2f38472cfa781d2478a0))


### Bug Fixes

* a run whose every model call was refused for the workspace budget fails model_refused (legacy 589) ([#910](https://github.com/btnalit/NextTime-AI/issues/910)) ([976469a](https://github.com/btnalit/NextTime-AI/commit/976469ae14c60a446c789992f2b617bb4fe5510d))

## [0.59.0](https://github.com/btnalit/NextTime-AI/compare/v0.58.0...v0.59.0) (2026-11-01)


### Features

* **kernel:** admin agent identity, ceiling and per-call authority (S11 AA1) ([#897](https://github.com/btnalit/NextTime-AI/issues/897)) ([c51352b](https://github.com/btnalit/NextTime-AI/commit/c51352b61204399bc34aa128388926ff6c0dc26b))
* **kernel:** admin agent reads platform gates, connectors and recent changes (S11 AA2a) ([#900](https://github.com/btnalit/NextTime-AI/issues/900)) ([2bf46f7](https://github.com/btnalit/NextTime-AI/commit/2bf46f74c0c91cb208f7b98bc23965b48d0781ca))

## [0.58.0](https://github.com/btnalit/NextTime-AI/compare/v0.57.0...v0.58.0) (2026-11-01)


### Features

* **goal:** WorkerSpec against its definition, admission verdict and field-level revision diff (S11 GO15a) ([#888](https://github.com/btnalit/NextTime-AI/issues/888)) ([4fbd852](https://github.com/btnalit/NextTime-AI/commit/4fbd85220fb9ac8b87b221844328d7ee68d9b133))
* **web:** edit a step's WorkerSpec in the plan editor (S11 GO15b) ([#889](https://github.com/btnalit/NextTime-AI/issues/889)) ([04ad970](https://github.com/btnalit/NextTime-AI/commit/04ad970578d678a8ff7951304ed08a0570852800))


### Bug Fixes

* **goal:** read no goal acceptance and an empty one as the same in revision class (legacy 581) ([#890](https://github.com/btnalit/NextTime-AI/issues/890)) ([78cae45](https://github.com/btnalit/NextTime-AI/commit/78cae4554944fcb94b231c83cd821c0cfd3a3dcc))

## [0.57.0](https://github.com/btnalit/NextTime-AI/compare/v0.56.0...v0.57.0) (2026-11-01)


### Features

* **goal:** a step reads the files an earlier step left (S11 GO14) ([#884](https://github.com/btnalit/NextTime-AI/issues/884)) ([a10d716](https://github.com/btnalit/NextTime-AI/commit/a10d716025fb687872a2297254ba61b100e8ce5e))

## [0.56.0](https://github.com/btnalit/NextTime-AI/compare/v0.55.0...v0.56.0) (2026-11-01)


### Features

* **goal:** Worker contracts and what find_workers says about a Worker (S11 GO13) ([#880](https://github.com/btnalit/NextTime-AI/issues/880)) ([4258441](https://github.com/btnalit/NextTime-AI/commit/4258441c00036cbff02ed109b5cc8545c498ddce))
* **governance:** order a gate's queue by target resource (S11 GO12) ([#876](https://github.com/btnalit/NextTime-AI/issues/876)) ([4de22d8](https://github.com/btnalit/NextTime-AI/commit/4de22d81378773f5b3d9fad03f273cbc92255630))


### Bug Fixes

* **governance:** never start two conflicting requests of one gate together (legacy 565) ([#881](https://github.com/btnalit/NextTime-AI/issues/881)) ([a5cb0a2](https://github.com/btnalit/NextTime-AI/commit/a5cb0a22ee0468a98275cbf67bdbaa70ee36ae78))

## [0.55.0](https://github.com/btnalit/NextTime-AI/compare/v0.54.0...v0.55.0) (2026-11-01)


### Features

* **goal:** no-progress breaker, planning rounds against the revision budget, planner usage (S11 GO10) ([#870](https://github.com/btnalit/NextTime-AI/issues/870)) ([2cef7c6](https://github.com/btnalit/NextTime-AI/commit/2cef7c62d9fc367f9098ce5df71338cda102a93f))
* **goal:** planner proposes a revision when the goal's acceptance did not pass (S11 GO10b) ([#872](https://github.com/btnalit/NextTime-AI/issues/872)) ([0f3eaf3](https://github.com/btnalit/NextTime-AI/commit/0f3eaf3c34be76f7d325d6a6a6eed3c742a5f34c))

## [0.54.0](https://github.com/btnalit/NextTime-AI/compare/v0.53.0...v0.54.0) (2026-11-01)


### Features

* **goal:** goal planner proposes a revision when a step fails for the requester (S11 GO9a) ([#864](https://github.com/btnalit/NextTime-AI/issues/864)) ([3ef3ae5](https://github.com/btnalit/NextTime-AI/commit/3ef3ae54bf5ab4fe65149628b49afdb6aa88c78b))
* **goal:** the platform adopts the planner's minor revisions for the requester (GO9b) ([#866](https://github.com/btnalit/NextTime-AI/issues/866)) ([a1ada5c](https://github.com/btnalit/NextTime-AI/commit/a1ada5c245be970447cfb9a2b8d31bc13b15aa6d))


### Bug Fixes

* **accept:** wait for agent-host to reconnect after the kernel restarts (legacy 545, 548) ([#862](https://github.com/btnalit/NextTime-AI/issues/862)) ([73a1cd5](https://github.com/btnalit/NextTime-AI/commit/73a1cd59dd18600b28fd72541535fb549e8d578e))
* **deps:** floor minimatch at 11.0.1 for pi-coding-agent (GHSA-g3hv-75wg-m249) ([#869](https://github.com/btnalit/NextTime-AI/issues/869)) ([a6263d8](https://github.com/btnalit/NextTime-AI/commit/a6263d81c9fe78c6f31a85c877af8a03c016fccc))
* **goal:** hold retries to allowed models and name steps pinned to unpublished versions (legacy 543, 544) ([#857](https://github.com/btnalit/NextTime-AI/issues/857)) ([0dcc347](https://github.com/btnalit/NextTime-AI/commit/0dcc34701f8fb036b7f00fc762e5634a35c9f45d))

## [0.53.0](https://github.com/btnalit/NextTime-AI/compare/v0.52.0...v0.53.0) (2026-10-31)


### Features

* **goal:** approve one trial of a step's draft Skills (S11 GO8b) ([#855](https://github.com/btnalit/NextTime-AI/issues/855)) ([fae85cb](https://github.com/btnalit/NextTime-AI/commit/fae85cb5f7c8888926e34aa3f7c5f3fdc67ed5ee))
* **goal:** compose a step's Worker from a WorkerSpec and admit it (S11 GO8a) ([#853](https://github.com/btnalit/NextTime-AI/issues/853)) ([0f77552](https://github.com/btnalit/NextTime-AI/commit/0f7755204ec0c375728654fb19727fa3941b2521))


### Bug Fixes

* **kernel:** refuse publishing a WorkerDefinition that names what is not there (legacy 302) ([#848](https://github.com/btnalit/NextTime-AI/issues/848)) ([4e5ec7c](https://github.com/btnalit/NextTime-AI/commit/4e5ec7cd924443361eaf91b0b9fc99dc3cfbb689))

## [0.52.0](https://github.com/btnalit/NextTime-AI/compare/v0.51.0...v0.52.0) (2026-10-31)


### Features

* **eval,web:** pause agents that keep provoking the evaluation seal (legacy 514) ([#838](https://github.com/btnalit/NextTime-AI/issues/838)) ([4db80d5](https://github.com/btnalit/NextTime-AI/commit/4db80d5c6568ee2b702095648871a821389c223f))
* **eval:** name the evaluation evidence on publish and acknowledge each failure (S10 E3-3a) ([#842](https://github.com/btnalit/NextTime-AI/issues/842)) ([50f9be5](https://github.com/btnalit/NextTime-AI/commit/50f9be5fd310f811b8999b549e2b743707915a49))
* **eval:** record the graph summary of a draft evaluation and tell the proposer's agent its dev verdict (S10 E3-3b) ([#845](https://github.com/btnalit/NextTime-AI/issues/845)) ([6e3b0d9](https://github.com/btnalit/NextTime-AI/commit/6e3b0d92fa961c3f03bdb69d73f75b995f8e05f6))

## [0.51.0](https://github.com/btnalit/NextTime-AI/compare/v0.50.0...v0.51.0) (2026-10-30)


### Features

* **eval,web:** evaluate a Skill draft through regression, mechanism and confirm stages (S10 E3-2b) ([#833](https://github.com/btnalit/NextTime-AI/issues/833)) ([2b4d285](https://github.com/btnalit/NextTime-AI/commit/2b4d285310b96325fa2e4d37b766e37b9d5ea534))
* **kernel,shared,web:** try an evaluation case once against its fixtures (S10 E3-2a) ([#822](https://github.com/btnalit/NextTime-AI/issues/822)) ([91db629](https://github.com/btnalit/NextTime-AI/commit/91db6298664bf025b35a1c4acc2d9e194959f0db))


### Bug Fixes

* **deps:** migrate to zod 4 and cap capability params at 128 Ki values ([#829](https://github.com/btnalit/NextTime-AI/issues/829)) ([15a8b9a](https://github.com/btnalit/NextTime-AI/commit/15a8b9a5e28589c6b301f7c04b501a1b6c49542c))

## [0.50.0](https://github.com/btnalit/NextTime-AI/compare/v0.49.0...v0.50.0) (2026-10-30)


### Features

* bind publish and "always allow" to the reviewed version (legacy 300 / 301 / 218) ([#592](https://github.com/btnalit/NextTime-AI/issues/592)) ([085c93a](https://github.com/btnalit/NextTime-AI/commit/085c93a7568131950241f3563b2ca96c09781aa9))
* **console:** label task failures, filter history by failure kind, fold long reasons, hide always-refused controls ([#614](https://github.com/btnalit/NextTime-AI/issues/614)) ([47f6e27](https://github.com/btnalit/NextTime-AI/commit/47f6e27b2fe12f43b3d4db635ffc74d04cd3fb6e))
* **console:** say before confirming or approving that a member has not connected their account (legacy 513) ([#821](https://github.com/btnalit/NextTime-AI/issues/821)) ([8e1c1e7](https://github.com/btnalit/NextTime-AI/commit/8e1c1e7afa90625ac4e142931e4a4a607fa1ba92))
* **console:** show drafts held back for gate-owned params, offer their rewrite, and flag instances no workspace can see ([#567](https://github.com/btnalit/NextTime-AI/issues/567)) ([3da2701](https://github.com/btnalit/NextTime-AI/commit/3da27011104736d0dcdc6807a3224ceea099c132))
* **egress:** deny-all egress source for evaluation Task runs (S10 E3-2-0) ([#818](https://github.com/btnalit/NextTime-AI/issues/818)) ([29b5fcb](https://github.com/btnalit/NextTime-AI/commit/29b5fcbfb872682d0e19586d1b9546f006698b6d))
* explain withdrawn requests and show why a request failed (legacy 328, 329) ([#609](https://github.com/btnalit/NextTime-AI/issues/609)) ([11e27b4](https://github.com/btnalit/NextTime-AI/commit/11e27b47c6a4394d3e94c7e3be395abf81bd5db1))
* gate-host instances join a connector named after their system (P1) ([#644](https://github.com/btnalit/NextTime-AI/issues/644)) ([bbcaa08](https://github.com/btnalit/NextTime-AI/commit/bbcaa08c9c0b9cb822b8031a7566fe9f4a6d8123))
* **gates:** connector presets, starting with RAGFlow as a gate-host instance (S11 P1-F1) ([#715](https://github.com/btnalit/NextTime-AI/issues/715)) ([2d3eb03](https://github.com/btnalit/NextTime-AI/commit/2d3eb03808222c5f32d5336eae02ab006a136c38))
* **gates:** one landing path for gates, with a platform cut-off for self connections (P0b) ([#620](https://github.com/btnalit/NextTime-AI/issues/620)) ([a2c5a4e](https://github.com/btnalit/NextTime-AI/commit/a2c5a4ef3340b4c903b281507a4de5a00a241289))
* **gateway:** re-sync a self-connected gate from its own description (legacy 214) ([#612](https://github.com/btnalit/NextTime-AI/issues/612)) ([9a109eb](https://github.com/btnalit/NextTime-AI/commit/9a109eb4fde1670e614c27ac09941de4c8261ba1))
* **goal:** generate a goal plan from a published procedure (S11 GO5d-2) ([#722](https://github.com/btnalit/NextTime-AI/issues/722)) ([9d9aafc](https://github.com/btnalit/NextTime-AI/commit/9d9aafcfc4f41f73c7b50f60bc1f20b1b32001c4))
* **goal:** step output contracts, input bindings and one automatic rework (S11 GO5d-1) ([#716](https://github.com/btnalit/NextTime-AI/issues/716)) ([16b9b48](https://github.com/btnalit/NextTime-AI/commit/16b9b480864d3abd58849d04e282dc2086f98cea))
* **governance:** rank every Operation governance field with the change-plan classifier ([#710](https://github.com/btnalit/NextTime-AI/issues/710)) ([38ba2db](https://github.com/btnalit/NextTime-AI/commit/38ba2dbccaa4610481ab3de9652c223493d4685d))
* **kernel,shared,web:** a person confirms the answers that mean "not there" when publishing (S11 gate-confirmed absence B-a) ([#757](https://github.com/btnalit/NextTime-AI/issues/757)) ([3086f49](https://github.com/btnalit/NextTime-AI/commit/3086f49d42315a0b532ff2c7fc99c4d5000b4655))
* **kernel,shared,web:** a rejected draft's reason reaches its proposer; an unseen Worker family reads as not found (legacies 491, 492) ([#792](https://github.com/btnalit/NextTime-AI/issues/792)) ([14e0031](https://github.com/btnalit/NextTime-AI/commit/14e003129a40a9b13ced8f3c7f906cf410a0f2f0))
* **kernel,shared,web:** a removal can be reconciled by the gate saying the thing is gone, once the platform saw it there first (S11 gate-confirmed absence reconcile; legacy 507) ([#799](https://github.com/btnalit/NextTime-AI/issues/799)) ([661cbfd](https://github.com/btnalit/NextTime-AI/commit/661cbfd5e7a0584c94785587695bee3a053bc1ec))
* **kernel,shared,web:** a Task can fix the gates its Workers observe through (S11 GO11) ([#796](https://github.com/btnalit/NextTime-AI/issues/796)) ([7368b25](https://github.com/btnalit/NextTime-AI/commit/7368b25ca42a872ddce865cf53a364a451a019a7))
* **kernel,shared,web:** an absence check passes only after the platform saw the thing there before the goal's work (S11 gate-confirmed absence B-c) ([#786](https://github.com/btnalit/NextTime-AI/issues/786)) ([ecbf656](https://github.com/btnalit/NextTime-AI/commit/ecbf65667ced3a75fdc1cf7871dc0a03e39e0a3e))
* **kernel,shared,web:** an acceptance check met by the gate confirming something is gone (S11 gate-confirmed absence B-b) ([#780](https://github.com/btnalit/NextTime-AI/issues/780)) ([1d804c8](https://github.com/btnalit/NextTime-AI/commit/1d804c879483fc4d3f0a8d934c8ba01a93883454))
* **kernel,shared,web:** an evaluation suite holds cases written in the console (S10 E3-1b) ([#810](https://github.com/btnalit/NextTime-AI/issues/810)) ([eb4dd1c](https://github.com/btnalit/NextTime-AI/commit/eb4dd1c33e3017a5f1e3fa78e2d1f39bc8c76e30))
* **kernel,shared,web:** an evaluation suite pins a Worker version and freezes its gates (S10 E3-1a) ([#802](https://github.com/btnalit/NextTime-AI/issues/802)) ([6a1790c](https://github.com/btnalit/NextTime-AI/commit/6a1790c75a1c58a824048abe361d30c7ce04d2b5))
* **kernel,shared,web:** Procedure usage per version and a find_procedures outcome hint (S11 W1a E2-2) ([#784](https://github.com/btnalit/NextTime-AI/issues/784)) ([45d2319](https://github.com/btnalit/NextTime-AI/commit/45d23197fe4a414726085aa2d38630d346df51a4))
* **kernel,shared,web:** Skill usage per version, counted when read (S11 W1a E2-1) ([#781](https://github.com/btnalit/NextTime-AI/issues/781)) ([d9688a6](https://github.com/btnalit/NextTime-AI/commit/d9688a67bd94eb06dde6bf94fdc64df19839fe68))
* **kernel,web:** a goal made from a Procedure keeps its start parameters; binding checks name a missing step first (legacy 454/455) ([#745](https://github.com/btnalit/NextTime-AI/issues/745)) ([59f30cd](https://github.com/btnalit/NextTime-AI/commit/59f30cd3ce4122222fce1ff03bbeebf49b679954))
* **kernel,web:** a goal's milestones in the chat it was proposed from (S11 GO5e-2) ([#737](https://github.com/btnalit/NextTime-AI/issues/737)) ([4d533ab](https://github.com/btnalit/NextTime-AI/commit/4d533aba10ab2c20fd6cf2db2c5fb1a27593a1e3))
* **kernel,web:** bring an existing workspace's entry definition up to the platform template (legacy 145) ([#747](https://github.com/btnalit/NextTime-AI/issues/747)) ([a9d2e83](https://github.com/btnalit/NextTime-AI/commit/a9d2e834f3d8668c96219b61c1506f42e01752cb))
* **kernel,web:** let the entry agent propose a goal for its person (S11 GO5c) ([#704](https://github.com/btnalit/NextTime-AI/issues/704)) ([d9dde0a](https://github.com/btnalit/NextTime-AI/commit/d9dde0a2c0d62c19f1494b0a607e7c9bca78ec04))
* **kernel,web:** withhold evaluation content from agents (S10 E3-1c) ([#813](https://github.com/btnalit/NextTime-AI/issues/813)) ([d2b848a](https://github.com/btnalit/NextTime-AI/commit/d2b848ab0c30b891695f7564437e7d5af7962170))
* **kernel,web:** 安装记录核验、能力包要用到的系统与 Operation 改动项（S11 P1-E1） ([#690](https://github.com/btnalit/NextTime-AI/issues/690)) ([f466cf4](https://github.com/btnalit/NextTime-AI/commit/f466cf4e6cfdba2fff70b0e8540181d42baba9ee))
* **kernel,web:** 撤销一条模块安装记录，能力目录新增「安装历史」（S11 P1-B） ([#663](https://github.com/btnalit/NextTime-AI/issues/663)) ([0e0e90d](https://github.com/btnalit/NextTime-AI/commit/0e0e90dc331f4b3c09e1d0fe2928ef44369ced79))
* **kernel,web:** 能力包（Pack Contract v1）与安装审阅（S11 P1-C） ([#668](https://github.com/btnalit/NextTime-AI/issues/668)) ([a103055](https://github.com/btnalit/NextTime-AI/commit/a10305547ecd7be825df369e171dca4cfc8437e0))
* **kernel,web:** 能力包可带 Skill 与 Worker，首个 ops-base 包（S11 P1-D） ([#679](https://github.com/btnalit/NextTime-AI/issues/679)) ([2167026](https://github.com/btnalit/NextTime-AI/commit/2167026ff674cf891f9d440dd3afe42fc1159968))
* **kernel,worker-supervisor,web:** record what each WorkerRun ran with (S11 W1a) ([#730](https://github.com/btnalit/NextTime-AI/issues/730)) ([aa55f45](https://github.com/btnalit/NextTime-AI/commit/aa55f458726989b16efc67115095bb9509add30a))
* **kernel:** add a person's goal operations (S11 GO5b) ([#685](https://github.com/btnalit/NextTime-AI/issues/685)) ([4dd3f25](https://github.com/btnalit/NextTime-AI/commit/4dd3f2555e3994ddd20f45f26f02cfce9ae4bc4f))
* **kernel:** add the goal reads and their wire contract (S11 GO5a) ([#680](https://github.com/btnalit/NextTime-AI/issues/680)) ([f6a8deb](https://github.com/btnalit/NextTime-AI/commit/f6a8deb6328b4657a90797209c007269785d29df))
* **kernel:** advance goal runs deterministically, step by step (S11 GO2) ([#619](https://github.com/btnalit/NextTime-AI/issues/619)) ([bf933cf](https://github.com/btnalit/NextTime-AI/commit/bf933cfe0c036d08afe888fd6760e9deab934019))
* **kernel:** ChangePlan core — workspace segments with ontology items (P1-A) ([#650](https://github.com/btnalit/NextTime-AI/issues/650)) ([788eb42](https://github.com/btnalit/NextTime-AI/commit/788eb4286e280fee7d3b3bc2bdbf2ded42dc3632))
* **kernel:** judge acceptance checks on a Fact of the graph (S11 GO4c) ([#674](https://github.com/btnalit/NextTime-AI/issues/674)) ([d22c19a](https://github.com/btnalit/NextTime-AI/commit/d22c19ae8edd997ea2a9d8341196e711c3d54143))
* **kernel:** record goal runs, plan revisions and step runs, with their invariant checks (S11 GO1) ([#607](https://github.com/btnalit/NextTime-AI/issues/607)) ([726f769](https://github.com/btnalit/NextTime-AI/commit/726f769a94c71254ddce714678117e21c7e067d5))
* **kernel:** revise a paused goal run, owner holds and advance-failure pause (S11 GO3b) ([#633](https://github.com/btnalit/NextTime-AI/issues/633)) ([088611e](https://github.com/btnalit/NextTime-AI/commit/088611e0e00ad06ea50b993eaf28a08816ed44ba))
* **kernel:** split gate-call network failures into not sent and in doubt (legacy 287) ([#586](https://github.com/btnalit/NextTime-AI/issues/586)) ([b19d0c2](https://github.com/btnalit/NextTime-AI/commit/b19d0c262932b2b79f21c037b767035efd58d95a))
* **kernel:** step-scope action identity and a person's reconcile of outcome-unknown actions (S11 GO3c) ([#642](https://github.com/btnalit/NextTime-AI/issues/642)) ([7e14195](https://github.com/btnalit/NextTime-AI/commit/7e141953ee4ec61b884529ece6dce114e1b9af6b))
* **kernel:** stop a goal run — pause, resume, cancel with withdrawals and the I-G9 entry check (S11 GO3a) ([#626](https://github.com/btnalit/NextTime-AI/issues/626)) ([37ae610](https://github.com/btnalit/NextTime-AI/commit/37ae610f18ff62a4b19ff505156eab19f73ed054))
* **kernel:** the platform's reconcile check of an outcome-unknown goal step action (S11 GO3d) ([#649](https://github.com/btnalit/NextTime-AI/issues/649)) ([bb52bc9](https://github.com/btnalit/NextTime-AI/commit/bb52bc96b0421dda27a8d308f690c22a4d6bef72))
* **kernel:** verify a goal run against its acceptance checks before it is achieved (S11 GO4a) ([#664](https://github.com/btnalit/NextTime-AI/issues/664)) ([c348b2e](https://github.com/btnalit/NextTime-AI/commit/c348b2e6a6f1fbc2dccd327f91f5c64c28aeea5b))
* **kernel:** verify a step's own acceptance checks before it succeeds (S11 GO4b) ([#670](https://github.com/btnalit/NextTime-AI/issues/670)) ([a8910e7](https://github.com/btnalit/NextTime-AI/commit/a8910e7b3a4f3396dc87270dae4c4ab1697c01bf))
* **kernel:** withdraw ActionRequests and record a structured failure kind (S11 GO1) ([#601](https://github.com/btnalit/NextTime-AI/issues/601)) ([47a88b8](https://github.com/btnalit/NextTime-AI/commit/47a88b83b7eaa6a13125393cd260645d853fbf72))
* **operations:** discard Operation drafts as draft → discarded; console fixes 294–297 ([#583](https://github.com/btnalit/NextTime-AI/issues/583)) ([6dfb6b3](https://github.com/btnalit/NextTime-AI/commit/6dfb6b36a01e6e883ed1158e54c2ba46b065f851))
* **packs:** knowledge pack v1 and pack dependencies (S11 P1-F2) ([#721](https://github.com/btnalit/NextTime-AI/issues/721)) ([6760198](https://github.com/btnalit/NextTime-AI/commit/6760198a36b3fef960ed2bb4baecfbfbcce4b618))
* **packs:** 包里的 Worker 按系统类型绑定工作区的门（S11 P1-E2a，遗留 418 / 425） ([#705](https://github.com/btnalit/NextTime-AI/issues/705)) ([7c4c562](https://github.com/btnalit/NextTime-AI/commit/7c4c5620ebfe9bdab29fd6ce4fe1d24938d10779))
* **platform-extension,kernel:** let the entry agent propose goals in conversation (S11 GO5e-1) ([#728](https://github.com/btnalit/NextTime-AI/issues/728)) ([5b4b7aa](https://github.com/btnalit/NextTime-AI/commit/5b4b7aa28270b05ee2d20b647a8e40e96ba3dce1))
* **runtime:** pi 只加载平台点名的资源（白名单启动，遗留 422） ([#698](https://github.com/btnalit/NextTime-AI/issues/698)) ([a3557f1](https://github.com/btnalit/NextTime-AI/commit/a3557f1e1005fd7d24bef70664c8f8242a62fe7f))
* **shared,gatekeeper-base,kernel,web:** a gate confirms "not there" only for an answer the Operation declares (S11 gate-confirmed absence A) ([#753](https://github.com/btnalit/NextTime-AI/issues/753)) ([12a256c](https://github.com/btnalit/NextTime-AI/commit/12a256c0e97c3864eb09c569e15f9f300ff9afd5))
* **shared,kernel,web:** an owner or the in-use version's proposer can reject a pending Skill or Procedure draft (S11 W1a E2-0b) ([#772](https://github.com/btnalit/NextTime-AI/issues/772)) ([0f3e6d2](https://github.com/btnalit/NextTime-AI/commit/0f3e6d2a1fcdb7982172a69d3732cd7598ef30f1))
* **shared,kernel,web:** edit a published Skill or Procedure as the next version of its family (S11 W1a E2-0, legacy 48 ②) ([#764](https://github.com/btnalit/NextTime-AI/issues/764)) ([1317f47](https://github.com/btnalit/NextTime-AI/commit/1317f47db1530f7b1485347716b1d695b71fda44))
* **web:** build the Fact a check judges from the ontology and the graph ([#746](https://github.com/btnalit/NextTime-AI/issues/746)) ([4a76699](https://github.com/btnalit/NextTime-AI/commit/4a766990a72794dc5514b57bca1036eb54ecebdd))
* **web:** build what an observed result must satisfy as conditions in the Procedure editor ([#743](https://github.com/btnalit/NextTime-AI/issues/743)) ([3ed8278](https://github.com/btnalit/NextTime-AI/commit/3ed82788b0c9dd171c45ee05d1e859aa235f8082))
* **web:** edit a Procedure's plan-template fields in the editor form ([#738](https://github.com/btnalit/NextTime-AI/issues/738)) ([aa8f896](https://github.com/btnalit/NextTime-AI/commit/aa8f896e0e4db2cf9460a030cfcec6f3ba21aa4b))
* **web:** flag deployed operations classified otherwise than the platform's manifest ([#733](https://github.com/btnalit/NextTime-AI/issues/733)) ([a36d78f](https://github.com/btnalit/NextTime-AI/commit/a36d78fcb9943431883c5b1400e311b79b505205))
* **web:** plan editor for revise_goal on the goal page ([#702](https://github.com/btnalit/NextTime-AI/issues/702)) ([0013ffd](https://github.com/btnalit/NextTime-AI/commit/0013ffd9ba28cc6ee5959653760549bd581586d6))
* **web:** show a goal's start parameters and which Procedure steps its requester confirmation came from (legacy 454) ([#751](https://github.com/btnalit/NextTime-AI/issues/751)) ([84969a4](https://github.com/btnalit/NextTime-AI/commit/84969a47ffbf822451754f7966819658a6bce4fd))
* **web:** show what a revision says the requester cannot start ([#713](https://github.com/btnalit/NextTime-AI/issues/713)) ([3b759de](https://github.com/btnalit/NextTime-AI/commit/3b759de826de23552cac801c4827ba7254979af7))
* **web:** 目标列表页与目标详情页（只读，S11 GO6） ([#683](https://github.com/btnalit/NextTime-AI/issues/683)) ([f401289](https://github.com/btnalit/NextTime-AI/commit/f401289c802f60b89041f3ce53aad7494a55398b))
* **web:** 目标操作栏与确认卡片（S11 GO6 操作部分） ([#697](https://github.com/btnalit/NextTime-AI/issues/697)) ([8472942](https://github.com/btnalit/NextTime-AI/commit/84729428040147bd88aeb443270499c25a6a83fb))


### Bug Fixes

* **console:** Chinese titles for uncovered error codes, one term per audit resource, purge and sync-confirm copy ([#622](https://github.com/btnalit/NextTime-AI/issues/622)) ([bdc6a8d](https://github.com/btnalit/NextTime-AI/commit/bdc6a8d644d036225d4635a3cfb008eed3c8405c))
* **console:** close legacy 271–275 (gate health drawer, held-draft reasons, same-name gates, held revisions, per-workspace badge) ([#573](https://github.com/btnalit/NextTime-AI/issues/573)) ([a123475](https://github.com/btnalit/NextTime-AI/commit/a123475d670d6f60e5ddda2463d854904b60a27a))
* **console:** close legacy 276, 277, 279, 280, 281 (no false "calls resume" for gate-held revisions, proposal vs gone, rewrite that stays held, one preview read, versions on repeated rows) ([#577](https://github.com/btnalit/NextTime-AI/issues/577)) ([8d7ee76](https://github.com/btnalit/NextTime-AI/commit/8d7ee764d5c48d14d419e5966a2fc1fbe89855aa))
* **console:** close legacy 283, 284, 285, 286 (review [#501](https://github.com/btnalit/NextTime-AI/issues/501) and UX P3s on [#577](https://github.com/btnalit/NextTime-AI/issues/577)) ([#579](https://github.com/btnalit/NextTime-AI/issues/579)) ([202738d](https://github.com/btnalit/NextTime-AI/commit/202738daf0bdc9ea7244f57f40f4db503ef67b9a))
* **console:** one-click removal of an unstorable character, one term per concept, reserved-name hint, chat header at phone width ([#628](https://github.com/btnalit/NextTime-AI/issues/628)) ([25bfdfe](https://github.com/btnalit/NextTime-AI/commit/25bfdfec1b407fbbf33603ce27ba001592a813d3))
* **console:** platform instances become cards at phone width; find-in-list moves focus to the card ([#636](https://github.com/btnalit/NextTime-AI/issues/636)) ([f1ccca7](https://github.com/btnalit/NextTime-AI/commit/f1ccca77e49dddaaa04a3f9bf6805da363e1afb4))
* **console:** stop dead-end clicks on held Operations and scope "workspaces can't see it" to workspaces that haven't enabled it ([#571](https://github.com/btnalit/NextTime-AI/issues/571)) ([ee5f5aa](https://github.com/btnalit/NextTime-AI/commit/ee5f5aa4c116d2831e10fbdcb487a3e37144b8d2))
* **console:** system cards keep their width at phone width; null-character note drops the count ([#632](https://github.com/btnalit/NextTime-AI/issues/632)) ([e923b51](https://github.com/btnalit/NextTime-AI/commit/e923b51be7112c5a6003f53bc1daabbe2a1a9932))
* **deps:** bump @modelcontextprotocol/sdk to 1.32.1 and vite to 7.3.7 ([#707](https://github.com/btnalit/NextTime-AI/issues/707)) ([3df38f4](https://github.com/btnalit/NextTime-AI/commit/3df38f455ee84f646ef0d4a5282c46d50c255b86))
* **deps:** bump transitive hono to 4.13.13 ([#719](https://github.com/btnalit/NextTime-AI/issues/719)) ([8cfad75](https://github.com/btnalit/NextTime-AI/commit/8cfad755af1c1d6e57353656d3b7d0290c823fd8))
* **deps:** clear the high audit findings except zod before v0.50.0 ([#827](https://github.com/btnalit/NextTime-AI/issues/827)) ([90949bb](https://github.com/btnalit/NextTime-AI/commit/90949bb928ec0bf7d2c57b1f01385f614ba499f2))
* **gates:** have a person approve every RAGFlow document.parse ([#726](https://github.com/btnalit/NextTime-AI/issues/726)) ([66066e5](https://github.com/btnalit/NextTime-AI/commit/66066e539fb07e98dfb4e1d7ae63402c0c82d71f))
* **governance:** a tie on created_at picks one record every read; a deprecated Operation's sync never shows a revision ([#640](https://github.com/btnalit/NextTime-AI/issues/640)) ([2179c19](https://github.com/btnalit/NextTime-AI/commit/2179c199889b45a0f82d404b741edec7285cea9c))
* **kernel,shared:** observed data can never rewrite a platform meta-ontology Object ([#759](https://github.com/btnalit/NextTime-AI/issues/759)) ([a431d79](https://github.com/btnalit/NextTime-AI/commit/a431d791e47211fbe101457d338f2b4447c2bb4e))
* **kernel,web:** mask suspected credentials in free text on every read ([#691](https://github.com/btnalit/NextTime-AI/issues/691)) ([38fcb0e](https://github.com/btnalit/NextTime-AI/commit/38fcb0e4251b228c7b8ef719fd482f7ecde79cb5))
* **kernel,web:** show a Decision only to whoever may see its subject ([#700](https://github.com/btnalit/NextTime-AI/issues/700)) ([f0f3e38](https://github.com/btnalit/NextTime-AI/commit/f0f3e3864e21a54d06648727c0aef9a999c69299))
* **kernel:** a Procedure's worker step names a worker-kind definition (legacy 486) ([#774](https://github.com/btnalit/NextTime-AI/issues/774)) ([a079a84](https://github.com/btnalit/NextTime-AI/commit/a079a84264805e74bc67e5616b16ac1b7cf9a1d6))
* **kernel:** a published Operation changes only through its governed transitions (legacy 482) ([#765](https://github.com/btnalit/NextTime-AI/issues/765)) ([c7710cb](https://github.com/btnalit/NextTime-AI/commit/c7710cb6c88b9bfb18eed9ffd6bdf1d1b3305ccd))
* **kernel:** apply find_* result limits after filtering, not before (legacy 291) ([#599](https://github.com/btnalit/NextTime-AI/issues/599)) ([62a0208](https://github.com/btnalit/NextTime-AI/commit/62a02087770b9ee9408c0b76183a93d08d1a818d))
* **kernel:** goal acceptance scenarios S4, S7, S9, S10; judge the token budget of every live Task (S11 GO7a-2) ([#811](https://github.com/btnalit/NextTime-AI/issues/811)) ([7f28dc7](https://github.com/btnalit/NextTime-AI/commit/7f28dc72f4cce0817e81635cb2f597d3f67e0b13))
* **kernel:** index the audit trail by resource and show audited reasons one way (legacy 338) ([#615](https://github.com/btnalit/NextTime-AI/issues/615)) ([8a735f7](https://github.com/btnalit/NextTime-AI/commit/8a735f7a0c312e753f4a67ab780df06f35590372))
* **kernel:** limit Task reads on a Handle to its principal's own Tasks ([#688](https://github.com/btnalit/NextTime-AI/issues/688)) ([866a231](https://github.com/btnalit/NextTime-AI/commit/866a23106d0fd344205b67ab44c03158c3a6c65b))
* **kernel:** pause a goal run that can only go on once a person retries a failed step (legacy 393) ([#657](https://github.com/btnalit/NextTime-AI/issues/657)) ([8fabd51](https://github.com/btnalit/NextTime-AI/commit/8fabd513fbf5b19c1f5dcbbf58f7687c4d89433b))
* **kernel:** refuse request_action names the caller cannot see and bound every echoed name (legacy 232) ([#593](https://github.com/btnalit/NextTime-AI/issues/593)) ([a372f7b](https://github.com/btnalit/NextTime-AI/commit/a372f7b3ea4e1fe01880ed406c58097a8a1f17b3))
* **kernel:** scrub pre-186 gate names and match search on what reads show (legacy 384, 387) ([#637](https://github.com/btnalit/NextTime-AI/issues/637)) ([1a476bf](https://github.com/btnalit/NextTime-AI/commit/1a476bf088da5e3e7d2f5c55c313a483056ec277))
* **kernel:** settle U+0000 before every write so no Task is left running (legacy 320) ([#602](https://github.com/btnalit/NextTime-AI/issues/602)) ([4398d6a](https://github.com/btnalit/NextTime-AI/commit/4398d6ae519977b26d27f48de4eb4e9b89e1ec2d))
* refuse U+0000 over WS as unstorable_text and name the field in the console note (legacy 320 follow-up) ([#605](https://github.com/btnalit/NextTime-AI/issues/605)) ([cbb17a5](https://github.com/btnalit/NextTime-AI/commit/cbb17a54fa71dea555d91836c338ac739e667139))
* **web:** ask before a confirm drops a reason or choice the person entered ([#805](https://github.com/btnalit/NextTime-AI/issues/805)) ([620d415](https://github.com/btnalit/NextTime-AI/commit/620d415c7b4d3b24902bb0b7d668562d8594e594))
* **web:** ask before a dialog drops an edited form, and hand focus back to what opened a drawer ([#798](https://github.com/btnalit/NextTime-AI/issues/798)) ([273eb52](https://github.com/btnalit/NextTime-AI/commit/273eb52e0a45beb87cd609ad4559d8a3885e77b8))
* **web:** ask before a drawer drops an edited form, and finish [#791](https://github.com/btnalit/NextTime-AI/issues/791)'s UX notes ([#794](https://github.com/btnalit/NextTime-AI/issues/794)) ([12d2eae](https://github.com/btnalit/NextTime-AI/commit/12d2eae39d46c4c7cfe03473dee5537ae1c9911d))
* **web:** close console legacy 424, 426–428, 430, 431, 436, 442 ([#724](https://github.com/btnalit/NextTime-AI/issues/724)) ([1546565](https://github.com/btnalit/NextTime-AI/commit/15465652408a96f32d42776cff5cc3b449f84495))
* **web:** console legacy batch: risky first publishes confirmed, sole owners explained, integrations tab in URL ([#645](https://github.com/btnalit/NextTime-AI/issues/645)) ([7970866](https://github.com/btnalit/NextTime-AI/commit/7970866a6993d1ebfe3169b5fa327191d20e6d94))
* **web:** console legacy batch: tables as cards on narrow screens, gate-host connector form, single-change confirms ([#651](https://github.com/btnalit/NextTime-AI/issues/651)) ([dc91fc5](https://github.com/btnalit/NextTime-AI/commit/dc91fc53aba9de3ffa5cd5e9f1802d559280a532))
* **web:** console P3 batch — object names in check sentences, expandable diff context, entry definition naming and fields, parameter descriptions (legacy 468, 470, 471, 472, 474) ([#756](https://github.com/btnalit/NextTime-AI/issues/756)) ([a0f64a2](https://github.com/btnalit/NextTime-AI/commit/a0f64a2cdd8be07e35dfc15e5e03d4d136c620ce))
* **web:** keep confirm and drawer action rows in view; worker runs as cards ([#653](https://github.com/btnalit/NextTime-AI/issues/653)) ([b3e400f](https://github.com/btnalit/NextTime-AI/commit/b3e400fbb26c0605f582ffa94ba19a2f087ab1db))
* **web:** keep focus after a catalog draft is published, deprecated or discarded, and size card tables by their own box (legacies 488, 489) ([#776](https://github.com/btnalit/NextTime-AI/issues/776)) ([03a985b](https://github.com/btnalit/NextTime-AI/commit/03a985b98b52f02fc5cfae9f7d1dece2f9ad415f))
* **web:** keep focus on the next control when a form control removes itself ([#740](https://github.com/btnalit/NextTime-AI/issues/740)) ([060bff1](https://github.com/btnalit/NextTime-AI/commit/060bff155f586d0ae3f7236a0646bccb365083d0))
* **web:** keep the detail across the layout breakpoint, focus what a reveal button opens, mark the entry version in use (legacy 479, 480, 481) ([#763](https://github.com/btnalit/NextTime-AI/issues/763)) ([7d9f2c4](https://github.com/btnalit/NextTime-AI/commit/7d9f2c47fdfacfc31575193369dd196a15bcd108))
* **web:** keep the wide layout while an overlay open at the breakpoint crossing is still open (legacy 483) ([#767](https://github.com/btnalit/NextTime-AI/issues/767)) ([ccf1dd8](https://github.com/btnalit/NextTime-AI/commit/ccf1dd8e1815a02b5687c36e2aac3ff2370d44e5))
* **web:** name capabilities and gates where the console showed raw ids ([#718](https://github.com/btnalit/NextTime-AI/issues/718)) ([1412c78](https://github.com/btnalit/NextTime-AI/commit/1412c78440dbe7771d3df3d2b26b5a06a55a84a0))
* **web:** offer only Workers as Procedure steps and name unnamed definitions by kind (legacy 485) ([#770](https://github.com/btnalit/NextTime-AI/issues/770)) ([287bd9f](https://github.com/btnalit/NextTime-AI/commit/287bd9f1a473927132d3675067a08e4b98a7034d))
* **web:** say field hints and errors to screen readers, keep half-filled editors, focus refusals, and stop promising a deprecated version comes back (legacies 497, 498, 500, 501) ([#791](https://github.com/btnalit/NextTime-AI/issues/791)) ([e243147](https://github.com/btnalit/NextTime-AI/commit/e243147ce77c16e46e11f1428e58d1a092bd7d26))
* **web:** say which Procedure step does not resolve and why, and keep a deprecated Operation's detail open (legacy 493) ([#782](https://github.com/btnalit/NextTime-AI/issues/782)) ([a7fd182](https://github.com/btnalit/NextTime-AI/commit/a7fd182f73869e42102b1c7698836843e8818301))
* **web:** typecheck the e2e suite with the package, and fix what it finds (legacy 487) ([#788](https://github.com/btnalit/NextTime-AI/issues/788)) ([ce046e9](https://github.com/btnalit/NextTime-AI/commit/ce046e958d1932f0171d4ac2f03d40a107e35ab2))
* **web:** warn holdout case authors that stock phrases get withheld in real work ([#816](https://github.com/btnalit/NextTime-AI/issues/816)) ([35b6221](https://github.com/btnalit/NextTime-AI/commit/35b6221622f51a817c729706f8835bcacb41db6a))
* **web:** 凭据与确认相关的控制台遗留（410、411、152、174、159、178、247、351） ([#661](https://github.com/btnalit/NextTime-AI/issues/661)) ([671d230](https://github.com/btnalit/NextTime-AI/commit/671d230a2019bde4c124bca1137e8a39d51234ee))
* **web:** 危险确认框默认聚焦取消，正文可滚时提示下面还有内容（遗留 404、405） ([#655](https://github.com/btnalit/NextTime-AI/issues/655)) ([40e36dc](https://github.com/btnalit/NextTime-AI/commit/40e36dcdcf7130d032d801d6cf1b9701d7d993ad))
* **web:** 控制台遗留（153 ③⑧、412、415） ([#677](https://github.com/btnalit/NextTime-AI/issues/677)) ([fbe11d3](https://github.com/btnalit/NextTime-AI/commit/fbe11d366f316e74b6a21551552635ea4188b823))
* **web:** 控制台遗留（164、168、216、224、245、246、266、369） ([#667](https://github.com/btnalit/NextTime-AI/issues/667)) ([2a978da](https://github.com/btnalit/NextTime-AI/commit/2a978da41bf08afcbfe7bc3000119724079ecf95))
* **web:** 选择控件统一为可搜索下拉，补角色守卫漏洞（153、265） ([#672](https://github.com/btnalit/NextTime-AI/issues/672)) ([abce268](https://github.com/btnalit/NextTime-AI/commit/abce268397d7dab09f353786244ae82fc531cd75))


### Performance Improvements

* **platform-extension:** place the entry live context once so the prompt cache serves it ([#575](https://github.com/btnalit/NextTime-AI/issues/575)) ([61d5735](https://github.com/btnalit/NextTime-AI/commit/61d5735b3257005ef902157ebd621c50b185449d))
* **platform-extension:** send only what changed in a mid-turn live-context update ([#582](https://github.com/btnalit/NextTime-AI/issues/582)) ([6ca7e93](https://github.com/btnalit/NextTime-AI/commit/6ca7e93224943d989cb81a21147c11674e0a2e5d))

## [0.49.0](https://github.com/btnalit/NextTime-AI/compare/v0.48.0...v0.49.0) (2026-10-15)


### Features

* **console:** tell same-name members and gates apart, fix the audit P2 leftovers, and check role gating per call site ([#561](https://github.com/btnalit/NextTime-AI/issues/561)) ([1ec2d92](https://github.com/btnalit/NextTime-AI/commit/1ec2d92421199e4ac7c183d271b6d54a4fa0bc72))

## [0.48.0](https://github.com/btnalit/NextTime-AI/compare/v0.47.0...v0.48.0) (2026-10-15)


### Features

* **console:** close the 234 field gaps, same-name and wording leftovers, and tighten the role-gating guard ([#559](https://github.com/btnalit/NextTime-AI/issues/559)) ([b6f936e](https://github.com/btnalit/NextTime-AI/commit/b6f936e6674d8d9a9a95dec2868db2fe4c7870b6))
* **console:** close the console stage's DoD, ux-lint and role-gating gaps ([#554](https://github.com/btnalit/NextTime-AI/issues/554)) ([60f9e37](https://github.com/btnalit/NextTime-AI/commit/60f9e370b16ab677dbf40c1de5e36b5ceadba71e))


### Bug Fixes

* **deploy:** keep credentials out of caddy's logs, and never end a host apply with RESULT ok when work is left ([#556](https://github.com/btnalit/NextTime-AI/issues/556)) ([e526314](https://github.com/btnalit/NextTime-AI/commit/e5263147104aa8e603dd02c7a1d01cba9bd68418))

## [0.47.0](https://github.com/btnalit/NextTime-AI/compare/v0.46.0...v0.47.0) (2026-10-15)


### Features

* **console:** finish the audit P1 batch — readable audit names, role-aware next steps ([#541](https://github.com/btnalit/NextTime-AI/issues/541)) ([6a0c1e4](https://github.com/btnalit/NextTime-AI/commit/6a0c1e4fff5bc5cfc11770cfbce32c80b08c932c))


### Bug Fixes

* **kernel:** stop storing and showing raw secrets from agent text, tool results, connection addresses and gate output (legacy 183–187) ([#549](https://github.com/btnalit/NextTime-AI/issues/549)) ([9c7f8bf](https://github.com/btnalit/NextTime-AI/commit/9c7f8bfd30b13688ce1689ce19b0211ee54c6a56))

## [0.46.0](https://github.com/btnalit/NextTime-AI/compare/v0.45.0...v0.46.0) (2026-10-10)


### Features

* **console:** readable error bodies with next steps, raw text under 技术细节 (P1-1) ([#537](https://github.com/btnalit/NextTime-AI/issues/537)) ([6f233d6](https://github.com/btnalit/NextTime-AI/commit/6f233d6a938bf980f3472ee09e769062d08dc0dd))


### Bug Fixes

* **governance:** a gate runs only the definition that was approved; refuse gate-owned params at publish ([#538](https://github.com/btnalit/NextTime-AI/issues/538)) ([73a6f57](https://github.com/btnalit/NextTime-AI/commit/73a6f579ac8a4b2d7054e1b4fc554e338647329e))
* **platform-extension:** keep the prompt-cache breakpoint on persistent history ([#542](https://github.com/btnalit/NextTime-AI/issues/542)) ([ba423fc](https://github.com/btnalit/NextTime-AI/commit/ba423fc096b430a5ddd563fcc63dabcd03a9cef7))

## [0.45.0](https://github.com/btnalit/NextTime-AI/compare/v0.44.0...v0.45.0) (2026-10-10)


### Features

* **console:** show each model provider's health wherever a model is picked ([#530](https://github.com/btnalit/NextTime-AI/issues/530)) ([4d3813e](https://github.com/btnalit/NextTime-AI/commit/4d3813ed25f7febb92c5397ad644f9ce450b88ec))
* **governance:** confirm suspected credentials before approve and publish ([#526](https://github.com/btnalit/NextTime-AI/issues/526)) ([f4ea74f](https://github.com/btnalit/NextTime-AI/commit/f4ea74fb734d0414f280c1629e132a3b56e0ac90))
* **handles:** keep agent-container Handles out of the container, bind them to its address ([#524](https://github.com/btnalit/NextTime-AI/issues/524)) ([69bc170](https://github.com/btnalit/NextTime-AI/commit/69bc170deb3f7365e4622f2d16bd34ab42fb211f))


### Bug Fixes

* **governance:** review observe params for credentials and redact every audit copy by one rule ([#532](https://github.com/btnalit/NextTime-AI/issues/532)) ([40b6c9e](https://github.com/btnalit/NextTime-AI/commit/40b6c9e777fc3e67318f3db4c4dda4d23acfaa79))
* **kernel:** the call that ends a WorkerRun decides its Task; cancel decides before it reaps ([#534](https://github.com/btnalit/NextTime-AI/issues/534)) ([bdf4533](https://github.com/btnalit/NextTime-AI/commit/bdf4533a1bcc0d20f464e8fd14d6588329c5f2b0))

## [0.44.0](https://github.com/btnalit/NextTime-AI/compare/v0.43.0...v0.44.0) (2026-10-09)


### Features

* **console:** per-model probe, pick known values instead of typing, and the audit's P0 fixes ([#517](https://github.com/btnalit/NextTime-AI/issues/517)) ([d9ed3cf](https://github.com/btnalit/NextTime-AI/commit/d9ed3cf4c27282bbb8195b2f90c0cb4aa4b3e8f1))
* **console:** provider form fills, normalizes and verifies; tool-call probe works on DeepSeek thinking mode ([#510](https://github.com/btnalit/NextTime-AI/issues/510)) ([f89eb67](https://github.com/btnalit/NextTime-AI/commit/f89eb671d58d2a93ab74ca6a09b36fbd84b8bcee))
* **console:** show a Turn's persisted tool calls in chat history and say when the live reply paused ([#523](https://github.com/btnalit/NextTime-AI/issues/523)) ([289bc6e](https://github.com/btnalit/NextTime-AI/commit/289bc6e85ede625f682d980be33fc279d594eef6))
* **kernel:** keep a Turn's tool calls in chat history, scrub secrets from agent output, add graph_overview ([#520](https://github.com/btnalit/NextTime-AI/issues/520)) ([c559cbc](https://github.com/btnalit/NextTime-AI/commit/c559cbce144ca58fdd33a00d76d8b79ee0e0a0f7))
* **kernel:** list_facts capability lists a workspace's active facts by link type, with keyset paging and draft visibility per caller; get_entry_context returns factCountsByLinkType ([223b169](https://github.com/btnalit/NextTime-AI/commit/223b169dbcbf130692cf03ee05d99eddfd0e0eaa))
* **llm-proxy:** POST /admin/model-probe per-model completion and tool-call probe ([d9ed3cf](https://github.com/btnalit/NextTime-AI/commit/d9ed3cf4c27282bbb8195b2f90c0cb4aa4b3e8f1))


### Bug Fixes

* **console:** default preset provider ids to pi's own provider names ([f89eb67](https://github.com/btnalit/NextTime-AI/commit/f89eb671d58d2a93ab74ca6a09b36fbd84b8bcee))
* **console:** upgrade reminder gives the target tag's own prefetch-then-pull commands (legacy 140) ([#518](https://github.com/btnalit/NextTime-AI/issues/518)) ([037820b](https://github.com/btnalit/NextTime-AI/commit/037820bf46a80fb9c3aacb4b3fab89ea8ce6b50e))
* **egress:** `.suffix` / `*.suffix` deny entries now deny; allow lists refuse them ([#515](https://github.com/btnalit/NextTime-AI/issues/515)) ([c23aa98](https://github.com/btnalit/NextTime-AI/commit/c23aa98bf3d8c12a348bccd661e6cb14988596d2))
* **kernel:** a Turn whose message could not be stored ends failed, not completed ([#508](https://github.com/btnalit/NextTime-AI/issues/508)) ([275b54b](https://github.com/btnalit/NextTime-AI/commit/275b54b7585b2bd103785abd7c3039bdb1b2825b))
* **kernel:** deterministic entry context and list_facts for graph relationship questions ([#514](https://github.com/btnalit/NextTime-AI/issues/514)) ([223b169](https://github.com/btnalit/NextTime-AI/commit/223b169dbcbf130692cf03ee05d99eddfd0e0eaa))
* **llm-proxy:** cap upstream bodies, rate-limit provider checks per admin, refuse unusable keys ([#521](https://github.com/btnalit/NextTime-AI/issues/521)) ([710b8e6](https://github.com/btnalit/NextTime-AI/commit/710b8e6baab6928ffb025fec95097d3aa22dd590))
* **llm-proxy:** refuse provider base URLs with a query, fragment or userinfo (SSRF); rows saved before the rule are kept out of testing, routing and models.json and logged at startup ([f89eb67](https://github.com/btnalit/NextTime-AI/commit/f89eb671d58d2a93ab74ca6a09b36fbd84b8bcee))
* **llm-proxy:** retry the provider tool-call probe without a forced tool_choice on 400 ([f89eb67](https://github.com/btnalit/NextTime-AI/commit/f89eb671d58d2a93ab74ca6a09b36fbd84b8bcee))
* **release:** acceptance uses the release's own images; prefetch takes the image pull out of the window (legacy 137) ([#513](https://github.com/btnalit/NextTime-AI/issues/513)) ([e25a35c](https://github.com/btnalit/NextTime-AI/commit/e25a35c04e8055d7cd159c448f447a0f722bc2a1))

## [0.43.0](https://github.com/btnalit/NextTime-AI/compare/v0.42.0...v0.43.0) (2026-10-09)


### Features

* **accept:** accept_s2 --extended real-model scenarios, wired through the staging workflow ([#497](https://github.com/btnalit/NextTime-AI/issues/497)) ([1bef153](https://github.com/btnalit/NextTime-AI/commit/1bef15313c7422b38a4754f728aedf793325cbf3))
* **kernel:** bind definer functions to the caller's workspace, one gate link per Gatekeeper (S10 K4) ([#478](https://github.com/btnalit/NextTime-AI/issues/478)) ([66aa6f8](https://github.com/btnalit/NextTime-AI/commit/66aa6f8dc9ec1fa917c93c9e30204bf36182a166))
* **kernel:** ontology type names unique across published families (S10 P0, I-P1) ([#477](https://github.com/btnalit/NextTime-AI/issues/477)) ([6b7139d](https://github.com/btnalit/NextTime-AI/commit/6b7139d43b9b6a5366e3989942f3fb130d161795))
* **platform:** version awareness — channel.json feed, update-feed service, console reminder ([#479](https://github.com/btnalit/NextTime-AI/issues/479)) ([9b2a592](https://github.com/btnalit/NextTime-AI/commit/9b2a59231eb8d4690b193c266d35dc53a41eb919))
* **runtime:** upgrade pi 0.99.2 → 1.1.0 (S10 U0) ([#481](https://github.com/btnalit/NextTime-AI/issues/481)) ([2c7124d](https://github.com/btnalit/NextTime-AI/commit/2c7124d28517690246f53b6a585ca225e1ea4ff1))
* **staging:** add the real-model provider through the console's admin API ([#501](https://github.com/btnalit/NextTime-AI/issues/501)) ([e632c24](https://github.com/btnalit/NextTime-AI/commit/e632c245b3b4e481ed703277a306273dad16e6e8))
* **task:** outcome attribution — Skill versions, Turn Procedure claim, objective outcomes (S10 E1) ([#480](https://github.com/btnalit/NextTime-AI/issues/480)) ([09cb496](https://github.com/btnalit/NextTime-AI/commit/09cb496261bd9db71a9181908585917c8cee8f5d))


### Bug Fixes

* **deps:** clear open security advisories before v0.43.0 ([#486](https://github.com/btnalit/NextTime-AI/issues/486)) ([b0e04ca](https://github.com/btnalit/NextTime-AI/commit/b0e04cacc1cfe791f2c6b8c66859d05beb5badc0))
* **host:** config/egress-sources.json owned by worker-supervisor on every init and apply ([#491](https://github.com/btnalit/NextTime-AI/issues/491)) ([012e72e](https://github.com/btnalit/NextTime-AI/commit/012e72e799afb1f8bd0ebc99308147f4f4e3e2d7))
* **kernel:** end a Turn only after its received messages are stored ([#493](https://github.com/btnalit/NextTime-AI/issues/493)) ([5076dbc](https://github.com/btnalit/NextTime-AI/commit/5076dbc04d6185d21e2148587d8ae4ff6aa04e15))
* **llm-proxy:** stop forcing tool_choice in the Anthropic provider test; staging probes the file provider path ([#502](https://github.com/btnalit/NextTime-AI/issues/502)) ([e68ef76](https://github.com/btnalit/NextTime-AI/commit/e68ef765e914e08d969f25e3e842db48e0eafc76))
* **platform:** kernel-owned stale cause, exact migration window, GitHub-only feed URL ([#489](https://github.com/btnalit/NextTime-AI/issues/489)) ([0fb01b8](https://github.com/btnalit/NextTime-AI/commit/0fb01b8f6223fa34fe215e126ee3bd1df534216d))
* **staging:** bound the real-model token budget and allow one real-model run at a time ([#499](https://github.com/btnalit/NextTime-AI/issues/499)) ([129176c](https://github.com/btnalit/NextTime-AI/commit/129176c3a0cb77690e2fd5185de77f97d864f50f))
* **staging:** fail fast when the real-model entry agent cannot finish one Turn, with its own output ([#500](https://github.com/btnalit/NextTime-AI/issues/500)) ([f4884ae](https://github.com/btnalit/NextTime-AI/commit/f4884aec900382239f360838d39dc9cfe19b50fe))
* **staging:** real-model keys as provider key files, checked before the install; print the spend ([#496](https://github.com/btnalit/NextTime-AI/issues/496)) ([90d49a8](https://github.com/btnalit/NextTime-AI/commit/90d49a8f8aabbc3d75ddac9d147cbd86cbe37664))

## [0.42.0](https://github.com/btnalit/NextTime-AI/compare/v0.41.0...v0.42.0) (2026-10-04)


### Features

* **kernel:** compact-observations retention CLI + apply-release hook (leftover 103) ([#470](https://github.com/btnalit/NextTime-AI/issues/470)) ([3f86c81](https://github.com/btnalit/NextTime-AI/commit/3f86c817926f2e7192bfa95533b67e60fa5d6d29))
* **scripts:** image retention — keep this project's images of the newest two releases; apply-release runs it after acceptance ([#465](https://github.com/btnalit/NextTime-AI/issues/465)) ([72c2b13](https://github.com/btnalit/NextTime-AI/commit/72c2b13af6442e4aaa6f9255f7586f32bf753efb))


### Bug Fixes

* **kernel:** bound /ws before auth: 1 MiB frames, 10 s deadline, capped pre-auth queue (L1-16) ([#472](https://github.com/btnalit/NextTime-AI/issues/472)) ([de41416](https://github.com/btnalit/NextTime-AI/commit/de41416a4ff57edd79c148207e6f3f0733eddcc6))
* **kernel:** generic graph reads hide Operation drafts the caller may not see (leftover 123) ([#467](https://github.com/btnalit/NextTime-AI/issues/467)) ([06f8d2e](https://github.com/btnalit/NextTime-AI/commit/06f8d2e48312da01ff5219b76d2caead8c46a28e))
* **kernel:** one Observation per submit_observations call (leftover 103) ([#468](https://github.com/btnalit/NextTime-AI/issues/468)) ([bbdff85](https://github.com/btnalit/NextTime-AI/commit/bbdff85435e4745f4124d770daf9268b32a3bc0b))
* **kernel:** update_operation_description takes D-24's proposer-or-owner rule (leftover 123) ([#469](https://github.com/btnalit/NextTime-AI/issues/469)) ([cc82a0f](https://github.com/btnalit/NextTime-AI/commit/cc82a0f0e3b3c4c4631a30b9b2d719bc9a3adb10))


### Documentation

* **status:** convergence wave merged — leftover 103 closed; P3 triage; /ws pre-auth limits ([#473](https://github.com/btnalit/NextTime-AI/issues/473)) ([3e08b02](https://github.com/btnalit/NextTime-AI/commit/3e08b0272de5e0f8c2004e8cc51a78aa3722d418))

## [0.41.0](https://github.com/btnalit/NextTime-AI/compare/v0.40.0...v0.41.0) (2026-10-03)


### Bug Fixes

* **collector:** the RAGFlow phase commits its window only after a complete read (R-70) ([#456](https://github.com/btnalit/NextTime-AI/issues/456)) ([526bf62](https://github.com/btnalit/NextTime-AI/commit/526bf625120dc7b6da46f785913c5a05c62895f0))
* **gate-host:** a hosted MCP gate whose tools/list needs auth can be taken over (R-69) ([#453](https://github.com/btnalit/NextTime-AI/issues/453)) ([5ffaad7](https://github.com/btnalit/NextTime-AI/commit/5ffaad7061983dbece8c18a4c68d0dd1a25e721d))
* **kernel:** builder floor and proposer-or-owner for every publish/deprecate (D-24) ([#460](https://github.com/btnalit/NextTime-AI/issues/460)) ([c931b98](https://github.com/btnalit/NextTime-AI/commit/c931b98b9f7fa0df760f0b6c42018c3ae8a12b68))
* **kernel:** narrow Task reads and Operation drafts to who may see them (D-21, D-26) ([#455](https://github.com/btnalit/NextTime-AI/issues/455)) ([f9746e4](https://github.com/btnalit/NextTime-AI/commit/f9746e43c232faa636450b1e06de191644bcacb0))
* **kernel:** owners and builders can review Worker-proposed Skill and Procedure drafts ([#462](https://github.com/btnalit/NextTime-AI/issues/462)) ([c481fd5](https://github.com/btnalit/NextTime-AI/commit/c481fd5ab534e023d53efc4b5980a263c7e1eff6))
* **kernel:** platform_status shows real backup freshness from the last-success marker (D-28) ([#461](https://github.com/btnalit/NextTime-AI/issues/461)) ([4fcb580](https://github.com/btnalit/NextTime-AI/commit/4fcb580fb3e631484143abf14b68512a9fe0cc4d))
* **kernel:** workspace purge takes no table lock; index provenance lookups (R-65, R-66) ([#458](https://github.com/btnalit/NextTime-AI/issues/458)) ([61dbc0b](https://github.com/btnalit/NextTime-AI/commit/61dbc0b3999b77e554789645c49653ff5bbb5b6c))
* **llm-usage:** dedupe usage on a per-request id; one workspace group never stalls the batch (R-67, R-68) ([#459](https://github.com/btnalit/NextTime-AI/issues/459)) ([e97acb4](https://github.com/btnalit/NextTime-AI/commit/e97acb49a58d3c8a4cc021a7140b545069b44b68))
* **scripts:** apply-release records the previous ref and puts the checkout back on a failure before up (R-71) ([#452](https://github.com/btnalit/NextTime-AI/issues/452)) ([24620f1](https://github.com/btnalit/NextTime-AI/commit/24620f1ec71d8d60cae6a0ae39c0f1fc5d9d8238))


### Documentation

* **status:** review wave 5 merged — leftover 122 closed ([#463](https://github.com/btnalit/NextTime-AI/issues/463)) ([81ffda6](https://github.com/btnalit/NextTime-AI/commit/81ffda6389f42519ce9dc20408312312bd9e58fb))

## [0.40.0](https://github.com/btnalit/NextTime-AI/compare/v0.39.0...v0.40.0) (2026-10-03)


### Bug Fixes

* **connections:** enforce connector self-serve on new connections; honest disable confirm (R-40, R-41) ([#443](https://github.com/btnalit/NextTime-AI/issues/443)) ([824467b](https://github.com/btnalit/NextTime-AI/commit/824467b4b5f1e5449f0e475db7ed2656ff59085d))
* **console:** reload push-derived state after a WS reconnect; a failed workspace switch keeps the session (R-63, R-64) ([#448](https://github.com/btnalit/NextTime-AI/issues/448)) ([205642d](https://github.com/btnalit/NextTime-AI/commit/205642d91b85018d50f9f27fcb6568d7c4e30321))
* **epistemic:** bad Fact ids no longer break decision reads; Conflicts are decided with both Facts in view (R-62, R-47) ([#445](https://github.com/btnalit/NextTime-AI/issues/445)) ([2df7dcc](https://github.com/btnalit/NextTime-AI/commit/2df7dcc832bcc8881b61564616d57ae3dc9acd8b))
* **governance:** approval holders = approvers; disclose gate-grant approval; get_action visibility (R-38, R-39, R-42) ([#441](https://github.com/btnalit/NextTime-AI/issues/441)) ([8029fb1](https://github.com/btnalit/NextTime-AI/commit/8029fb12726d72ffcabbc0d534af43f6d593ca21))
* **governance:** auditor is strictly read-only; explicit sideEffects flag on the registry (R-35) ([#449](https://github.com/btnalit/NextTime-AI/issues/449)) ([cb89533](https://github.com/btnalit/NextTime-AI/commit/cb89533874ace947a4a97c66ae78fad9d88f94a4))
* **governance:** key "always allow" by gate; enforce allowMemberAutoApproveLow (R-20, R-21) ([#444](https://github.com/btnalit/NextTime-AI/issues/444)) ([cee321d](https://github.com/btnalit/NextTime-AI/commit/cee321d210613f6420a9f1dd1d8981afef4f1d07))
* **governance:** re-check AgentProfile/AgentPolicy gate narrowing at execution (R-37) ([#447](https://github.com/btnalit/NextTime-AI/issues/447)) ([ad5cdce](https://github.com/btnalit/NextTime-AI/commit/ad5cdce9f03d5a3ccbf8d5e8e8f75552ab82b556))
* **ontology:** a draft records its base; publishing over a moved head is refused (R-60) ([#439](https://github.com/btnalit/NextTime-AI/issues/439)) ([5e326e8](https://github.com/btnalit/NextTime-AI/commit/5e326e8e7c403482365bb0dc9d6400ebf0286a63))
* **ontology:** a proposal is diffed against its own family's published base (R-61) ([#442](https://github.com/btnalit/NextTime-AI/issues/442)) ([3e5a2d0](https://github.com/btnalit/NextTime-AI/commit/3e5a2d02347330871702480ad151b4e18620048f))
* **web:** irreversible confirms start clean; merge_user and gate delete behind them; gate-scoped approval target (R-44, R-45, R-46, L8a-10) ([#446](https://github.com/btnalit/NextTime-AI/issues/446)) ([cfc74cd](https://github.com/btnalit/NextTime-AI/commit/cfc74cdc5876183bb34950b97b3a61b3d30a9171))


### Documentation

* **status:** review wave 4 merged — leftovers 118, 119, 121 closed ([#450](https://github.com/btnalit/NextTime-AI/issues/450)) ([22cfe4a](https://github.com/btnalit/NextTime-AI/commit/22cfe4a538522e7a9fe8ce19c7b3bfadaa898797))

## [0.39.0](https://github.com/btnalit/NextTime-AI/compare/v0.38.0...v0.39.0) (2026-10-03)


### Bug Fixes

* **ci:** only build and cosign run with push and signing rights; pull-images matches the signer exactly (R-33) ([#427](https://github.com/btnalit/NextTime-AI/issues/427)) ([0ff575d](https://github.com/btnalit/NextTime-AI/commit/0ff575dbfd0f5177969a730dcfad6e684f70adea))
* **gatekeeper-base:** HTTP path parameters stay one segment; binding paths keep the base URL prefix (R-22) ([#430](https://github.com/btnalit/NextTime-AI/issues/430)) ([266c47e](https://github.com/btnalit/NextTime-AI/commit/266c47eb42e30e989317562a761956e297d00622))
* **gateway:** confirm a gate's re-announced manifest before it takes effect; one kernel direction for classification confirms (R-18, R-19) ([#429](https://github.com/btnalit/NextTime-AI/issues/429)) ([18d608e](https://github.com/btnalit/NextTime-AI/commit/18d608e36da27ca05690384f0d9dbe14f7728c8e))
* **identity:** audit API-key binds, identity claims and CLI identity changes; atomic login lockout; scoped issue_service_handle (R-28, R-43, R-36) ([#432](https://github.com/btnalit/NextTime-AI/issues/432)) ([28e0ae5](https://github.com/btnalit/NextTime-AI/commit/28e0ae590a6902b6027f4b593c3dc913bff2ea58))
* **identity:** resets, disables and password changes revoke Handles and keys; no API keys for people; sign-out always ends the session (R-12, R-13, R-15) ([#428](https://github.com/btnalit/NextTime-AI/issues/428)) ([d585245](https://github.com/btnalit/NextTime-AI/commit/d5852457718e01a50517f26b96f9de4e3cc4505f))
* **kernel:** the database confines writes — unused grants revoked, revocation monotonic, platform tables under RLS (R-29) ([#436](https://github.com/btnalit/NextTime-AI/issues/436)) ([f88ca3b](https://github.com/btnalit/NextTime-AI/commit/f88ca3bda93647278eec51c1c8bcde74a5c26773))
* **llm-proxy:** keys only go to their own upstream; provider-side tools and agent-chosen headers never reach the provider (R-23, R-30) ([#426](https://github.com/btnalit/NextTime-AI/issues/426)) ([1be688b](https://github.com/btnalit/NextTime-AI/commit/1be688b0cb3102fe2c82c25f30410b8ea39773f2))
* **llm-proxy:** page handle revocations instead of truncating at 5000; advance the sync cursor only as far as received (R-14) ([#435](https://github.com/btnalit/NextTime-AI/issues/435)) ([0f5d33e](https://github.com/btnalit/NextTime-AI/commit/0f5d33e69731c29934d0b84fd214ee212f9133ed))
* **scripts:** keys, Handles and connection secrets never ride in argv (R-34) ([#431](https://github.com/btnalit/NextTime-AI/issues/431)) ([c577c44](https://github.com/btnalit/NextTime-AI/commit/c577c44206583c3b5748c8af932410e3e7ecca0f))
* **security:** provider and RAGFlow keys from mounted files; collector strips credentials from git remote URLs (R-24, R-25) ([#434](https://github.com/btnalit/NextTime-AI/issues/434)) ([9f6f04e](https://github.com/btnalit/NextTime-AI/commit/9f6f04e384945ab2b122feb797fe9c5065593bbe))


### Documentation

* **status:** review wave 3 merged — leftover 117 closed ([#437](https://github.com/btnalit/NextTime-AI/issues/437)) ([7883e8d](https://github.com/btnalit/NextTime-AI/commit/7883e8d5225fb518ac0b45f3c3e008f5cf2f8b4d))

## [0.38.0](https://github.com/btnalit/NextTime-AI/compare/v0.37.0...v0.38.0) (2026-10-03)


### Bug Fixes

* **agent-host:** replay unacknowledged frames after a link flap; a stop agent-host cannot match ends the Turn (R-56) ([#422](https://github.com/btnalit/NextTime-AI/issues/422)) ([ed88d2b](https://github.com/btnalit/NextTime-AI/commit/ed88d2b254276b754c925f65a70482d92cdab501))
* **chat:** a stopped, interrupted or failed Turn never starts or finishes again (R-55) ([#420](https://github.com/btnalit/NextTime-AI/issues/420)) ([4239f81](https://github.com/btnalit/NextTime-AI/commit/4239f810e4d471303d30179776e0317a6cfc60cd))
* **gateway:** self-connected gates get their own connection secret; one outbound-target predicate for owner-supplied URLs (R-01, R-27) ([#423](https://github.com/btnalit/NextTime-AI/issues/423)) ([79c737c](https://github.com/btnalit/NextTime-AI/commit/79c737c3a415daef68f89658927129f1f3349259))
* **linkage:** entry context is acknowledged on report_turn and belongs to its chat (R-57) ([#418](https://github.com/btnalit/NextTime-AI/issues/418)) ([887ea1f](https://github.com/btnalit/NextTime-AI/commit/887ea1f0f714206d1e03620e15193cf47bddb8f5))


### Documentation

* **status:** review 1-H2 merged — R-01 full fix + R-27, R-55/R-56/R-57; leftovers 36, 106 closed ([#424](https://github.com/btnalit/NextTime-AI/issues/424)) ([a71a6db](https://github.com/btnalit/NextTime-AI/commit/a71a6dbc905ac74dbfbb09f29b2ff03b232d629e))

## [0.37.0](https://github.com/btnalit/NextTime-AI/compare/v0.36.0...v0.37.0) (2026-10-03)


### Bug Fixes

* **approval:** a person must decide high-impact and non-auto-approvable requests ([#404](https://github.com/btnalit/NextTime-AI/issues/404)) ([302ed0f](https://github.com/btnalit/NextTime-AI/commit/302ed0fbab8252d6e209b10064476f6caa19a10f))
* **gatekeeper-docker:** the docker gate never lists or touches the platform's agent containers ([#403](https://github.com/btnalit/NextTime-AI/issues/403)) ([c702f7f](https://github.com/btnalit/NextTime-AI/commit/c702f7f580de1a836eb578f2b4511f05374873c6))
* **gateway:** gate-action replay asks the gate, unknown outcomes are bounded, executing rows are a per-gate barrier ([#414](https://github.com/btnalit/NextTime-AI/issues/414)) ([8409dd4](https://github.com/btnalit/NextTime-AI/commit/8409dd4dfa4dd4d1a834d1bd5e872c90264a9b62))
* **gateway:** gate-client timeout covers the response body; the approval drain no longer blocks outbox delivery ([#415](https://github.com/btnalit/NextTime-AI/issues/415)) ([368c705](https://github.com/btnalit/NextTime-AI/commit/368c70528e272b0d79db447fd0bd0bcedf13d55d))
* **gateway:** provenance anchors require ownership — Source owner and Activity starter must be the caller ([#402](https://github.com/btnalit/NextTime-AI/issues/402)) ([3016be3](https://github.com/btnalit/NextTime-AI/commit/3016be3bac22f8889465f95c19047b6498b0c331))
* **governance:** derived idempotency keys dedupe only in-flight rows; invoke_worker gets a key (R-53, R-54) ([#413](https://github.com/btnalit/NextTime-AI/issues/413)) ([6eb7fee](https://github.com/btnalit/NextTime-AI/commit/6eb7fee174c11968818458976a7b5ee6af30c04f))
* **governance:** grant_capability accepts only per-gate grants the console can show and revoke ([#407](https://github.com/btnalit/NextTime-AI/issues/407)) ([c4034f3](https://github.com/btnalit/NextTime-AI/commit/c4034f3d9ebc16ea74f1311613f46d33bac302fa))
* **internal-auth:** per-service internal credentials with a per-route allow-list; agent-host link cannot be replaced ([#411](https://github.com/btnalit/NextTime-AI/issues/411)) ([383967c](https://github.com/btnalit/NextTime-AI/commit/383967cd096b003b4f8607068245ec925b67435d))
* **llm-proxy:** parse openai-responses usage so budgets and cost accounting see real tokens ([#406](https://github.com/btnalit/NextTime-AI/issues/406)) ([390055d](https://github.com/btnalit/NextTime-AI/commit/390055d04d56e9e2ca53b0f46edbba509a9564fb))
* **members:** service principals can be disabled, re-keyed and re-roled; the last owner must be a person ([#410](https://github.com/btnalit/NextTime-AI/issues/410)) ([3e9d35f](https://github.com/btnalit/NextTime-AI/commit/3e9d35f1b6129679029cb49e36c50aeca9567578))
* **scripts:** host-env-init chowns caddy data to root before removing other-users access ([#409](https://github.com/btnalit/NextTime-AI/issues/409)) ([3961281](https://github.com/btnalit/NextTime-AI/commit/3961281273b9266140fbe7640f761f94f41a2f15))
* **task:** guard the crash-retry path; roll_entry_containers sees private-chat Turns (R-58, R-59) ([#416](https://github.com/btnalit/NextTime-AI/issues/416)) ([92686b7](https://github.com/btnalit/NextTime-AI/commit/92686b7629558d3b8077cf7fc307929c98cb4483))

## [0.36.0](https://github.com/btnalit/NextTime-AI/compare/v0.35.1...v0.36.0) (2026-10-02)


### Features

* **ci:** reversibility probe — previous release's kernel suite on the new schema (S9 D4) ([#390](https://github.com/btnalit/NextTime-AI/issues/390)) ([d498a2d](https://github.com/btnalit/NextTime-AI/commit/d498a2d898d09260cbe37760dfca27f44cc06457))


### Bug Fixes

* **auth:** disable, logout and reset cut off live WS sessions; console stops reconnecting on revoked sessions ([#401](https://github.com/btnalit/NextTime-AI/issues/401)) ([03d16b1](https://github.com/btnalit/NextTime-AI/commit/03d16b14819a05f847d3de0e83aff83237aac09a))
* **ci:** reversibility probe reads the pnpm version from head/package.json ([#392](https://github.com/btnalit/NextTime-AI/issues/392)) ([cc86968](https://github.com/btnalit/NextTime-AI/commit/cc869680a17a8c5c799e101f00ac0a7bb96093ba))
* **deploy:** caddy publishes only the gate-host credential route; caddy data loses other-users access ([#397](https://github.com/btnalit/NextTime-AI/issues/397)) ([c497528](https://github.com/btnalit/NextTime-AI/commit/c497528d33875483003b02afcf870fb9c6da28dc))
* **gatekeepers:** importing a manifest keeps draftOf; one published row per Operation identity ([#400](https://github.com/btnalit/NextTime-AI/issues/400)) ([94ee7c7](https://github.com/btnalit/NextTime-AI/commit/94ee7c706837b3db65cda39a71d6070d73deb028))
* **scripts:** restore.sh hint uses the &lt;CODE_DIR&gt; placeholder ([#394](https://github.com/btnalit/NextTime-AI/issues/394)) ([eaf0bc9](https://github.com/btnalit/NextTime-AI/commit/eaf0bc9b1c93f481674b3f0d4932a991c9ae056d))
* **scripts:** restore.sh restores all-or-nothing into a fresh database and rolls back on failure ([#398](https://github.com/btnalit/NextTime-AI/issues/398)) ([56710ab](https://github.com/btnalit/NextTime-AI/commit/56710ab4b18dfdcc33fd09e1dcf1304755ad7217))
* **task:** failed spawn and spawn_lost revoke the WorkerRun Handle and terminate its container ([#399](https://github.com/btnalit/NextTime-AI/issues/399)) ([3fe0434](https://github.com/btnalit/NextTime-AI/commit/3fe0434990e1a036595873923860807c6080f7b0))

## [0.35.1](https://github.com/btnalit/NextTime-AI/compare/v0.35.0...v0.35.1) (2026-10-02)


### Bug Fixes

* **kernel:** request_action never waits past its own budget for an inline apply (leftover 105) ([#386](https://github.com/btnalit/NextTime-AI/issues/386)) ([56c6eb2](https://github.com/btnalit/NextTime-AI/commit/56c6eb2cb2ca06abcd63a0faea605a9df09aeeee))
* **scripts:** pull-images verifies anonymously first; apply-release honours a failed pull ([#387](https://github.com/btnalit/NextTime-AI/issues/387)) ([5354b97](https://github.com/btnalit/NextTime-AI/commit/5354b971cf9ed5f6ad8ac2388a453632195722eb))

## [0.35.0](https://github.com/btnalit/NextTime-AI/compare/v0.34.0...v0.35.0) (2026-10-02)


### Features

* **kernel,web:** discard your own ontology proposal (leftover 99) ([#380](https://github.com/btnalit/NextTime-AI/issues/380)) ([5fab351](https://github.com/btnalit/NextTime-AI/commit/5fab3511491c47122ce7976b0899f5811edaeda0))
* **release:** publish signed platform images on release; hosts can pull instead of build (S9 D1) ([#379](https://github.com/btnalit/NextTime-AI/issues/379)) ([4f272c6](https://github.com/btnalit/NextTime-AI/commit/4f272c63ab491f7df01b815e6155b6243c5b03ba))
* **scripts:** apply-release.sh — the host apply procedure, versioned (S9 D2) ([#384](https://github.com/btnalit/NextTime-AI/issues/384)) ([21d9d62](https://github.com/btnalit/NextTime-AI/commit/21d9d62500d4bea13504100bf7af2d683e64f777))


### Bug Fixes

* **kernel:** a gate apply timeout is an unknown outcome, not a failure; apply gets its own 60 s budget (leftover 104) ([#382](https://github.com/btnalit/NextTime-AI/issues/382)) ([6fe3a4a](https://github.com/btnalit/NextTime-AI/commit/6fe3a4a269d6b4eb2a00c2f3f58fa739876e9fb6))
* **scripts:** real-model scenarios measure the platform, not the harness; S9 D0 results (v0.34.0) ([#383](https://github.com/btnalit/NextTime-AI/issues/383)) ([6886a37](https://github.com/btnalit/NextTime-AI/commit/6886a3766818462623512f12e18e4919056b86a0))

## [0.34.0](https://github.com/btnalit/NextTime-AI/compare/v0.33.1...v0.34.0) (2026-10-01)


### Features

* **pi:** upgrade pi to 0.99.2; pi-drift now typechecks too ([#374](https://github.com/btnalit/NextTime-AI/issues/374)) ([2c57d25](https://github.com/btnalit/NextTime-AI/commit/2c57d25f66ce414d17cf97ede26841136da68ac1))

## [0.33.1](https://github.com/btnalit/NextTime-AI/compare/v0.33.0...v0.33.1) (2026-10-01)


### Bug Fixes

* **deps:** fastify 5.12.5, undici 7.30, and patched transitives — 28 open Dependabot alerts ([#371](https://github.com/btnalit/NextTime-AI/issues/371)) ([e978e68](https://github.com/btnalit/NextTime-AI/commit/e978e68ebed43d39b34054f3cdd83a15eb87d8f4))
* **kernel:** publish_ontology_version needs builder and publishes only the caller's own draft (leftover 100) ([#370](https://github.com/btnalit/NextTime-AI/issues/370)) ([f5f9aea](https://github.com/btnalit/NextTime-AI/commit/f5f9aeae651341355bf6cdf7ca4cb99b37f4da8b))
* **scripts:** restore works again on the read-only postgres; backup freshness check; leftover 6 closed (closing wave C10) ([#373](https://github.com/btnalit/NextTime-AI/issues/373)) ([f65caff](https://github.com/btnalit/NextTime-AI/commit/f65caff411d902db99ba982079bdb78828ceb055))
* **web:** split the last glued 中文 English strings into t(); i18n baseline emptied (leftover 85, closing wave C9 part 2) ([#372](https://github.com/btnalit/NextTime-AI/issues/372)) ([b982c04](https://github.com/btnalit/NextTime-AI/commit/b982c04c0415553a9075313f6c77c6da2d4a9114))

## [0.33.0](https://github.com/btnalit/NextTime-AI/compare/v0.32.0...v0.33.0) (2026-09-27)


### Features

* **kernel,web:** review and publish an agent's ontology proposal from the console (closing wave C5 part 2, gap G1) ([#368](https://github.com/btnalit/NextTime-AI/issues/368)) ([b4a8d3c](https://github.com/btnalit/NextTime-AI/commit/b4a8d3c3c8fbaec7a0f4b4a5c5ab310bdc6b2bc5))
* **web:** align deployed Operations with the gate's announcement; dead reads used or retired; one gatekeeper directory hook (closing wave C6: G3, G4, G5, G7) ([#363](https://github.com/btnalit/NextTime-AI/issues/363)) ([310bc7c](https://github.com/btnalit/NextTime-AI/commit/310bc7c17cdb5752f561cc726514ac7aae2a5cf7))


### Bug Fixes

* **build:** vitest 4.1, vite 7.3 — dev-chain advisories closed; the platform pages no longer ride in a preloaded 562 kB chunk (leftovers 91, 49; closing wave C4b) ([#367](https://github.com/btnalit/NextTime-AI/issues/367)) ([cd04681](https://github.com/btnalit/NextTime-AI/commit/cd04681f04c1bbde8e9501ce8f25b2b56e53781a))
* **scripts:** acceptance cleanup runs once — the end-of-run call disarms the EXIT trap ([#365](https://github.com/btnalit/NextTime-AI/issues/365)) ([4497037](https://github.com/btnalit/NextTime-AI/commit/4497037dc5a4057fb40a4d83a7e81624aef3d31c))

## [0.32.0](https://github.com/btnalit/NextTime-AI/compare/v0.31.0...v0.32.0) (2026-09-27)


### Features

* one correlation id per Turn / delegation across every service; /internal/metrics per service (leftover 87, closing wave C7) ([#361](https://github.com/btnalit/NextTime-AI/issues/361)) ([d173cc4](https://github.com/btnalit/NextTime-AI/commit/d173cc454eb8c97e255a376e468c989ac6e6bf68))
* **web:** ontology types drawer on the graph page — browse types, check a candidate link (closing wave C5, gap G1 part 1) ([#362](https://github.com/btnalit/NextTime-AI/issues/362)) ([acd276a](https://github.com/btnalit/NextTime-AI/commit/acd276a0f960351893786184bcc43d89d34c4da3))


### Bug Fixes

* **scripts:** acceptance runs reclaim their own entry containers on every exit; partial leftovers reviewed (closing wave C9 part A) ([#357](https://github.com/btnalit/NextTime-AI/issues/357)) ([a366c4e](https://github.com/btnalit/NextTime-AI/commit/a366c4e2969f9a41a55ce72512c61c3d3c4fb90b))

## [0.31.0](https://github.com/btnalit/NextTime-AI/compare/v0.30.0...v0.31.0) (2026-09-27)


### Features

* **kernel,web:** human attestation as its own evidence kind; people can invalidate or supersede a Fact (leftover 89, gap G2) ([#354](https://github.com/btnalit/NextTime-AI/issues/354)) ([4701194](https://github.com/btnalit/NextTime-AI/commit/4701194101dc33c6ee4cd85b96e686bb42ce5299))
* **kernel:** reads need no Grant for people too; My Agent lists every readable system; Workers read through observe_operation (leftovers 97, 98) ([#352](https://github.com/btnalit/NextTime-AI/issues/352)) ([b5d267d](https://github.com/btnalit/NextTime-AI/commit/b5d267d87c684b91d06a35270a21893ff93a3458))
* **platform-extension:** the entry agent's gate tools follow the kernel every turn, no restart (closing wave C3) ([#356](https://github.com/btnalit/NextTime-AI/issues/356)) ([d8366b8](https://github.com/btnalit/NextTime-AI/commit/d8366b8473b673cb2c53da9a5fda5aeedfa1b4b0))
* **web:** platform pages — Orbit-style overview tiles, integrations fit phone width, selects on kit (console redesign P3-6) ([#353](https://github.com/btnalit/NextTime-AI/issues/353)) ([5fa2d96](https://github.com/btnalit/NextTime-AI/commit/5fa2d96dfc5cfffcf13ac9f95c2b554a5b710780))


### Bug Fixes

* **build:** dependency layers keyed on the lockfile, with a shared pnpm store cache (leftover 93) ([#350](https://github.com/btnalit/NextTime-AI/issues/350)) ([12d8491](https://github.com/btnalit/NextTime-AI/commit/12d84918fce03a7f78d6d815d1c56403095ff5c6))
* **web:** medium confirm popover sits against its trigger, not the viewport's top-left ([#355](https://github.com/btnalit/NextTime-AI/issues/355)) ([93f0700](https://github.com/btnalit/NextTime-AI/commit/93f07002a820be4cb240103e6391dba896b88671))

## [0.30.0](https://github.com/btnalit/NextTime-AI/compare/v0.29.0...v0.30.0) (2026-09-27)


### Features

* **kernel:** observing through a gate needs no Grant — one predicate for enforcement, tools and readiness (revert D4) ([#344](https://github.com/btnalit/NextTime-AI/issues/344)) ([0e268b9](https://github.com/btnalit/NextTime-AI/commit/0e268b9431919ef803b2a61c7732b529d8b03882))
* **web:** capability catalog as master-detail (console redesign P3-5) ([#347](https://github.com/btnalit/NextTime-AI/issues/347)) ([f6a3b81](https://github.com/btnalit/NextTime-AI/commit/f6a3b812887d286c8eeeb70150793b10cdf1388b))
* **web:** design system v3 — neutral ink, vivid primary, nav pill, ambient page ([#343](https://github.com/btnalit/NextTime-AI/issues/343)) ([ccb1db2](https://github.com/btnalit/NextTime-AI/commit/ccb1db2b1fc56ace0b495cfbea885cbd0f565be9))
* **web:** design system v3.1 — soft charcoal ink and a real CJK semibold ([#346](https://github.com/btnalit/NextTime-AI/issues/346)) ([1291eef](https://github.com/btnalit/NextTime-AI/commit/1291eef5c4ca26a256546a3175500e50fc08b726))

## [0.29.0](https://github.com/btnalit/NextTime-AI/compare/v0.28.0...v0.29.0) (2026-09-27)


### Features

* **pi:** activate every built-in tool the runtime image can run (leftover 95) ([#339](https://github.com/btnalit/NextTime-AI/issues/339)) ([72fd076](https://github.com/btnalit/NextTime-AI/commit/72fd0769b3206659d661e4644c7356758729763a))
* **web:** design system v2.1 — brand-navy ink and real bold weights ([#338](https://github.com/btnalit/NextTime-AI/issues/338)) ([cbea864](https://github.com/btnalit/NextTime-AI/commit/cbea8647fef295919b99b02130070583ada6b719))
* **web:** navigation as a brand-navy island (design system v2.1) ([#341](https://github.com/btnalit/NextTime-AI/issues/341)) ([5f3f888](https://github.com/btnalit/NextTime-AI/commit/5f3f888b514612eff2e2f08f4cbd12e08800afe2))

## [0.28.0](https://github.com/btnalit/NextTime-AI/compare/v0.27.0...v0.28.0) (2026-09-27)


### Features

* **web:** approvals as master-detail with a kit decision footer (console redesign P3-4) ([#333](https://github.com/btnalit/NextTime-AI/issues/333)) ([2cca6b5](https://github.com/btnalit/NextTime-AI/commit/2cca6b534051c82785efe610df063d64797d4a4d))
* **web:** tasks as master-detail, members on kit (console redesign P3-4) ([#336](https://github.com/btnalit/NextTime-AI/issues/336)) ([798e1b5](https://github.com/btnalit/NextTime-AI/commit/798e1b5309e121232e27ac98a3ad61e2ecf9976c))

## [0.27.0](https://github.com/btnalit/NextTime-AI/compare/v0.26.0...v0.27.0) (2026-09-26)


### Features

* **pi:** upgrade pi to 0.87.1 ([#329](https://github.com/btnalit/NextTime-AI/issues/329)) ([72f31ae](https://github.com/btnalit/NextTime-AI/commit/72f31ae79c23b663666fb3660f77f94c007814f5))
* **platform:** pi runtime card with one-click upgrade; images always built with real version labels ([#330](https://github.com/btnalit/NextTime-AI/issues/330)) ([ee79c6b](https://github.com/btnalit/NextTime-AI/commit/ee79c6b4b206d45140815a835770fd3ecedfeb60))

## [0.26.0](https://github.com/btnalit/NextTime-AI/compare/v0.25.0...v0.26.0) (2026-09-26)


### Features

* **web:** chat as three panes with the approved conversation design (console redesign P3-2) ([#325](https://github.com/btnalit/NextTime-AI/issues/325)) ([74dfddf](https://github.com/btnalit/NextTime-AI/commit/74dfddfd8a605496ce86400bf0d3c4c062b965da))
* **web:** design system v2 — brand scale, tinted neutrals, card depth, motion, separate dark theme ([#326](https://github.com/btnalit/NextTime-AI/issues/326)) ([45d51e3](https://github.com/btnalit/NextTime-AI/commit/45d51e39fe539c925f7320ca827aff22493a4706))
* **web:** my agent, systems and readiness match the approved design (console redesign P3-3) ([#324](https://github.com/btnalit/NextTime-AI/issues/324)) ([cc292df](https://github.com/btnalit/NextTime-AI/commit/cc292df1de5e0889f5343dd5ed671b63d945a827))

## [0.25.0](https://github.com/btnalit/NextTime-AI/compare/v0.24.0...v0.25.0) (2026-09-26)


### Features

* **web:** shell and kit match the approved design (console redesign P3-1) ([#320](https://github.com/btnalit/NextTime-AI/issues/320)) ([b9f4453](https://github.com/btnalit/NextTime-AI/commit/b9f4453f5b75c9853affc9fdd5f5cedceb077f30))


### Bug Fixes

* **kernel:** connector deny list counts in reachability; deny-list edits refresh agents; honest allow-list UI ([#321](https://github.com/btnalit/NextTime-AI/issues/321)) ([d51c464](https://github.com/btnalit/NextTime-AI/commit/d51c464778388af3fcd2626f5f91b1b37de89f2d))
* **kernel:** observing through a gate needs the gate in the Handle's scope (D4) ([#322](https://github.com/btnalit/NextTime-AI/issues/322)) ([0710465](https://github.com/btnalit/NextTime-AI/commit/0710465c77203bb2020195081577940f25ba8ee8))
* **web:** confirm before rebuilding entry containers; one language per runtime string ([#316](https://github.com/btnalit/NextTime-AI/issues/316)) ([70253b5](https://github.com/btnalit/NextTime-AI/commit/70253b5399d0ccdc63d4996d8817208c19dbc6c7))

## [0.24.0](https://github.com/btnalit/NextTime-AI/compare/v0.23.0...v0.24.0) (2026-09-26)


### Features

* **web:** chat status strip and "can my agent use it now" connect step (console redesign P2) ([#310](https://github.com/btnalit/NextTime-AI/issues/310)) ([02c7c0a](https://github.com/btnalit/NextTime-AI/commit/02c7c0a3e2e59ec7c0a5d2a73e1d58aa7d3df0fd))
* **web:** 系统与授权 — one page for systems, who can use them and why not (console redesign P2) ([#312](https://github.com/btnalit/NextTime-AI/issues/312)) ([86bb336](https://github.com/btnalit/NextTime-AI/commit/86bb336c6e10316a1ce38d0c0907c04e4fdd1751))

## [0.23.0](https://github.com/btnalit/NextTime-AI/compare/v0.22.0...v0.23.0) (2026-09-26)


### Features

* **kernel:** AgentProfile lists become exclusion lists; frozen allow-lists reset (console redesign D1/D2) ([#306](https://github.com/btnalit/NextTime-AI/issues/306)) ([6101f0a](https://github.com/btnalit/NextTime-AI/commit/6101f0a59e63eb1049a9131724c9f54b6bc7bdd2))
* **kernel:** per-system reachability for the entry agent — readiness, find_operations, prompt (console redesign M2–M4) ([#307](https://github.com/btnalit/NextTime-AI/issues/307)) ([e35762b](https://github.com/btnalit/NextTime-AI/commit/e35762b19eb45a45a430c78baad115519897ea3e))
* **web:** move Handle issuance to My Account and Members (console redesign D3) ([#305](https://github.com/btnalit/NextTime-AI/issues/305)) ([9b586cc](https://github.com/btnalit/NextTime-AI/commit/9b586cc9fc7b82c0affb99e8dd952b010ab7f4ab))


### Bug Fixes

* **ops:** backup retention and drills only count their own timestamped dumps ([#301](https://github.com/btnalit/NextTime-AI/issues/301)) ([ad0c88d](https://github.com/btnalit/NextTime-AI/commit/ad0c88dd2b119aa223b51c9ac353e33b7f6d30c1))

## [0.22.0](https://github.com/btnalit/NextTime-AI/compare/v0.21.0...v0.22.0) (2026-09-25)


### Features

* **web:** S8 W4 lane C — platform pages and journey ⑤ ([#299](https://github.com/btnalit/NextTime-AI/issues/299)) ([8b8b131](https://github.com/btnalit/NextTime-AI/commit/8b8b1317f06826389d5b9ef2c6a65b8c53421e17))
* **web:** S8 W4 lane D — 对话/图谱/目录余项 + 旅程② ([#297](https://github.com/btnalit/NextTime-AI/issues/297)) ([49bdb41](https://github.com/btnalit/NextTime-AI/commit/49bdb41abbac3cc99cad55b14c0cb294f054188d))


### Bug Fixes

* **kernel:** guard WorkerRun status writes against concurrent termination (leftover 90) ([#300](https://github.com/btnalit/NextTime-AI/issues/300)) ([b8d48d2](https://github.com/btnalit/NextTime-AI/commit/b8d48d29349c8bb7e9c6d162579d0211cb1226a4))
* **ops:** S8 W5 lane C — 运维遗留收尾（遗留 58/59/60/61/62/63/65/76/77） ([#296](https://github.com/btnalit/NextTime-AI/issues/296)) ([a5630f1](https://github.com/btnalit/NextTime-AI/commit/a5630f105b07c8ecd86832f2f71cc8082bf9301c))

## [0.21.0](https://github.com/btnalit/NextTime-AI/compare/v0.20.0...v0.21.0) (2026-09-25)


### Features

* **kernel:** grant_capability no longer accepts scope ([#288](https://github.com/btnalit/NextTime-AI/issues/288)) ([615372f](https://github.com/btnalit/NextTime-AI/commit/615372fcc5e2f33fbb590874c166ac0641fc5d55))
* **kernel:** worker artifact durability and gate-observation write-back (leftover 74/75) ([#290](https://github.com/btnalit/NextTime-AI/issues/290)) ([0db3933](https://github.com/btnalit/NextTime-AI/commit/0db39333da669d64428cee5d4e4dd034e4e58cdb))
* **web:** S8 W4 lane B — governance and access gaps ([#292](https://github.com/btnalit/NextTime-AI/issues/292)) ([72c66bf](https://github.com/btnalit/NextTime-AI/commit/72c66bf8386240325975aee9a46360cba7591624))
* **web:** S8 W4-A 溯源与图谱 — graph freshness, epistemic actions, journey 4 ([#291](https://github.com/btnalit/NextTime-AI/issues/291)) ([bbed773](https://github.com/btnalit/NextTime-AI/commit/bbed773e2b5bfc516e4dbe473d647e9dcc5699c7))


### Bug Fixes

* **kernel:** task status guards, action_update chat pinning, roll_entry_containers race, agent-host touch prune (S8 W5 lane B) ([#293](https://github.com/btnalit/NextTime-AI/issues/293)) ([2cf2199](https://github.com/btnalit/NextTime-AI/commit/2cf2199d45a034bb0fa1fd53d0b20ba024d7917e))

## [0.20.0](https://github.com/btnalit/NextTime-AI/compare/v0.19.0...v0.20.0) (2026-09-25)


### Features

* **kernel:** discard and expire drafts; ops-runner template requests actions (S8 W3 K2, leftovers 82/84) ([#280](https://github.com/btnalit/NextTime-AI/issues/280)) ([8fab6a2](https://github.com/btnalit/NextTime-AI/commit/8fab6a2f2287b2728934434acd90cee941ccfecf))
* **kernel:** refresh Operation governance from the gate manifest, edit descriptions, truncate gate output (S8 W3 K1, leftovers 79/81/75) ([#282](https://github.com/btnalit/NextTime-AI/issues/282)) ([32f8f84](https://github.com/btnalit/NextTime-AI/commit/32f8f849aa2a289a790b50d4c4e97c2b5e944611))
* **web:** S8 W3 F1 — 组件地基收尾、PI1、遗留 85 文案、仅打包 woff2 ([#281](https://github.com/btnalit/NextTime-AI/issues/281)) ([8cc181a](https://github.com/btnalit/NextTime-AI/commit/8cc181a33045b208335013ce5bbc12fbb1d3aae1))

## [0.19.0](https://github.com/btnalit/NextTime-AI/compare/v0.18.0...v0.19.0) (2026-09-25)


### Features

* **web:** grant and connect half of journey 1 (S8 W2-U1, audit J2-J6/SY1-SY4/R5/U2/U5/L4/AX1) ([#269](https://github.com/btnalit/NextTime-AI/issues/269)) ([ca55814](https://github.com/btnalit/NextTime-AI/commit/ca55814e23b3492191eb9b433b73d750dd0e3b3a))
* **web:** Worker 编辑器选择器与模板，Workers 标签页入口/Worker 分区（S8 W2 U2, J7/R6/CW1/CW2） ([#272](https://github.com/btnalit/NextTime-AI/issues/272)) ([269185a](https://github.com/btnalit/NextTime-AI/commit/269185ac93ab6471a7429d9f7e9191f94a4e8ddf))
* **web:** 执行就绪 card + 控制塔费用/需要人处理 (J1/O1) ([#273](https://github.com/btnalit/NextTime-AI/issues/273)) ([62a09a5](https://github.com/btnalit/NextTime-AI/commit/62a09a579cd6f2e3749fa3b02a7062beae09833b))
* Worker 目录「我的草稿」——草稿保存后找得回了（audit R6） ([#274](https://github.com/btnalit/NextTime-AI/issues/274)) ([c9016fc](https://github.com/btnalit/NextTime-AI/commit/c9016fcf138e4d5903d50c8f62d04d48fa23cedf))


### Bug Fixes

* **kernel:** execution readiness requires a Worker that reaches a gate ([#276](https://github.com/btnalit/NextTime-AI/issues/276)) ([6aba179](https://github.com/btnalit/NextTime-AI/commit/6aba179588b22eafe4d8c73ea916cf2ac9206d11))

## [0.18.0](https://github.com/btnalit/NextTime-AI/compare/v0.17.0...v0.18.0) (2026-09-24)


### Features

* **web:** finish missing translations (S8 W1-A12, batch design review round 2) ([#267](https://github.com/btnalit/NextTime-AI/issues/267)) ([4f04810](https://github.com/btnalit/NextTime-AI/commit/4f048105dcda25d5fbe9397d5d2e342d2779c76c))
* **web:** no internal terms or raw enum values on screen (S8 W1-A10, audit S14) + i18n remainder ([#263](https://github.com/btnalit/NextTime-AI/issues/263)) ([aad6cba](https://github.com/btnalit/NextTime-AI/commit/aad6cba3d7eaf0ec1807ae95a6cf6f1b0ca2a367))


### Bug Fixes

* **web:** console layout rules - one primary, governed chips, section shells, drawer structure (S8 W1-A11, audit L2/L3/L5/L8) ([#266](https://github.com/btnalit/NextTime-AI/issues/266)) ([5bb84ef](https://github.com/btnalit/NextTime-AI/commit/5bb84ef786549528f8b967b711556585d30784a8))

## [0.17.0](https://github.com/btnalit/NextTime-AI/compare/v0.16.2...v0.17.0) (2026-09-24)


### Features

* **kernel:** S8 W1-C read-model capabilities (execution_readiness, resolve_refs, pagination, leftover 48) ([#243](https://github.com/btnalit/NextTime-AI/issues/243)) ([a6a071f](https://github.com/btnalit/NextTime-AI/commit/a6a071ffb7134393b5f0d7a7023a7601b7ea23ae))
* **kernel:** S8 W2-K1 entry prompt contract, find_* matching, invoke_worker gate names, Operation descriptions ([#249](https://github.com/btnalit/NextTime-AI/issues/249)) ([83ba4ea](https://github.com/btnalit/NextTime-AI/commit/83ba4eab8101585a1e8013228387f76d9d562947))
* **web+kernel:** kit RefChip backed by resolve_refs - no raw ids in the console (S8 W1-A6, audit S10) ([#256](https://github.com/btnalit/NextTime-AI/issues/256)) ([c57041a](https://github.com/btnalit/NextTime-AI/commit/c57041a3752534cb2a49c53899df71a4aaa257d6))
* **web:** chat Markdown rendering + zh-CN time formatter (S8 W1-A2, audit C2/S9/PW1) ([#246](https://github.com/btnalit/NextTime-AI/issues/246)) ([be5099f](https://github.com/btnalit/NextTime-AI/commit/be5099f480c4cedda416407b290cd674f12bd436))
* **web:** Chinese-first UI with an English switch — t(zh, en) + codemod (S8 W1-A9, audit S4 / S7) ([#259](https://github.com/btnalit/NextTime-AI/issues/259)) ([b85a896](https://github.com/btnalit/NextTime-AI/commit/b85a8966edeb5c9825408d3b667cefdbb13e2a0f))
* **web:** kit confirm anchored to its trigger (S8 W1-A7, audit S13 / RT2) ([#257](https://github.com/btnalit/NextTime-AI/issues/257)) ([db5b3db](https://github.com/btnalit/NextTime-AI/commit/db5b3db68d2bb60912bc9c52870c0af205fcf240))
* **web:** kit PageHeader with breadcrumbs from one nav source; cascade-layer fix (S8 W1-A1) ([#245](https://github.com/btnalit/NextTime-AI/issues/245)) ([05ef343](https://github.com/btnalit/NextTime-AI/commit/05ef3437f4de96a5a4f5cd61aa19a5ef109af702))
* **web:** narrow-screen navigation + chat top bar (S8 W1-A3, audit S2/C3) ([#248](https://github.com/btnalit/NextTime-AI/issues/248)) ([a40bf9e](https://github.com/btnalit/NextTime-AI/commit/a40bf9ed9238e02164a44f01ae78e2cd60b4b49f))
* **web:** responsive data table + six-list cursor paging (S8 W1-A4, audit S3) ([#252](https://github.com/btnalit/NextTime-AI/issues/252)) ([39a4307](https://github.com/btnalit/NextTime-AI/commit/39a4307f34ae85b3c0eb406f830f4109f7d6caea))
* **web:** tailwind v4 + radix kit foundation on §5.9 tokens (S8 W1-A0) ([#241](https://github.com/btnalit/NextTime-AI/issues/241)) ([156e564](https://github.com/btnalit/NextTime-AI/commit/156e56465b6823980c9781d679713b2899074189))


### Bug Fixes

* **kernel:** enable_gate_instance links an existing Gatekeeper by endpoint (S8 W2-K2, leftover 73) ([#251](https://github.com/btnalit/NextTime-AI/issues/251)) ([4542e8e](https://github.com/btnalit/NextTime-AI/commit/4542e8e595f72102fc1b26addabd211f2ceb92ce))
* **web:** text tokens meet 4.5:1 on every surface, 12 px floor, 36 px hit areas (S8 W1-A8, audit S5 / S6 / S8) ([#255](https://github.com/btnalit/NextTime-AI/issues/255)) ([40808b0](https://github.com/btnalit/NextTime-AI/commit/40808b02751f32b2d434bb4de6bdb189f95e4285))


### Performance Improvements

* **web:** lazy-load routed pages with a shared boundary and vendor chunk (S8 W1-A5, leftover 49) ([#250](https://github.com/btnalit/NextTime-AI/issues/250)) ([33e6889](https://github.com/btnalit/NextTime-AI/commit/33e6889cd72330cd0624aa2749e98dbc460380ca))

## [0.16.2](https://github.com/btnalit/NextTime-AI/compare/v0.16.1...v0.16.2) (2026-09-23)


### Bug Fixes

* **scripts:** accept_s3 private token in its own subdirectory; STATUS for v0.16.1 and leftovers 64–69 ([#235](https://github.com/btnalit/NextTime-AI/issues/235)) ([92ac887](https://github.com/btnalit/NextTime-AI/commit/92ac88749851ec7c6e6d93d191de11ebe9a959c8))
* worker-supervisor reads images through a dedicated read-only socket proxy (v0.16.2) ([#237](https://github.com/btnalit/NextTime-AI/issues/237)) ([b8fbbec](https://github.com/btnalit/NextTime-AI/commit/b8fbbec1c82254045428dc2ad06ca87fb6f08616))

## [0.16.1](https://github.com/btnalit/NextTime-AI/compare/v0.16.0...v0.16.1) (2026-09-23)


### Bug Fixes

* v0.16.1 post-merge review — runtime image allowlist, task status race, provider key cleanup, module install lock ([#233](https://github.com/btnalit/NextTime-AI/issues/233)) ([7db5255](https://github.com/btnalit/NextTime-AI/commit/7db5255e2cd6191f083906123ce43286a06570c9))

## [0.16.0](https://github.com/btnalit/NextTime-AI/compare/v0.15.0...v0.16.0) (2026-09-23)


### Features

* **console:** runtime layer and platform status pages; platform default entry model (S7-E web, P-C / P-D) ([#230](https://github.com/btnalit/NextTime-AI/issues/230)) ([bc1f99a](https://github.com/btnalit/NextTime-AI/commit/bc1f99a49d51bbe9830f27aa04699fa4f93d1794))
* **modules:** module index, list / install / upgrade / default modules, modules page (S7-D, P-B2b) ([#227](https://github.com/btnalit/NextTime-AI/issues/227)) ([d6596d1](https://github.com/btnalit/NextTime-AI/commit/d6596d1b8d85109dc8dc5d009dfad0bdd2fdf161))
* **runtime:** active runtime image, image inventory, rollback, platform status (S7-E backend, P-C) ([#229](https://github.com/btnalit/NextTime-AI/issues/229)) ([e45d740](https://github.com/btnalit/NextTime-AI/commit/e45d7403229d9e18f0ec4fe07a9d8ea8cbe0ddc3))


### Bug Fixes

* **scripts:** drill-upgrade handles the models/ and llm-proxy/ layout both ways; release §6 rows for 0030–0032 ([#226](https://github.com/btnalit/NextTime-AI/issues/226)) ([a2bd821](https://github.com/btnalit/NextTime-AI/commit/a2bd8217c4e75026b055b512800eecd4528b2ac6))

## [0.15.0](https://github.com/btnalit/NextTime-AI/compare/v0.14.0...v0.15.0) (2026-09-22)


### Features

* **llm-proxy:** console-managed provider keys; models.json in its own directory (S7-A) ([#224](https://github.com/btnalit/NextTime-AI/issues/224)) ([8f841b3](https://github.com/btnalit/NextTime-AI/commit/8f841b3ab35d186ff065a695f65c79537fb85af4))


### Bug Fixes

* **agent-host,platform-extension,kernel:** runtime robustness — leftovers 46 / 55 / 56 / 47 (S7-B) ([#222](https://github.com/btnalit/NextTime-AI/issues/222)) ([658dc02](https://github.com/btnalit/NextTime-AI/commit/658dc02737497c98dd63e9317ac66d589e02bcbe))
* CLI purge always audits, hermetic reaper test, chat undo refresh — leftovers 54 / 51 / 57 (S7-C) ([#221](https://github.com/btnalit/NextTime-AI/issues/221)) ([34e5bd4](https://github.com/btnalit/NextTime-AI/commit/34e5bd40d8cafa0a030ad9fc5c8b983d2ca6135e))

## [0.14.0](https://github.com/btnalit/NextTime-AI/compare/v0.13.2...v0.14.0) (2026-09-22)


### Features

* **console:** S6 控制台完善 — 视觉体系、遗留 41–44、对话 / 治理 / 供应商 / 接入 / 图谱页 ([#217](https://github.com/btnalit/NextTime-AI/issues/217)) ([b4c10a3](https://github.com/btnalit/NextTime-AI/commit/b4c10a3b9b9face1eaae2060ed31e0161b83d5ce))

## [0.13.2](https://github.com/btnalit/NextTime-AI/compare/v0.13.1...v0.13.2) (2026-09-18)


### Bug Fixes

* **kernel:** report_task_result records and skips pre-write refusals per entry (leftover 30, remaining no_result class) ([#211](https://github.com/btnalit/NextTime-AI/issues/211)) ([32700f4](https://github.com/btnalit/NextTime-AI/commit/32700f45bab326c045285ee5a528c8f781408405))

## [0.13.1](https://github.com/btnalit/NextTime-AI/compare/v0.13.0...v0.13.1) (2026-09-18)


### Bug Fixes

* **kernel:** report_task_result keeps the contract when the ontology refuses one fact (leftover 30, second root cause) ([#208](https://github.com/btnalit/NextTime-AI/issues/208)) ([990fecb](https://github.com/btnalit/NextTime-AI/commit/990fecb6dcd95b30692371b39f90d1a138d50a49))
* **scripts:** demo.sh connects the gate and publishes the Worker before the first chat turn ([#210](https://github.com/btnalit/NextTime-AI/issues/210)) ([0e3af12](https://github.com/btnalit/NextTime-AI/commit/0e3af1292b75ad323bafb208c466726562f67130))

## [0.13.0](https://github.com/btnalit/NextTime-AI/compare/v0.12.0...v0.13.0) (2026-09-18)


### Features

* **scripts:** S5.7 report-usage.sh + post-release real-model regression routine ([#202](https://github.com/btnalit/NextTime-AI/issues/202)) ([d41478e](https://github.com/btnalit/NextTime-AI/commit/d41478e384f2ac94c061c74350d7d1b35d078e8a))
* **scripts:** S5.8 drill-install / drill-upgrade + release.md migration reversibility ([#205](https://github.com/btnalit/NextTime-AI/issues/205)) ([53ed124](https://github.com/btnalit/NextTime-AI/commit/53ed1249a923758e986197f72c2a6535831142b6))
* **scripts:** S5.8 make demo — ephemeral workspace, collector, three questions, Markdown result ([#204](https://github.com/btnalit/NextTime-AI/issues/204)) ([3fc8ebf](https://github.com/btnalit/NextTime-AI/commit/3fc8ebf726467fd0a6af9b8173e4ca011b13c673))


### Bug Fixes

* **kernel:** widen the FakeAgentRuntime ws test's metadata wait to 12s (leftover 25 recurrence) ([#206](https://github.com/btnalit/NextTime-AI/issues/206)) ([503308f](https://github.com/btnalit/NextTime-AI/commit/503308fc6a91baf6a471ffcedec54e9e349075c5))

## [0.12.0](https://github.com/btnalit/NextTime-AI/compare/v0.11.0...v0.12.0) (2026-09-18)


### Features

* **kernel:** S5.3 — data and code separated: idempotent register_source, ephemeral workspaces, domain packs from the host config dir ([#195](https://github.com/btnalit/NextTime-AI/issues/195)) ([70cfc0a](https://github.com/btnalit/NextTime-AI/commit/70cfc0a1c301053052a40e71ef5639b68751b28e))
* **kernel:** S5.5 — list_action_requests + console approval history (leftover 21); Explorer session leftover 31 verified closed ([#197](https://github.com/btnalit/NextTime-AI/issues/197)) ([98ab4d7](https://github.com/btnalit/NextTime-AI/commit/98ab4d7447cbaac2c39f7bd11a6d6e3b40cc3e75))


### Bug Fixes

* **kernel:** assertFact re-reads until the identity's chain tip is visible (leftover 24, core 0029) ([#198](https://github.com/btnalit/NextTime-AI/issues/198)) ([af05598](https://github.com/btnalit/NextTime-AI/commit/af05598e78c0dc1c1908cc4086fdc79ab684edd0))
* **kernel:** millisecond-truncated keyset cursors for query_decisions / list_conflicts; no concurrent queries on one pg client (leftovers 23, 34) ([#199](https://github.com/btnalit/NextTime-AI/issues/199)) ([c1e8558](https://github.com/btnalit/NextTime-AI/commit/c1e85581a18afa413ff43b882e4f25f110396082))
* **kernel:** S5.6 — queued spawn_lost sweep + I-S5-3, await_decision routing (leftover 30), chaos script, flaky-test timeouts (leftovers 25, 40) ([#200](https://github.com/btnalit/NextTime-AI/issues/200)) ([1015904](https://github.com/btnalit/NextTime-AI/commit/10159046035996d627e41b16e899f913b72cb8c6))

## [0.11.0](https://github.com/btnalit/NextTime-AI/compare/v0.10.1...v0.11.0) (2026-09-18)


### Features

* **kernel:** S5.1 — I2 enforced at the Link write point (ontology_violation), workspace reject / warn policy ([#191](https://github.com/btnalit/NextTime-AI/issues/191)) ([07bdf29](https://github.com/btnalit/NextTime-AI/commit/07bdf2900bb5126ffb70b54699a8da45bf452d17))
* **kernel:** S5.2 — Fact freshness, not_reobserved observation window, gate observations name their Source ([#193](https://github.com/btnalit/NextTime-AI/issues/193)) ([b00ddb7](https://github.com/btnalit/NextTime-AI/commit/b00ddb71b309ffc031ea2887ca445e2a1449de74))
* **web:** S5.1 — ontology-enforcement switch (reject / warn) in the platform workspace drawer ([#192](https://github.com/btnalit/NextTime-AI/issues/192)) ([211bd2f](https://github.com/btnalit/NextTime-AI/commit/211bd2f7f2411a8ef269db7d56b654ef9bad4619))


### Bug Fixes

* **compose:** read_only + cap_drop + no-new-privileges for postgres, both packaged gates, gate-host and caddy (leftover 20) ([#188](https://github.com/btnalit/NextTime-AI/issues/188)) ([ea94444](https://github.com/btnalit/NextTime-AI/commit/ea944440402603888700f585e7a8372f091db065))
* **kernel:** create_connection refuses platform-catalog gate addresses (leftover 36) ([#186](https://github.com/btnalit/NextTime-AI/issues/186)) ([4d19a1b](https://github.com/btnalit/NextTime-AI/commit/4d19a1b11906c49213e1485146f034adc56b3010))
* **prompts:** S5.4 — prompts and tool descriptions match their contracts; prompt-contract guard; fake-llm rejects non-object tool schemas ([#190](https://github.com/btnalit/NextTime-AI/issues/190)) ([57d6388](https://github.com/btnalit/NextTime-AI/commit/57d6388c62c6c64988cc0a01050787b07b24320e))
* **worker-supervisor:** reconcile() unions the egress deny label with the registered list; drift folds into recreate (leftover 22) ([#187](https://github.com/btnalit/NextTime-AI/issues/187)) ([7c9d7d9](https://github.com/btnalit/NextTime-AI/commit/7c9d7d964917acdf80bf3838bc8d9ee24d9c2b28))

## [0.10.1](https://github.com/btnalit/NextTime-AI/compare/v0.10.0...v0.10.1) (2026-09-16)


### Bug Fixes

* **kernel:** idle pool-client errors never crash the process; deterministic isolated-db teardown ([#183](https://github.com/btnalit/NextTime-AI/issues/183)) ([322a882](https://github.com/btnalit/NextTime-AI/commit/322a8824fffc13bf207889dcd155e6eaff0c6e35))

## [0.10.0](https://github.com/btnalit/NextTime-AI/compare/v0.9.0...v0.10.0) (2026-09-12)


### Features

* **gates:** generic gate host with page-direct credential entry (P-B2a) ([#179](https://github.com/btnalit/NextTime-AI/issues/179)) ([b22b8df](https://github.com/btnalit/NextTime-AI/commit/b22b8dfc9a55250f0564d1a1b7ab85a119e94396))

## [0.9.0](https://github.com/btnalit/NextTime-AI/compare/v0.8.0...v0.9.0) (2026-09-12)


### Features

* **platform:** P-B1 门与集成目录 — gate self-announce, connectors three-state, gate instances, per-Operation disable, MCP trust, external runtimes ([#175](https://github.com/btnalit/NextTime-AI/issues/175)) ([bab44d8](https://github.com/btnalit/NextTime-AI/commit/bab44d83a21761da81bac14fefaf8b92541c76b0))

## [0.8.0](https://github.com/btnalit/NextTime-AI/compare/v0.7.0...v0.8.0) (2026-09-12)


### Features

* **platform:** P-A2 使用面收口 — workspace configuration, allowed-model cap, instanceInstructions, per-chat pi session ([#171](https://github.com/btnalit/NextTime-AI/issues/171)) ([7f7223a](https://github.com/btnalit/NextTime-AI/commit/7f7223ad8ccd45f2f79ffb4b303285cfebf6d706))

## [0.7.0](https://github.com/btnalit/NextTime-AI/compare/v0.6.0...v0.7.0) (2026-09-11)


### Features

* **platform:** P-A1 — pre-created admin, platform plane (users, settings, overview, audit), use/manage/maintain console ([#168](https://github.com/btnalit/NextTime-AI/issues/168)) ([84f6e9c](https://github.com/btnalit/NextTime-AI/commit/84f6e9c9580b0c8a3661893d6ba70c81c82f7075))

## [0.6.0](https://github.com/btnalit/NextTime-AI/compare/v0.5.1...v0.6.0) (2026-09-11)


### Features

* platform users directory and password login (S4.1) ([#164](https://github.com/btnalit/NextTime-AI/issues/164)) ([d3e9768](https://github.com/btnalit/NextTime-AI/commit/d3e9768ba664f02e9b9c580552c089bda7fbafe8))

## [0.5.1](https://github.com/btnalit/NextTime-AI/compare/v0.5.0...v0.5.1) (2026-09-11)


### Bug Fixes

* **kernel:** log outbox delivery failures with row context (leftover 27) ([#159](https://github.com/btnalit/NextTime-AI/issues/159)) ([bd880f5](https://github.com/btnalit/NextTime-AI/commit/bd880f5fc593300510f610a71685aacf378c9526))
* **runtime:** entry self-check proxied probe is a warning, not fatal (leftover 29) ([#160](https://github.com/btnalit/NextTime-AI/issues/160)) ([770c4e4](https://github.com/btnalit/NextTime-AI/commit/770c4e43653adcc5ce2160f4302754e3d603f968))

## [0.5.0](https://github.com/btnalit/NextTime-AI/compare/v0.4.3...v0.5.0) (2026-09-11)


### Features

* **accept:** --real &lt;provider/model&gt; mode for S2/S3 with outcome-judged repeated scenarios and tool-call outcome counts ([#156](https://github.com/btnalit/NextTime-AI/issues/156)) ([6aa9903](https://github.com/btnalit/NextTime-AI/commit/6aa99039c6b9bddc728b57665edb68d76c2f80df))
* **agent-host:** report tool-call outcomes end to end and count them in the acceptance driver ([#155](https://github.com/btnalit/NextTime-AI/issues/155)) ([19e0fd2](https://github.com/btnalit/NextTime-AI/commit/19e0fd22b730b36cfc7c30f10cc0fea552c8db5b))
* **explorer:** authenticate Explorer calls by the caller's own session; caddy holds no Explorer key ([#153](https://github.com/btnalit/NextTime-AI/issues/153)) ([790ea0d](https://github.com/btnalit/NextTime-AI/commit/790ea0db7df9af5fe18c58a1e35b495266438752))


### Bug Fixes

* **collector:** depends_on edge targets use the service name only, not the compose &lt;service&gt;:&lt;condition&gt;:&lt;required&gt; label entry ([#157](https://github.com/btnalit/NextTime-AI/issues/157)) ([32e2d01](https://github.com/btnalit/NextTime-AI/commit/32e2d0149dca1f64a4613ce053627c10e44d4024))
* **kernel:** compare capability grant resource ids as text so a non-uuid resource scope cannot abort holder and approver checks ([#152](https://github.com/btnalit/NextTime-AI/issues/152)) ([7c8bb03](https://github.com/btnalit/NextTime-AI/commit/7c8bb036b0314e6a278c99132ac29c60ae5e80b0))

## [0.4.3](https://github.com/btnalit/NextTime-AI/compare/v0.4.2...v0.4.3) (2026-09-10)


### Bug Fixes

* **accept:** switch to the fake provider through a compose override, never the production config ([#146](https://github.com/btnalit/NextTime-AI/issues/146)) ([e010836](https://github.com/btnalit/NextTime-AI/commit/e0108367542c5e9585520666eb5614fe0bd4d279))

## [0.4.2](https://github.com/btnalit/NextTime-AI/compare/v0.4.1...v0.4.2) (2026-09-10)


### Bug Fixes

* **kernel:** worker result facts are workspace-visible, transcript stays a private source ([#142](https://github.com/btnalit/NextTime-AI/issues/142)) ([85d0eea](https://github.com/btnalit/NextTime-AI/commit/85d0eea5d7a74a93d7350669e511303858c59f0a))

## [0.4.1](https://github.com/btnalit/NextTime-AI/compare/v0.4.0...v0.4.1) (2026-09-10)


### Bug Fixes

* **kernel:** entry Handle ceiling narrowed by the on-behalf-of role at issuance (W5.5, leftover 18) ([#138](https://github.com/btnalit/NextTime-AI/issues/138)) ([2d4ad07](https://github.com/btnalit/NextTime-AI/commit/2d4ad07bbe420340fd0b74e642f4d4601220e78a))
* **kernel:** serialize concurrent first assertions of one Fact identity (W5.5, leftover 17) ([#140](https://github.com/btnalit/NextTime-AI/issues/140)) ([5b48430](https://github.com/btnalit/NextTime-AI/commit/5b48430ae8ffbfab7ac74cd96634c026c874d841))
* **kernel:** Worker runs are their own epistemic Source; contradicting runs open a Conflict (W5.5, leftover 16) ([#137](https://github.com/btnalit/NextTime-AI/issues/137)) ([c283d0e](https://github.com/btnalit/NextTime-AI/commit/c283d0e2831333b7919afad33163e1a094d870b8))

## [0.4.0](https://github.com/btnalit/NextTime-AI/compare/v0.3.0...v0.4.0) (2026-09-10)


### Features

* **kernel:** explain narrows to the Fact's own Observation, search gains limit/cursor pagination ([#132](https://github.com/btnalit/NextTime-AI/issues/132)) ([#133](https://github.com/btnalit/NextTime-AI/issues/133)) ([9501936](https://github.com/btnalit/NextTime-AI/commit/950193673468673bf5919fb53992d615f9e7ebeb))
* **kernel:** retire create_task capability (W5, leftover [#3](https://github.com/btnalit/NextTime-AI/issues/3)) ([#131](https://github.com/btnalit/NextTime-AI/issues/131)) ([c502561](https://github.com/btnalit/NextTime-AI/commit/c50256192d9b2e3b7ab949a81aae5f07efad9065))


### Bug Fixes

* **accept-s2:** fake-llm self-test fixtures match wire shapes; self-test runs in CI ([#129](https://github.com/btnalit/NextTime-AI/issues/129)) ([2f9be38](https://github.com/btnalit/NextTime-AI/commit/2f9be38df6946f81569b37b4b4e9d78aa136d736))

## [0.3.0](https://github.com/btnalit/NextTime-AI/compare/v0.2.0...v0.3.0) (2026-09-09)


### Features

* **caddy:** build the Explorer bundle inside the caddy image build ([48ecb1b](https://github.com/btnalit/NextTime-AI/commit/48ecb1bf5ba6f5df75ac0548b2bcc087f816d072))
* **kernel:** implement create_task capability (create-only, no spawn) ([46cf5d7](https://github.com/btnalit/NextTime-AI/commit/46cf5d7672be48d3cfd5527b7f9ba9900da1b2e4))
* **scripts:** S3.10 operational drills as scripts ([2c8702c](https://github.com/btnalit/NextTime-AI/commit/2c8702c8f6db22b0174d9ca2260d5ceaff71f56a))
* **scripts:** S3.9 accept_s3.sh — S3 acceptance script ([04cf26e](https://github.com/btnalit/NextTime-AI/commit/04cf26e8ac9388dfe72d2bc5e5cd04ac9a347dba))
* W4 closeout — accept_s3.sh, create_task, Explorer-in-caddy build, S3.10 drills ([2ca38c6](https://github.com/btnalit/NextTime-AI/commit/2ca38c6a4b7d095dfc7507281ff6a1da868b46cf))


### Bug Fixes

* **accept-s3:** pass required 'query' to search in collector steps ([ecbc4bc](https://github.com/btnalit/NextTime-AI/commit/ecbc4bc952ed86c5fd790552d531d6157825d199))
* **accept-s3:** pass required 'query' to search in collector steps ([e8ec044](https://github.com/btnalit/NextTime-AI/commit/e8ec04496da03b27dfc71a8133ce409525d9ce9f))
* **accept:** flush driver stdout before process.exit ([0994f15](https://github.com/btnalit/NextTime-AI/commit/0994f1542f4316136d4045247c0a8805d29155d7))
* **fake-llm:** S3 dependency scenario sends required 'query' to search ([2fd2b7d](https://github.com/btnalit/NextTime-AI/commit/2fd2b7dd3f8d3d89f75ef05b45e4fb76c1604ce4))

## [0.2.0](https://github.com/btnalit/NextTime-AI/compare/v0.1.0...v0.2.0) (2026-09-09)


### Features

* **accept-s2:** fixture MCP server + connect-mcp-* acceptance step (S3.12) ([ee72386](https://github.com/btnalit/NextTime-AI/commit/ee723867f25dec54b0b6854c6d24046690be25aa))
* **accept-s2:** S2.12 acceptance script, fixtures, and generic ssh/http gates ([c7c30f2](https://github.com/btnalit/NextTime-AI/commit/c7c30f2c8afe652c2285c71160811003dca918cb))
* **accept-s2:** S2.12 acceptance script, fixtures, and generic ssh/http gates ([d0ca3bd](https://github.com/btnalit/NextTime-AI/commit/d0ca3bda3f94b640223e131d16a7c9ac7bdeb6bc))
* **agent-host,kernel,llm-proxy:** S1.5b agent-host event bridge + real AgentRuntime ([068a2e6](https://github.com/btnalit/NextTime-AI/commit/068a2e67e36d96af4caf7495dd898c9731e9671e))
* **agent-host,kernel,llm-proxy:** S1.5b agent-host event bridge + real AgentRuntime ([884d764](https://github.com/btnalit/NextTime-AI/commit/884d764b327dcbd088d878a06fbdf754452b6bf2))
* **agent-host:** thread skillsInline from startTurn through to resident spawn (S3.13) ([569407f](https://github.com/btnalit/NextTime-AI/commit/569407faad0718a9560a875e8a277e4fd9e90041))
* **consumers:** wire-contract conventions — platform-extension, web, fake-llm, accept scripts, docs ([75d552f](https://github.com/btnalit/NextTime-AI/commit/75d552f49299cd49d2ccce4814c06f18cb75f4a6))
* **deploy:** S2.9 worker-mode entrypoint.sh self-check (I9/I10) ([ff2a7cc](https://github.com/btnalit/NextTime-AI/commit/ff2a7cc7baae93dec45c7f679921c67b48b1a628))
* **e8:** caddy TLS termination and static/reverse-proxy routing ([51fdff5](https://github.com/btnalit/NextTime-AI/commit/51fdff51939919f919f338d33d789a9e7c14fb7b))
* **egress-proxy:** deny private-network name suffixes by name ([1f924ab](https://github.com/btnalit/NextTime-AI/commit/1f924ab4a5ce31ee749bad09cafd43b0db5db27e))
* **egress-proxy:** deny private-network name suffixes by name, plus EGRESS_DENY_HOST_SUFFIXES ([bc14c0b](https://github.com/btnalit/NextTime-AI/commit/bc14c0bc9e6c10069ecf0b617de3995191515166))
* **egress-proxy:** EGRESS_TRUSTED_RESOLVED_CIDRS for fake-IP transparent-proxy networks ([dae07f7](https://github.com/btnalit/NextTime-AI/commit/dae07f78896f1d282c1d15861f27b82a9cb4cf66))
* **egress-proxy:** EGRESS_TRUSTED_RESOLVED_CIDRS for transparent-proxy (fake-IP) networks ([46b333a](https://github.com/btnalit/NextTime-AI/commit/46b333a4f9f31f8b7ef91c2ddf2d796d26f5cc0c))
* **gatekeeper-base:** /gate/apply, /gate/revert idempotencyKey -&gt; actionRequestId ([55eefe4](https://github.com/btnalit/NextTime-AI/commit/55eefe473379a2f3740c7e3d39a29940b29fca06))
* **gatekeeper-base:** GATE_TLS_CA_FILE / GATE_TLS_SERVERNAME (debt [#14](https://github.com/btnalit/NextTime-AI/issues/14), replaces NODE_TLS_REJECT_UNAUTHORIZED=0) ([b6da366](https://github.com/btnalit/NextTime-AI/commit/b6da366c749c1517c5ba315ce1e8bed8ecbcaf1c))
* **gatekeeper-base:** GATE_TLS_CA_FILE / GATE_TLS_SERVERNAME instead of NODE_TLS_REJECT_UNAUTHORIZED=0 ([153e8ef](https://github.com/btnalit/NextTime-AI/commit/153e8ef07ce51a589099d879af064670cea9645c))
* **gatekeeper:** require Authorization: Bearer &lt;token&gt; on every /gate/* route ([553e83f](https://github.com/btnalit/NextTime-AI/commit/553e83fa5a35d8d57972e870ae32d8f70843ebc1))
* get_operation_stats capability + enabledWorkerDefinitions runtime enforcement ([f2b8c64](https://github.com/btnalit/NextTime-AI/commit/f2b8c6428179ef16b4887066d3ca661c7d428528))
* **kernel,scripts:** S1.10 acceptance script + POST /internal/egress ([ea782a3](https://github.com/btnalit/NextTime-AI/commit/ea782a3fdcd69ac0c195c733f9cd2a5762a996d9))
* **kernel,scripts:** S1.10 acceptance script + POST /internal/egress ([1a7c928](https://github.com/btnalit/NextTime-AI/commit/1a7c92860bbe5a713da4cc101cdbf9cebd5f35fe))
* **kernel,web:** add get_operation_stats capability (S3.12 catalog usage) ([ea61d58](https://github.com/btnalit/NextTime-AI/commit/ea61d589d44a623745afece3f77a98778cc7af56))
* **kernel:** agent-kind principals for WorkerDefinitions, replacing viaAgent ([aca3122](https://github.com/btnalit/NextTime-AI/commit/aca3122c10e2bf9c0ddecbdb367e7e09e935dea6))
* **kernel:** agent-kind principals for WorkerDefinitions, replacing viaAgent ([cd89a4a](https://github.com/btnalit/NextTime-AI/commit/cd89a4ab2ceee849858ed125e7fd4a565878c64c))
* **kernel:** enforce AgentProfile.enabledWorkerDefinitions in find_workers/invoke_worker (S3.13 gap) ([98ac2a5](https://github.com/btnalit/NextTime-AI/commit/98ac2a5b2158bf2af568fcb3237031e41b638606))
* **kernel:** get_workspace exposes the resolved caller; list_operations gains gatekeeperId ([dfaa49b](https://github.com/btnalit/NextTime-AI/commit/dfaa49be86f70376d6040d43f566389f6a776d70))
* **kernel:** implement issue_handle capability (W2-B / S3.6 slice 1) ([866866a](https://github.com/btnalit/NextTime-AI/commit/866866ab98e9bd8a69f566c0728ab64f95211097))
* **kernel:** llm-usage module, internal routes, and shared Handle-token primitive ([a5b95c7](https://github.com/btnalit/NextTime-AI/commit/a5b95c764a2d05c6169c984db83ad97f84da6dc7))
* **kernel:** MCP gateway at /mcp (S3.6 slice 2) ([333ff5c](https://github.com/btnalit/NextTime-AI/commit/333ff5c253cc8fbf8d749942aa070b1ecfee0ca5))
* **kernel:** operator-only delete-workspace CLI + host cleanup scripts ([8ff233a](https://github.com/btnalit/NextTime-AI/commit/8ff233a4936d044804af273eb06248193a403d56))
* **kernel:** operator-only delete-workspace CLI + host cleanup scripts ([2052926](https://github.com/btnalit/NextTime-AI/commit/2052926614b11fe58bb659d46001611c5e26269a))
* **kernel:** S1.3 gateway human channel, capability dispatch, audit, explain ([b4cab70](https://github.com/btnalit/NextTime-AI/commit/b4cab70538a0aa6f8cac2fbf6347694af80bd77d))
* **kernel:** S1.3 gateway human channel, capability dispatch, audit, explain ([d18e9f4](https://github.com/btnalit/NextTime-AI/commit/d18e9f4144051d37cab88704211afc70c4e14ca5))
* **kernel:** S1.4 chat module, WS RPC, outbox dispatcher, host-bridge AgentRuntime ([660161b](https://github.com/btnalit/NextTime-AI/commit/660161bdef6c1bae9e9919811528eb8706c62d80))
* **kernel:** S1.4 chat 模块与 WS RPC ([b087b98](https://github.com/btnalit/NextTime-AI/commit/b087b987d5c2b539d032d7576537e77e21bb5947))
* **kernel:** S2.1 governance/task/worker migrations ([06c20e7](https://github.com/btnalit/NextTime-AI/commit/06c20e7d704bb9ecf7d599c6da337fb9bbe9f112))
* **kernel:** S2.1 governance/task/worker migrations ([cfd7072](https://github.com/btnalit/NextTime-AI/commit/cfd7072df5b181931d0cd3ccb42b8ba4de4a3faf))
* **kernel:** S2.11 chat &lt;-&gt; Task/ActionRequest linkage, next-turn context, WS pushes ([64c4304](https://github.com/btnalit/NextTime-AI/commit/64c43046b671b9a5e74646578d9b920b287786ec))
* **kernel:** S2.11 chat ↔ Task/ActionRequest linkage, next-turn context, WS pushes ([2e447a5](https://github.com/btnalit/NextTime-AI/commit/2e447a519c34d252f1702dc429ab1c37cfd4cf93))
* **kernel:** S2.13 connection flow + manifest import + connect_gatekeeper ([f3a38dc](https://github.com/btnalit/NextTime-AI/commit/f3a38dce3705754b9527ff70a30cb7b3166af3f1))
* **kernel:** S2.13 connection flow, manifest import, connect_gatekeeper ([1f787db](https://github.com/btnalit/NextTime-AI/commit/1f787db31e97c90788bd530a9b13373120b6858f))
* **kernel:** S2.2 policy engine + S2.3 ActionRequest state machine and approval queue ([6c2bba8](https://github.com/btnalit/NextTime-AI/commit/6c2bba89dc408936b8bfe405cdd0730e95460a40))
* **kernel:** S2.2 policy engine + S2.3 ActionRequest state machine and approval queue ([183adc4](https://github.com/btnalit/NextTime-AI/commit/183adc4da7dd4c7363a594dc338c75029464af0a))
* **kernel:** S2.6 platform meta-ontology + WorkerDefinition registry ([bd2d209](https://github.com/btnalit/NextTime-AI/commit/bd2d2099bec49a4fdef5b97df6c9f9c1de3238ce))
* **kernel:** S2.7 find_* + invoke_worker (Task service, child Handles, quotas I18, reaper) ([d450c03](https://github.com/btnalit/NextTime-AI/commit/d450c03831c6ee163ec9083c5d808a8d1bc37172))
* **kernel:** S2.7 find_* + invoke_worker (Task service, child Handles, quotas I18, reaper) ([f6714d8](https://github.com/btnalit/NextTime-AI/commit/f6714d8ddb8e477b7931bd12eeff2eb6e8ed3e9f))
* **kernel:** S2.9 report_task_result / list_allowed_operations write path (WIP) ([e1b9a43](https://github.com/btnalit/NextTime-AI/commit/e1b9a43d94a65b1e08108f5ab32c53ecef59aebd))
* **kernel:** S3.11 control-plane capabilities ([88d0b63](https://github.com/btnalit/NextTime-AI/commit/88d0b633401043dc19837ca820c5e12ec26d70b6))
* **kernel:** S3.11 control-plane capability handlers ([45a6a76](https://github.com/btnalit/NextTime-AI/commit/45a6a763c7dbf8729f5f5603d65fadfea9306349))
* **kernel:** S3.13 AgentProfile / AgentPolicy ([05d4179](https://github.com/btnalit/NextTime-AI/commit/05d41794d117016d9f81c754388d88d7fbcd14de))
* **kernel:** S3.13 AgentProfile/AgentPolicy storage + get/set capabilities ([93a82c3](https://github.com/btnalit/NextTime-AI/commit/93a82c3fcfb82f431ecba272cc250cb3a986e60a))
* **kernel:** S3.13 autoApproveLow narrowing in the policy engine ([8d9bdb1](https://github.com/btnalit/NextTime-AI/commit/8d9bdb184438e3d3c7f77c2b77e449ecd4869c16))
* **kernel:** S3.13 runtime projection — model/gate/skill/prompt merge in agent-host-runtime ([73c608d](https://github.com/btnalit/NextTime-AI/commit/73c608dd3672c0b9d0342f8105226e4f22772a1f))
* **kernel:** S3.13 WorkerRun model fallback + fix agent-profile circular import ([95a2159](https://github.com/btnalit/NextTime-AI/commit/95a2159b606ce431a7cdd29c3f7a6561c700aed0))
* **kernel:** wire-contract conventions — grants resource_type/id, actionKindTag, list envelopes, identity ([6a7beb8](https://github.com/btnalit/NextTime-AI/commit/6a7beb8f08ef869b097159adab9f5bf52d887266))
* **llm-proxy:** implement the S1.7 per-provider passthrough service ([c49ce52](https://github.com/btnalit/NextTime-AI/commit/c49ce5216fa520031b76fbf3a0cb0b96197abbc6))
* **platform-extension:** interactive mode (S3.6 slice 3) ([6672502](https://github.com/btnalit/NextTime-AI/commit/667250241c163eb02cfaa715771efadc0eb518c4))
* **platform-extension:** S2.9 worker mode (WIP, unit-tested via index.test.ts) ([5dda92b](https://github.com/btnalit/NextTime-AI/commit/5dda92b9c8a316e90c44433c914f1efa20b7b009))
* **r1:** monorepo skeleton ([0fdddf2](https://github.com/btnalit/NextTime-AI/commit/0fdddf2877d064d3988cb28538bcd698a9b707d5))
* **r1:** monorepo skeleton ([6c6da8c](https://github.com/btnalit/NextTime-AI/commit/6c6da8ca9934e751d5d4f774c1809001cb8971ea))
* **r2:** migration runner, connection pool with workspace session vars ([0c57407](https://github.com/btnalit/NextTime-AI/commit/0c5740774fc0bb9c892fbca0509ac04c8367e1c6))
* **r2:** migration runner, pool with workspace session vars ([9cd4c74](https://github.com/btnalit/NextTime-AI/commit/9cd4c745496ee0e945534e954c9f0367447079e1))
* **r4:** domain enums, transition tables, capability registry, event vocabulary ([170cd98](https://github.com/btnalit/NextTime-AI/commit/170cd989ca4527067ee059ed40aa4fdbfab03805))
* **r4:** domain enums, transition tables, capability registry, event vocabulary ([6bf4508](https://github.com/btnalit/NextTime-AI/commit/6bf450895d8d6a2fb5f2f67c60dd351ca2b61db7))
* **s1.11:** egress proxy (public allow, private deny, per-source lists, egress observations) ([c5c2dfa](https://github.com/btnalit/NextTime-AI/commit/c5c2dfae3b583f79c815bb16efef1100895c9cb4))
* **s1.11:** egress proxy (public allow, private deny, per-source lists, egress observations) ([6bc43df](https://github.com/btnalit/NextTime-AI/commit/6bc43dfbbd553529409a8b582335aec376ced4c4))
* **s1.1:** core tables, RLS via nexttime_app role, immutability and audit triggers, outbox ([ed41c89](https://github.com/btnalit/NextTime-AI/commit/ed41c89d404dfe051861a8369632dc6900cbea1d))
* **s1.1:** core tables, RLS via nexttime_app role, immutability and audit triggers, outbox ([7bcc2e2](https://github.com/btnalit/NextTime-AI/commit/7bcc2e285ad13e19e3c7666488d80a847b35c516))
* **s1.2:** graph store facade + SQL implementation ([3d93a70](https://github.com/btnalit/NextTime-AI/commit/3d93a702f9c4ac650526e5697133e1cc9c54795d))
* **s1.2:** graph store facade + SQL implementation (assert/supersede/invalidate, traverse, stateAt) ([ca4f7c7](https://github.com/btnalit/NextTime-AI/commit/ca4f7c76c9e1961bc02f06d14be01a23820fa68d))
* **s1.6:** platform extension entry mode ([932c268](https://github.com/btnalit/NextTime-AI/commit/932c2681396ef572ab460b4606829b32ae9d1ba5))
* **s1.6:** platform extension entry mode (observe tools, context injection, turn reporting) ([df09084](https://github.com/btnalit/NextTime-AI/commit/df090847001b2e69702763cf548eea21eae040c9))
* **s1.9:** capability handles (EdDSA issue/verify/attenuate/revoke, entry ceiling) ([04f2d82](https://github.com/btnalit/NextTime-AI/commit/04f2d826d1d0f04d312dc7b056f23186f26ed6a1))
* **s1.9:** capability handles (EdDSA issue/verify/attenuate/revoke, entry ceiling) ([b60cdec](https://github.com/btnalit/NextTime-AI/commit/b60cdec881d2ea2e4af61a1fb68acd1bacbb2687))
* S2.14 Skills & Procedures registry, proposal flow, skill mounting ([36b406c](https://github.com/btnalit/NextTime-AI/commit/36b406c78bce93906494be0b2615c7d6fde0c7f8))
* S2.14 Skills & Procedures registry, proposal flow, skill mounting ([1a82366](https://github.com/btnalit/NextTime-AI/commit/1a82366be034360b112611f1a78720c784d04268))
* S2.4 gatekeeper-base (protocol, transports, manifests, policy table) + kernel request_action/drainer wiring ([a122a74](https://github.com/btnalit/NextTime-AI/commit/a122a7469b5e0df615754d2e0d3d1601ff7116de))
* S2.4 gatekeeper-base (protocol, transports, manifests, policy table) + kernel request_action/drainer wiring ([9a467f6](https://github.com/btnalit/NextTime-AI/commit/9a467f61fc592b3ccd4a04e3e681c61febddf87e))
* S2.5 docker preset manifest + ragflow gate instances ([303491c](https://github.com/btnalit/NextTime-AI/commit/303491cdc09b2b5db4f9276cc5d1981cab243b1f))
* S2.5 docker preset manifest + ragflow gate instances ([952e9fa](https://github.com/btnalit/NextTime-AI/commit/952e9fa01490792348328b35c11e436e0d5e289f))
* S2.6 platform meta-ontology + WorkerDefinition registry (entry definition drives the container) ([0be2b9f](https://github.com/btnalit/NextTime-AI/commit/0be2b9fbd440bf81facdc9dcb152cbdc35de39f8))
* S2.9 worker mode (gate tools, result contract) + kernel task result ([128e3d8](https://github.com/btnalit/NextTime-AI/commit/128e3d8882965e14b0e73e0e9343adf932de48bf))
* **s3.4:** ragflow gate v2 (documents/retrieve/upload/parse) + ops-assets-v2 + collector RAGFlow phase ([60c11f0](https://github.com/btnalit/NextTime-AI/commit/60c11f05369e7410cdf77f782e6a270be43ce2fd))
* **shared,kernel:** S2.9 result-contract schema and worker-infrastructure capabilities (WIP) ([7471875](https://github.com/btnalit/NextTime-AI/commit/7471875021226b5814f78ca45549bdee5643e61c))
* **shared:** S3.11 control-plane capability registry entries ([e17f32d](https://github.com/btnalit/NextTime-AI/commit/e17f32df8a31e9eac7e2476959e6cada4a4cdd94))
* **shared:** S3.13 agent_profile capabilities + resident skillsInline protocol field ([a57bb95](https://github.com/btnalit/NextTime-AI/commit/a57bb95e6021401cf3e4f4069976941372b77053))
* **shared:** wire-contract conventions — CapabilityMode, actionKindTag, grant shape, listEnvelope ([e4439fd](https://github.com/btnalit/NextTime-AI/commit/e4439fda3c40ef132b8f25b10ab8a1fca0c34262))
* **web:** AgentPolicy editor on /govern/models (S3.13 deliverable 2) ([df9f745](https://github.com/btnalit/NextTime-AI/commit/df9f74520431d73a7065672d883b6a2db67bf13c))
* **web:** AgentProfile editor at /me/agent (S3.13 deliverable 1) ([9efc703](https://github.com/btnalit/NextTime-AI/commit/9efc703eb7d247b0803596368c2ed37d49bfb2cb))
* **web:** onboarding wizard on /govern/systems (S3.12 deliverable 3) ([b4c94f3](https://github.com/btnalit/NextTime-AI/commit/b4c94f3ee38b122c20db1d684304546100863dde))
* **web:** product shell, ui primitives, explicit page states, live S2.13 Connections (WIP) ([847791e](https://github.com/btnalit/NextTime-AI/commit/847791e4526ce63f98af9a04bf13baac08c7720b))
* **web:** registry-derived permission inference, rail badge, task elapsed label ([1b85980](https://github.com/btnalit/NextTime-AI/commit/1b85980e970a09266c47cef139174e00acd38de5))
* **web:** route console under work/me/govern, add S3.11 governance pages ([95732b9](https://github.com/btnalit/NextTime-AI/commit/95732b98a5545381cbaf484cdface38b3145a474))
* **web:** S1.8 login and chat SPA over the kernel WS chat protocol ([846ef5c](https://github.com/btnalit/NextTime-AI/commit/846ef5cd697d0fb99664cc18ece78483ba115c72))
* **web:** S1.8 login and chat SPA over the kernel WS chat protocol ([eb4a507](https://github.com/btnalit/NextTime-AI/commit/eb4a5078e1003fc70e83920be559a9348a5e4ed1))
* **web:** S2.10 approval cards, approval queue, tasks & workers view, connection page shell ([c4d015e](https://github.com/btnalit/NextTime-AI/commit/c4d015e7788962105bce225c794cad7f4562cbf5))
* **web:** S2.10 approval cards, approval queue, tasks & workers view, connection page shell ([c24ff26](https://github.com/btnalit/NextTime-AI/commit/c24ff267be9679842683369330f45683918cde27))
* **web:** S3.13/S3.12 console UI — AgentProfile, AgentPolicy editor, onboarding wizard, MCP fixture ([1831330](https://github.com/btnalit/NextTime-AI/commit/183133000601a43f4293234c9f381114eed34868))
* **web:** S3.14 console routing + S3.11 governance UI ([fd476a0](https://github.com/btnalit/NextTime-AI/commit/fd476a0ded1dd4d612ef4e958aca726e4146c846))
* **web:** tests, e2e selectors, docs for the console redesign ([02c6772](https://github.com/btnalit/NextTime-AI/commit/02c67729255f89b1cb1b427346424b2f5a083507))
* **web:** use get_workspace.caller.role as the authoritative role source ([aa1bfe9](https://github.com/btnalit/NextTime-AI/commit/aa1bfe90bb4c52ea16ea7c3e0c7ef1bc217bacc6))
* wire WorkerDefinition egress deny lists end-to-end ([74f940f](https://github.com/btnalit/NextTime-AI/commit/74f940f6e550d4e10869a4e6bc4567b8c10b70d6))
* wire WorkerDefinition egress deny lists end-to-end ([8112475](https://github.com/btnalit/NextTime-AI/commit/811247529794eea7c0590495f693c5c70fe26053))
* **worker-runtime,worker-supervisor:** S1.5a agent runtime image + resident-mode supervisor ([4f9020f](https://github.com/btnalit/NextTime-AI/commit/4f9020f31fe1bb09be394195d5209a55aa99cdd7))
* **worker-runtime,worker-supervisor:** S1.5a agent runtime image + resident-mode supervisor ([60d4bcf](https://github.com/btnalit/NextTime-AI/commit/60d4bcf6a36fd82d75b6a59f4dfaa1e5dea91b6c))
* **worker-supervisor:** event-driven egress source de-registration ([40960f9](https://github.com/btnalit/NextTime-AI/commit/40960f99ab0bc0dcf4de86acd5d9601c9f0c2356))
* **worker-supervisor:** event-driven egress source de-registration ([ed36bec](https://github.com/btnalit/NextTime-AI/commit/ed36bec7a23da17b0d8caa47a05b0bcc2ed90f4c))
* **worker-supervisor:** S2.8 one-shot Task mode ([596a8ca](https://github.com/btnalit/NextTime-AI/commit/596a8ca8bf504b2d7708f70038a23be12b883a3f))
* **worker-supervisor:** S2.8 one-shot Task mode ([91a14ab](https://github.com/btnalit/NextTime-AI/commit/91a14ab13174bcfab521fa9e833b3cb9cb47c232))
* **worker-supervisor:** S3.13 skillsInline on resident spawn + recreate-on-change ([0c39d7e](https://github.com/btnalit/NextTime-AI/commit/0c39d7ecc50384eb0d7acca22ece9eaab054d174))


### Bug Fixes

* accept_s2 selects the ActionRequest id on the JS side; kernel maps Postgres 22P02 to 400 ([914a475](https://github.com/btnalit/NextTime-AI/commit/914a4758ce53ef738c763d3c3d5458d84108c71e))
* accept_s2 selects the ActionRequest id on the JS side; kernel maps Postgres 22P02 to 400 ([2475c2d](https://github.com/btnalit/NextTime-AI/commit/2475c2dd5f6d46eea1d5958d956d91fbbac84ceb))
* **accept_s2:** feed the token-leak SQL to psql on stdin — -c never interpolates :'token' ([94f32c0](https://github.com/btnalit/NextTime-AI/commit/94f32c0f992dd3afe6bd381a7f2147eb78be13d6))
* **accept_s2:** feed the token-leak SQL to psql on stdin (-c never interpolates :'token') ([48379ad](https://github.com/btnalit/NextTime-AI/commit/48379ad612a4de51fc9d2091fa99390b9a052686))
* **accept_s2:** pin alice's entry agent and ops-runner to the fake provider model ([c74f5a8](https://github.com/btnalit/NextTime-AI/commit/c74f5a815984fa199f261d08994926919d0161e2))
* **accept_s2:** pin entry agent and ops-runner to the fake provider model ([44ec55a](https://github.com/btnalit/NextTime-AI/commit/44ec55ac02ce093c4483068f7efa7473c061eb1d))
* **accept_s2:** propose_worker_definition returns {id, version}, not definitionId ([9938081](https://github.com/btnalit/NextTime-AI/commit/9938081535d8ab730b08eb93ffc311dbedc0b489))
* **accept_s2:** propose_worker_definition returns {id, version}, not definitionId ([28d2d49](https://github.com/btnalit/NextTime-AI/commit/28d2d492256a91e3765ff9e58fc108e2ce17b801))
* **accept_s2:** step 3 asks in a fresh chat; card checks read the system message content ([f17fb0c](https://github.com/btnalit/NextTime-AI/commit/f17fb0c1e9cdef65879165be51ae1dc90e0ebbc5))
* **accept_s2:** step 3 asks in a fresh chat; card checks read the system message content ([5ab3323](https://github.com/btnalit/NextTime-AI/commit/5ab33238484b0c6df0935aae62584742560c4b1d))
* **accept-s1:** resident status/stop probes send the internal-plane token ([ca2c38a](https://github.com/btnalit/NextTime-AI/commit/ca2c38a24e583f162f15665c1c67aa9c05e95844))
* **accept-s2:** compose token interpolation bug + real chat-driven steps 2/3 ([3e5e740](https://github.com/btnalit/NextTime-AI/commit/3e5e740f7bec2bf59400d09e445e0bee4da6d5b5))
* **accept-s2:** gate health probe sends the shared gate token ([c46fbf7](https://github.com/btnalit/NextTime-AI/commit/c46fbf73cf1c7fb7bfddfca9f37ade082c0b999d))
* **accept-s2:** gate health probe sends the shared gate token ([0d9661f](https://github.com/btnalit/NextTime-AI/commit/0d9661f7440d5ffe7f7328ff26d58058dec7af6e))
* **accept-s2:** step 6 asserts fail-closed egress per source ([661664b](https://github.com/btnalit/NextTime-AI/commit/661664b79564950cd63777004ef53294f7d33f83))
* **accept-s2:** step 6 asserts fail-closed egress per source ([61c4529](https://github.com/btnalit/NextTime-AI/commit/61c4529781d0791609c92f684d81e3b0ae045c05))
* **accept-s2:** step 6 unregistered probe names the proxy explicitly ([c7e1659](https://github.com/btnalit/NextTime-AI/commit/c7e165999430d72ad1917a66791704b1a47ceee4))
* **accept-s2:** step 6 unregistered probe names the proxy explicitly ([5731834](https://github.com/btnalit/NextTime-AI/commit/57318340b3db0d8df7d246d29a7e90d489ca9693))
* **accept-s2:** unlock the sshd fixture account so publickey login is accepted ([d95ac93](https://github.com/btnalit/NextTime-AI/commit/d95ac93ea08ee7fa7149cbb2b8c60c269f2c05d3))
* **accept-s2:** unlock the sshd fixture account so publickey login is accepted ([5e56bf6](https://github.com/btnalit/NextTime-AI/commit/5e56bf60b8c5ed4a2c9a057637269401c4a4d9e2))
* add .gitleaks.toml path allowlist for synthetic test fixtures ([ba9f599](https://github.com/btnalit/NextTime-AI/commit/ba9f59972567f2546d68da78cdd9ae786050e861))
* annotate synthetic secret-shaped test fixtures for gitleaks ([b1d4dd4](https://github.com/btnalit/NextTime-AI/commit/b1d4dd4f5685173f1c51bce7237daf22b02feca2))
* **ci:** CI-only failures — a second capability-implementation collision, and SDK-test timeout contention ([47b13ec](https://github.com/btnalit/NextTime-AI/commit/47b13ec49fb3d3c333dad10f997f54005a792698))
* **compose:** docker-socket-proxy for agent-host/worker-supervisor; non-root backup ([6c08116](https://github.com/btnalit/NextTime-AI/commit/6c081161eb51835458c37a76bb7665a236ac3309))
* **compose:** docker-socket-proxy for agent-host/worker-supervisor; non-root backup ([34d7161](https://github.com/btnalit/NextTime-AI/commit/34d716194dd9a895614c76d49a08b1761dca2bd1))
* **compose:** socket-proxy tag v0.5.0 pinned by digest; backup runs as root with only DAC_READ_SEARCH ([43dd5c9](https://github.com/btnalit/NextTime-AI/commit/43dd5c99eb9e89b6b21d94daf4bba884c114a234))
* **compose:** socket-proxy tag v0.5.0 pinned by digest; backup runs as root with only DAC_READ_SEARCH ([4fb9d66](https://github.com/btnalit/NextTime-AI/commit/4fb9d66de8211a8b1cd161f1d3bb235f417bd7c6))
* data-layer visibility/invariant gaps + compose/ops hardening ([cee5e0f](https://github.com/btnalit/NextTime-AI/commit/cee5e0f045cbaa0b21f9169800addc3075b8a641))
* **e8:** enable on-demand TLS so the hostless :8443 listener gets a cert ([a602506](https://github.com/btnalit/NextTime-AI/commit/a6025069318260a049e6f7119299df89ef95bedc))
* **e8:** explicit https:// scheme on the caddy site address ([06ad81d](https://github.com/btnalit/NextTime-AI/commit/06ad81d0a23e7c110f40fb34223c891b617c8eb2))
* **entry:** register S2 entry tools + observe_operation behind the &lt;gate&gt;.&lt;op&gt; projection ([18e789e](https://github.com/btnalit/NextTime-AI/commit/18e789ec2fefde348afa95d502a4c29a397673e0))
* **entry:** register S2 entry tools + observe_operation behind the &lt;gate&gt;.&lt;op&gt; projection ([40ddcd9](https://github.com/btnalit/NextTime-AI/commit/40ddcd988bf3938ee28df22b093bd0f91271218b))
* **F10:** map unmapped kernel error classes; unify chat.message kind/content ([b6c1417](https://github.com/btnalit/NextTime-AI/commit/b6c141786547ea63c3d165e97cd060369450c197))
* **F10:** map unmapped kernel error classes; unify chat.message kind/content ([f2a71ca](https://github.com/btnalit/NextTime-AI/commit/f2a71ca40af9dda2e79030f46c5c4ca648159970))
* **fake-llm:** chat scenarios count steps since the newest marker message ([f9e97bc](https://github.com/btnalit/NextTime-AI/commit/f9e97bc68391b4f4aef1a93b27d65c0ea05a30fb))
* **fake-llm:** chat scenarios count steps since the newest marker message (resident entry session) ([0626280](https://github.com/btnalit/NextTime-AI/commit/0626280b3a46ec6fa650b4af9a198cf19b757270))
* **gate:** close gatekeeper-docker's last direct docker.sock mount ([be2f34a](https://github.com/btnalit/NextTime-AI/commit/be2f34a8f10ae393f05a7f30824e53aac6718667))
* **gate:** close gatekeeper-docker's last direct docker.sock mount ([412be63](https://github.com/btnalit/NextTime-AI/commit/412be6369eff6a4d53ed3c5c1fbbf2d9d4a54a51))
* **gatekeeper-base:** harden the ssh transport (review P0s); accept_s2 step 6 via docker run ([822f35c](https://github.com/btnalit/NextTime-AI/commit/822f35c49a15c333ae45f10ce7c50df88b1c08c7))
* **gatekeeper-base:** harden the ssh transport (review P0s); accept_s2 step 6 via docker run ([26a93a0](https://github.com/btnalit/NextTime-AI/commit/26a93a06af4e3cb4c7eb9eaa3e67442b06383e6b))
* **gatekeeper-base:** ssh host-key policy options; ssh failures carry stderr ([f4262e6](https://github.com/btnalit/NextTime-AI/commit/f4262e6a423077ae791cc4784648315086f6f8f0))
* **gatekeeper-base:** ssh host-key policy options; ssh failures carry stderr ([fa00d26](https://github.com/btnalit/NextTime-AI/commit/fa00d267c94e9134ec47cc1fc85ca986f57337eb))
* **gatekeeper:** harden http/mcp transports and params_schema compilation ([3203233](https://github.com/btnalit/NextTime-AI/commit/32032339435ab5fe9fdcd0f39ae0e4b88120c40a))
* **gatekeeper:** P3 hardening batch (TLS/ssh env parsing, manifest validation, prototype-safe records, bounded untrusted text, .dockerignore) ([0656be4](https://github.com/btnalit/NextTime-AI/commit/0656be44c7a32201b93657f42a1316ef28ea6086))
* **gatekeeper:** protocol/transport hardening (review lane 5, P1/P2/P3) ([6666d0c](https://github.com/btnalit/NextTime-AI/commit/6666d0c4de1d6f0540d06b8a3c5345c931223978))
* **gatekeeper:** reject flag-injection in cli transport positional params ([4decfa9](https://github.com/btnalit/NextTime-AI/commit/4decfa9710aa0f9aac015db50d32540e2e061b44))
* **gatekeeper:** reserve idempotency key before invoking transport ([2156b06](https://github.com/btnalit/NextTime-AI/commit/2156b06b6f4de5a9f2dad2956bf85dfd7708923d))
* **gatekeeper:** serialize ConnectedAccountStore writes ([ef83768](https://github.com/btnalit/NextTime-AI/commit/ef83768187dc10cf2b7f34c8962d1c38bdbb5fd5))
* get_chat_history carries structured content; fake-llm picks the latest chat marker ([af99b2d](https://github.com/btnalit/NextTime-AI/commit/af99b2da1424ed4ff8c376b4b7ff289559801c40))
* get_chat_history carries structured content; fake-llm picks the latest chat marker ([4765b61](https://github.com/btnalit/NextTime-AI/commit/4765b6165ec3d09fb0712be288921e8d63bb0fd3))
* get_task is Worker infrastructure; fake-llm entry-chat scenarios match before Worker markers ([3f54991](https://github.com/btnalit/NextTime-AI/commit/3f54991f80caeab7a198e20c147e7562280af9df))
* get_task is Worker infrastructure; fake-llm entry-chat scenarios match before Worker markers ([6fd03cb](https://github.com/btnalit/NextTime-AI/commit/6fd03cb7d630bb798f8a0ad722be7e5da0602d30))
* **host-env-init:** keep backups/ root-owned — root without DAC_OVERRIDE cannot write a 10001-owned dir ([2fbf1ff](https://github.com/btnalit/NextTime-AI/commit/2fbf1ff10ff80dfe279106d42f73c31d8feaf3a9))
* **host-env-init:** keep backups/ root-owned (root without DAC_OVERRIDE cannot write a 10001-owned dir) ([21aec79](https://github.com/btnalit/NextTime-AI/commit/21aec79502305ce965cdf9dbf99368f163588aea))
* idempotent same-origin re-assertion, error mapping for S3.1–S3.6 classes, startup fail-fast, env-init collector dir ([5fd0c1a](https://github.com/btnalit/NextTime-AI/commit/5fd0c1a073cbfb849f3252ee07f0a8142403d3dd))
* import ordering after merging origin/main (S3.2) ([b6a6598](https://github.com/btnalit/NextTime-AI/commit/b6a65987d52f7c43421b2f855274f9eaa0fa3986))
* **internal-plane:** wire clients, compose secret, key-gen, and runbooks ([72cfaef](https://github.com/btnalit/NextTime-AI/commit/72cfaefdc5d0b0c2daa5129bab1d8258d396c5da))
* kernel governed-execution loop reliability (idempotency, waiting_approval, stale reaper, two-phase invoke_worker, quota lock) ([d1b510d](https://github.com/btnalit/NextTime-AI/commit/d1b510da84eb147c392b3c2d248dd8d84f84babd))
* **kernel:** /ws authenticate is human-channel only; per-call structured WS log ([c689ee2](https://github.com/btnalit/NextTime-AI/commit/c689ee266a116298e7d4f2ccc42c5e947a5c3706))
* **kernel:** action-request-consumer P3 test — assert on the new message, not an absolute count ([4fd1d8d](https://github.com/btnalit/NextTime-AI/commit/4fd1d8ddd06c2633876cfecb1f088c78abb86cc9))
* **kernel:** AgentRuntime.stopTurn reports whether it knew the Turn; startTurn no longer blocks the outbox ([0eab087](https://github.com/btnalit/NextTime-AI/commit/0eab087991bd29d4d0b0289b54572c6a0ad53988))
* **kernel:** align effective.* with the already-merged web console's contract ([37e69a0](https://github.com/btnalit/NextTime-AI/commit/37e69a058d7505821ceb4d32704b85644fce5fda))
* **kernel:** align find_operations/find-means with S2.14's landed Procedure shape ([52577a6](https://github.com/btnalit/NextTime-AI/commit/52577a6d2a64aa215029f2a1caf302da8498155f))
* **kernel:** attribute llm_usage rows to the running Turn ([303c960](https://github.com/btnalit/NextTime-AI/commit/303c9606f319d13713f5677a3f2a80020ac421c7))
* **kernel:** attribute llm_usage rows to the running Turn ([bc20cc8](https://github.com/btnalit/NextTime-AI/commit/bc20cc87c1eedea07b046f228922c87e5726d21b))
* **kernel:** authority-tightening — six verified governance/gate defects ([ac44c52](https://github.com/btnalit/NextTime-AI/commit/ac44c5296f8e80b3e39406608ef58dc4509f873f))
* **kernel:** authority-tightening items 1,2,3,4,5 (WIP) + item 6 documented ([611ab10](https://github.com/btnalit/NextTime-AI/commit/611ab10a066009b6ba943a296d1c14afb88f98c1))
* **kernel:** autoApproveLow must narrow on the principal's own explicit choice, not the workspace policy default ([70d6778](https://github.com/btnalit/NextTime-AI/commit/70d6778fbc7b461aef8274d606523edc2008b08b))
* **kernel:** backfill legacy Operation identity_key; fix draftOf loss on own-draft revise ([9e9e6ee](https://github.com/btnalit/NextTime-AI/commit/9e9e6ee127c00f1785ef6f5ce5a69753a301ad82))
* **kernel:** CallerPrincipal.kind derived from principals row, not caller-supplied ([3bacb0d](https://github.com/btnalit/NextTime-AI/commit/3bacb0d000dba1b63af82dfdf5b9bc7cd74f7ddb))
* **kernel:** cast action_requests seed insert's shared placeholder per column type ([15a2771](https://github.com/btnalit/NextTime-AI/commit/15a2771a826192ff7964d075d7cc4a4f79818bcb))
* **kernel:** chat/linkage/WS reliability — outbox at-least-once, wedged-Turn recovery, human-only /ws, error logging, SKIP LOCKED ([cf03fb3](https://github.com/btnalit/NextTime-AI/commit/cf03fb3855c1f8df8765fd8b2654d76992c9ab8d))
* **kernel:** CI DB-gated failures — RLS-in-RLS bug, test fixtures ([3385672](https://github.com/btnalit/NextTime-AI/commit/33856721c8873632210b93303f300aa73a3d1463))
* **kernel:** clean up the orphaned pending_approval row my own S3.13 regression test left behind ([0772d16](https://github.com/btnalit/NextTime-AI/commit/0772d16252bc5eb6229cb06eeaea6023fc552176))
* **kernel:** close attenuate/issueHandle rounding race against governance/0008's trigger ([5006359](https://github.com/btnalit/NextTime-AI/commit/50063595701c292606707fc1692349690ba68c66))
* **kernel:** close mintWorkerRunHandle's own expires_at rounding race ([5ae5b95](https://github.com/btnalit/NextTime-AI/commit/5ae5b9548b64a9537f7f8b92750b26e65812c706))
* **kernel:** correct default WorkerDefinition capabilities and two test bugs (CI-caught) ([3dda05c](https://github.com/btnalit/NextTime-AI/commit/3dda05c7c90a969e831b92ed6e6bddb17e2046d5))
* **kernel:** denied leaves a trace; phase-2 inline execution goes through the drainer ([fb99f58](https://github.com/btnalit/NextTime-AI/commit/fb99f58dd2975731795f8889092bb16181d87ee3))
* **kernel:** dispatch.test.ts unimplemented-capability example, third swap (create_task) ([71fa7c1](https://github.com/btnalit/NextTime-AI/commit/71fa7c17185b5ed50b2729bbfc793f5a34275d77))
* **kernel:** drainPendingContextItems FOR UPDATE SKIP LOCKED ([c713ab3](https://github.com/btnalit/NextTime-AI/commit/c713ab3fa6ebb11443891bb3b8774c464dae55c4))
* **kernel:** drop concrete system name from explorer-contract comment ([7b4ee98](https://github.com/btnalit/NextTime-AI/commit/7b4ee98984dec4b82f916f24eb8feeb080c176bc))
* **kernel:** endUnknownRuntimeTurn — treat a null rowCount as zero, not truthy ([d9a7b6d](https://github.com/btnalit/NextTime-AI/commit/d9a7b6d8f4e580971bbe0d36fe98ee89614a447b))
* **kernel:** Fact visibility inherits Source visibility (I5/§5.6) ([10c6f3e](https://github.com/btnalit/NextTime-AI/commit/10c6f3e7b1c3b7d73c302f21a3ba17d1eadea85f))
* **kernel:** harden ActionRequest transitions against concurrent races (I6/I11) ([7b2466b](https://github.com/btnalit/NextTime-AI/commit/7b2466bc41c5364a2168d5c9726d8532e0d7c955))
* **kernel:** hold a run-level advisory lock across runMigrations() ([54f5090](https://github.com/btnalit/NextTime-AI/commit/54f509038b835c681a0dbd03312744a0333dffa7))
* **kernel:** idempotent re-assertion for same-origin unchanged Facts (S3.2 seam) ([84424aa](https://github.com/btnalit/NextTime-AI/commit/84424aa93f126e5f9e11b58ef8c64ea1960ae4ed))
* **kernel:** interrupt every running Turn at startup; stop_agent-unknown-turn fallback ([7521886](https://github.com/btnalit/NextTime-AI/commit/75218862540f23017f30504801322ae4a14f9192))
* **kernel:** invoke_worker quota check + Task insert under one lock ([86ee21a](https://github.com/btnalit/NextTime-AI/commit/86ee21aae63bad881d59da5bbfae184acab4f201))
* **kernel:** invoke_worker two-phase wait; requeue re-resolves skillsInline/model ([a96559e](https://github.com/btnalit/NextTime-AI/commit/a96559e7be1877dbd6408cc25e73da112a8f97b7))
* **kernel:** invoke_worker wait:true timeout alignment + outbox prune loop ([78b2ae9](https://github.com/btnalit/NextTime-AI/commit/78b2ae94bdad53ebc8e62dc4dd82e945caee4606))
* **kernel:** invoke_worker wait:true timeout alignment + outbox prune loop ([d6aade0](https://github.com/btnalit/NextTime-AI/commit/d6aade0775693e5b20545b890d93abcf4357c428))
* **kernel:** invoke-worker-handler test must use a real issued Handle ([7d2d232](https://github.com/btnalit/NextTime-AI/commit/7d2d232a3ab2a0f554ddb73238fd9e835e3bf805))
* **kernel:** isolate egress-observations integration tests per-principal ([ea7beb7](https://github.com/btnalit/NextTime-AI/commit/ea7beb7fb1a193f78826223f75b77d1ff545453d))
* **kernel:** item 2 I14 read-path widening + tests for items 1-4; gates green ([057417e](https://github.com/btnalit/NextTime-AI/commit/057417eddb8fdb94d7d0ae358bd0f87004a6b154))
* **kernel:** item-2 resource_scope test must resolve its own pending row ([fd12f16](https://github.com/btnalit/NextTime-AI/commit/fd12f161fc3efbd89ec8b5f1a616ee12ae5dc7e5))
* **kernel:** listPendingForApprover matches grants by resource_type/resource_id ([24d30dc](https://github.com/btnalit/NextTime-AI/commit/24d30dc57cd97e54e747bfa10718f2e34d65b4c9))
* **kernel:** map application/worker registry errors on HTTP and WS ([9539efc](https://github.com/btnalit/NextTime-AI/commit/9539efc8ce8c8159276eee6c913bc828df099dfd))
* **kernel:** map application/worker registry errors on HTTP and WS (were 500s) ([3bc98eb](https://github.com/btnalit/NextTime-AI/commit/3bc98eb1caf2e675854311bc6c4771628766257b))
* **kernel:** map AssertFactWriteNotImplementedError to 501 on both transports ([6f97e67](https://github.com/btnalit/NextTime-AI/commit/6f97e67d1f8b4e7ec20ab3c8c25828a8fb50f8eb))
* **kernel:** map unmapped S3.1/S3.2/S3.3 error classes to real HTTP/WS codes ([7eaedbf](https://github.com/btnalit/NextTime-AI/commit/7eaedbfe8b1ca68fc7f756d824e37ed2971146d9))
* **kernel:** outbox attempts autocommit + dead-letter cap + pruning ([b68eb45](https://github.com/btnalit/NextTime-AI/commit/b68eb45bc1ae36c4e5e3ea9558e24c54b7aac6e4))
* **kernel:** outbox consumers dedupe only after success; durable chat-message idempotency ([b4c1c28](https://github.com/btnalit/NextTime-AI/commit/b4c1c28f9f9f63ad4928baa724b18356b77753dc))
* **kernel:** P0 — propose_operation could demote/rewrite a published Operation (I17 DoS) ([d83c627](https://github.com/btnalit/NextTime-AI/commit/d83c6276f2e20e2379d7ff96356a1fcbd935b858))
* **kernel:** P0 — propose_operation could demote/rewrite a published Operation (I17 DoS) ([b21eda0](https://github.com/btnalit/NextTime-AI/commit/b21eda02398e1ca7fb7c9e6b3c119ff69d12c9ad))
* **kernel:** parentWorkerRunId threading, Task waiting_approval-&gt;failed edge ([a8cc9db](https://github.com/btnalit/NextTime-AI/commit/a8cc9db59e133c58e9ec2d70b0bf41dbde35392a))
* **kernel:** propose_operation opens a revision draft on a published Operation ([47d9c92](https://github.com/btnalit/NextTime-AI/commit/47d9c928fa9fcd66d5c70c4feb8dd41eb633822e))
* **kernel:** propose_operation opens a revision draft on a published Operation instead of 409ing ([84f5609](https://github.com/btnalit/NextTime-AI/commit/84f56098b069303c1ef0ef50b4eb0cd6e5a6f5e4))
* **kernel:** request_action idempotency, tighter await timeout, correct race/replay reads ([c45e77e](https://github.com/btnalit/NextTime-AI/commit/c45e77e5e1146704bb1aeab102f1915b2b8ec423))
* **kernel:** request_action's own result was never switched to toWireActionRequest() ([e38824f](https://github.com/btnalit/NextTime-AI/commit/e38824fcf581a28e0ab6d4bb275da574b3263146))
* **kernel:** request-action test ordering broke by the drainer-ordering fix itself ([df20c11](https://github.com/btnalit/NextTime-AI/commit/df20c1122fe5f65c579c9bf7c432926a6e1cd776))
* **kernel:** resolve governance migration version collision with PR [#77](https://github.com/btnalit/NextTime-AI/issues/77) ([d3459c7](https://github.com/btnalit/NextTime-AI/commit/d3459c70c177c398e6fc6444559a7c48b05c9fc1))
* **kernel:** run-level advisory lock in runMigrations() (CI flake) ([e180c16](https://github.com/btnalit/NextTime-AI/commit/e180c16eb6606d3a0ebf929ca79bf861e95d4011))
* **kernel:** S2.11 CI failures — record_decision test scope, WS push test race ([a966bde](https://github.com/btnalit/NextTime-AI/commit/a966bde7c466984c2e6e10324c20156ae72ed7e9))
* **kernel:** S2.13 review follow-ups — row lock, error mapping, fetch timeout, CHECK ([e1b8c49](https://github.com/btnalit/NextTime-AI/commit/e1b8c494e9622119bfa5f3c0b0356f79fbd6d250))
* **kernel:** set_quota 500 — quota key is not a uuid resource_id; add audit safety net ([f0d3ebb](https://github.com/btnalit/NextTime-AI/commit/f0d3ebb609413eb5768d660d97a64afd46ce9d92))
* **kernel:** set_quota 500 (non-uuid audit resource_id) + audit safety net ([84c9f4f](https://github.com/btnalit/NextTime-AI/commit/84c9f4f4f340e9d56670401e85e1b9d2ce53cb69))
* **kernel:** shared-secret auth for the internal plane (/internal/* + agent-host WS) ([bd4cd23](https://github.com/btnalit/NextTime-AI/commit/bd4cd23589fe2794c6147edf4549229f096eb6e9))
* **kernel:** shared-secret auth for the whole internal plane (/internal/* + agent-host WS) ([088e2dd](https://github.com/btnalit/NextTime-AI/commit/088e2ddc8b0361a438fca6fd1645c547dc9e3e6e))
* **kernel:** stale-executing ActionRequest reaper ([85f8206](https://github.com/btnalit/NextTime-AI/commit/85f82065e6a5c42e5affd3d54d9135b2e05c0e17))
* **kernel:** stale-executing reaper test needs the fake gate's auth token (PR [#75](https://github.com/btnalit/NextTime-AI/issues/75) merge) ([9d09bd6](https://github.com/btnalit/NextTime-AI/commit/9d09bd60546f70ac40dbe3efbbb01b1d5913a0a9))
* **kernel:** startup fails loudly when background-service recovery fails ([913aab4](https://github.com/btnalit/NextTime-AI/commit/913aab447bfefe491392be8941c5ab1a27f9b7ec))
* **kernel:** stop_agent ends unknown-to-runtime Turns; map ExplainNodeNotFoundError ([2a8f1fc](https://github.com/btnalit/NextTime-AI/commit/2a8f1fcc86ff5a6640848ed1aeec5441a8f98f68))
* **kernel:** structured HTTP error logging; map TurnNotFoundError/NoActiveTurnError/ScopeValidationError ([90dddff](https://github.com/btnalit/NextTime-AI/commit/90dddff8a35d0c67217027127f5c4329b4269d41))
* **kernel:** supersede identity + ontology/link/handle regression locks ([1a110e6](https://github.com/btnalit/NextTime-AI/commit/1a110e6ff29d897879b30e46ceebbcdc5fb444bf))
* **kernel:** tighten S2.1 governance migrations per PR [#33](https://github.com/btnalit/NextTime-AI/issues/33) review ([0542866](https://github.com/btnalit/NextTime-AI/commit/0542866b9f5f87213c4e799b268ea8eb024b2896))
* **kernel:** TurnStarted carries a chat_messages reference, not prompt text ([0bcb89f](https://github.com/btnalit/NextTime-AI/commit/0bcb89f3e322ac414146c9c74843214d7827e580))
* **kernel:** two CI-only integration test bugs (real DB behavior) ([d98fca9](https://github.com/btnalit/NextTime-AI/commit/d98fca9f96d79cb827ced1f9d4f60c4c795b0ea2))
* **kernel:** two-phase request_action — never hold a transaction across an approval wait or a gate apply (PR [#42](https://github.com/btnalit/NextTime-AI/issues/42) review) ([a713f59](https://github.com/btnalit/NextTime-AI/commit/a713f5993e5ac4ca2e3ac809795576584c5d8ff2))
* **kernel:** unbreak CI integration tests exposed by newly-wired governance capabilities ([7f98fac](https://github.com/btnalit/NextTime-AI/commit/7f98facfcf7ce634d812d43891b08bdee7ddb442))
* **kernel:** Worker result Facts are inferred again via CallerPrincipal.viaAgent ([1791868](https://github.com/btnalit/NextTime-AI/commit/179186846d57b191588876cd30175aacd59eaa6f))
* **kernel:** Worker result Facts are inferred again via CallerPrincipal.viaAgent ([7b44e13](https://github.com/btnalit/NextTime-AI/commit/7b44e136c5da3cedb002947c8d93da83b819f17d))
* **migrations:** close a pre-existing 0000_extensions.sql concurrency race ([2608c5c](https://github.com/btnalit/NextTime-AI/commit/2608c5cc918ec978adc15fe2211f3b8583d3501d))
* **ops:** compose required-var guards, healthchecks, hardening, backup narrowing ([3ecf28a](https://github.com/btnalit/NextTime-AI/commit/3ecf28a450f7b9c05c31180e7016f0a04faa5658))
* **ops:** restore.sh stop-order, host-checkout hard-reset, CI SHA pins, runbook drift ([be20164](https://github.com/btnalit/NextTime-AI/commit/be20164c9d2157cb1751158b150545d161b6c268))
* **s1.11:** idle timeout on http path, startup cleanup, ephemeral-port test ([a80fb82](https://github.com/btnalit/NextTime-AI/commit/a80fb821d49cc6041cec7cf2ef8ec30876cae7e7))
* **s1.1:** acquire the bootstrap lock per-file, not once across the sequence ([1a57546](https://github.com/btnalit/NextTime-AI/commit/1a575464f0e2fa0e0bacc94a8693165c9e92b780))
* **s1.1:** close concurrent-migration race in core module ([3c22a23](https://github.com/btnalit/NextTime-AI/commit/3c22a23a4f776886f9c7fd08cccc46adf060fdcf))
* **s1.1:** make schema_migrations bookkeeping insert conflict-safe ([9c5a095](https://github.com/btnalit/NextTime-AI/commit/9c5a0955130ed298f4c798cff9f751673d44dc9b))
* **s1.6:** biome formatting in http.test.ts ([7d43833](https://github.com/btnalit/NextTime-AI/commit/7d43833fc3c810d20477953d917fcb42ef451aab))
* **scripts:** host-env-init.sh creates collectors/host-inventory/ before chown ([205b68a](https://github.com/btnalit/NextTime-AI/commit/205b68a834837b28aa2b68a286abb9525c3ea9d2))
* **shared:** biome formatting for capabilities.ts descriptions ([f8cfddd](https://github.com/btnalit/NextTime-AI/commit/f8cfddd03b04871cbe7e4bb60780c140e5bdcd6d))
* **shared:** task.updated/action.updated WS push events key on id, not taskId/actionRequestId ([77dbad5](https://github.com/btnalit/NextTime-AI/commit/77dbad58ff06681f753434bd1a02309035de19f9))
* ssh/cli transports need no credential; a failed simulate no longer aborts request_action ([537256e](https://github.com/btnalit/NextTime-AI/commit/537256e6f545519c4117c8571373e141571dcf68))
* ssh/cli transports need no credential; a failed simulate no longer aborts request_action ([f6ce0b6](https://github.com/btnalit/NextTime-AI/commit/f6ce0b6d4906743c1a3135eba2cab81e444f844f))
* **task:** delegate request_action with the gate resource (spec correction for G1 delegation) ([9aa050f](https://github.com/btnalit/NextTime-AI/commit/9aa050f4ca2a1ccbf14d8f86545aed9af87df737))
* **task:** delegate request_action with the gate resource so an entry agent can spawn acting Workers ([d442b06](https://github.com/btnalit/NextTime-AI/commit/d442b06657365e8941add14135a3eb18509db4fe))
* two real CI failures surfaced by the first Postgres/Linux CI run ([b8ff78e](https://github.com/btnalit/NextTime-AI/commit/b8ff78e5b96aae2f6df4c45be4901de50f7ef61c))
* **web:** call the global fetch unbound — Approvals/Tasks/Connections "Illegal invocation" ([557de08](https://github.com/btnalit/NextTime-AI/commit/557de08306c5d5b8da20927b77329a56a74531e3))
* **web:** OperationCatalogRow matches the real list_operations wire shape ([0a1c5eb](https://github.com/btnalit/NextTime-AI/commit/0a1c5eb177cffde6354a333a0533b35511e12bae))
* **worker-supervisor,runbook:** re-stage regenerated lockfile; runbook uses node fetch not wget ([364db09](https://github.com/btnalit/NextTime-AI/commit/364db0962cb1f849a7fa31944f7a1a6857069a0a))
* **worker-supervisor:** close two /task/spawn input-validation gaps ([0bbbcd9](https://github.com/btnalit/NextTime-AI/commit/0bbbcd9d71269935ba31f7ef0705e5db1f1204cd))
* **worker-supervisor:** grant docker.sock access via DOCKER_GID group_add ([15c6fce](https://github.com/btnalit/NextTime-AI/commit/15c6fce7785e54db981b7e7ce6902b1f1741fbb4))
* **worker-supervisor:** inject lowercase proxy env mirrors (httpoxy mitigation) ([8fa0531](https://github.com/btnalit/NextTime-AI/commit/8fa05315adf06d879749d72c2a46bce7009f739f))
* **worker-supervisor:** pre-create .pi/agent before spawn; make egress registration best-effort ([cb760a6](https://github.com/btnalit/NextTime-AI/commit/cb760a6605a5be0acd192882c7ca925ef56dd18e))
* **worker-supervisor:** validate resident ids as UUIDs ([f41f712](https://github.com/btnalit/NextTime-AI/commit/f41f7123fe394029946076817b54d77d66fbf9d5))
* **worker-supervisor:** validate resident ids as UUIDs (spawn/stop bodies, :principalId params) ([6d857f9](https://github.com/btnalit/NextTime-AI/commit/6d857f9e477cb9f8e32654ce2a84497c4c1ba83d))
