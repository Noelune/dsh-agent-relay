# Regression R2

日期：2026-12-27
分支：`regression-r2`

## 全量结果

- 命令：`npm test`
- 测试数：372
- 通过：371
- 失败：1
- 跳过：0
- 取消：0
- 待办：0
- Node 测试报告耗时：44.463s
- 命令墙钟耗时：45.136s
- 环境：Linux x64，Node `v24.22.1`，Python `3.12.3`

依赖安装 `npm ci` 成功，耗时 72.987s。系统没有 `/usr/bin/time`，安装和测试均改用 shell 时间戳计时；这不是测试失败原因。

## 失败定位

### 1. publish smoke: CI covers supported runtimes, clean install, bootstrap, and Docker round-trip

- 结果：代码/配置问题，不是环境问题。
- 位置：`test/f-publish-smoke.test.mjs:98`。
- 断言要求 CI 声明 Node `22.13.x` 与 `24.x` 两个运行时。
- 实际配置：`.github/workflows/ci.yml:22` 只有 `node-version: 22`，没有所需的运行时矩阵。
- 独立复现：`node --test test/f-publish-smoke.test.mjs`
  - 测试数：10
  - 通过：9
  - 失败：1
  - 跳过：0
  - Node 测试报告耗时：5.654s
  - 命令墙钟耗时：6.052s
- 结论：合并后的 CI 工作流未满足现有发布冒烟测试契约；本机 Node 版本、Python 版本和依赖安装均正常，不能归因于环境。

## 验证范围

- 未修改业务代码或 CI 配置，仅新增本报告。
- 未读取认证示例文档，测试输出未写入本报告。
- 全量测试日志保存在临时路径 `/tmp/regression-r2-test.log`，未纳入提交。
