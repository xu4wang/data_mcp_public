# P0：双模型 receipt-only 出口

## 边界

只在 `DATA_MCP_MODEL_MODE=dual` 且显式 `receipt-only`，或未指定策略而宿主声明
`result_delivery_receipt_only_v1` 时启用。显式 `legacy`、默认/显式单模型保持原输出。
没有改动宿主 botmux，没有加载 live 配置、重启服务或修改数据库授权。

MCP `tools/call` 使用请求级异步上下文，在统一成功响应出口重建允许字段。
投递、续办、投递状态、资源诊断、权限查询及其它非目录入口均不能透传结果诊断。
执行、续办及其状态/资源查询统一为 `{status:"submitted"}`，不代表已成功送达，
也不是重试许可。不向模型返回投递标识、成功标志或消息对象引用；真实状态留在宿主审计。
延迟、行数、空/非空、截断、完整性、压缩、chunk、
分析成败、观察时间、错误正文和阶段均不返回模型。

预检只返回 `success + query_plan_id` 或固定 `validation_error`，不透传驱动错误、
错误码、样本、动态列名、归一化 SQL 或执行诊断。可信目录发现与身份/计划入口保留；
DLC 发现只在成功的可信元数据响应时保留明确允许的目录字段，失败响应不透传。
内部鉴权校验接口的 `receipt_only` 严格布尔值只取宿主能力决定的请求上下文，不取模型参数。
该模式不执行原查询或表数据的 `LIMIT 0` 探针：CK 仅发固定的 `CHECK GRANT SELECT`
及 `DESCRIBE TABLE`，目标为已引用的物理标识符；DLC 沿用元数据/权限接口。
静态 AST/schema/权限可以影响校验状态，结果值不能。数据库不支持上述元数据命令时安全拒绝，
不回退数据探针。单模型保留原有探针和调用形态。

受保护正文和文件仍通过 `_meta.botmuxHostDelivery` 交给宿主，而不是外层模型。
这是现有宿主能力保证的私有交接，不代表该元数据本身可交给模型。
插件侧测试检查公开 `content`，宿主剥离/收据出口属于宿主现有边界，未在此实现。

`server.js` 没有结果驱动的 progress 通知；stderr 只保留固定配置/清理提示。
结果 worker 的 stderr 被消费而非转发；详细结果审计仍保留在私有存储，不能作为
模型工具响应。定向测试检查 stdout 公开内容与 stderr 中的合成秘密。

## SQL 与部署前提

沿用服务 SQL AST 守卫拒绝 FROM/JOIN 表函数，并要求物理表节点确为 Identifier，
不以函数的非空名称作为物理表权限检查依据。测试覆盖 URL、S3、file、remote、
cluster、别名、CTE、嵌套和 JOIN。服务查询仍沿用执行人身份及 ClickHouse `readonly=2`。
AST 守卫不是数据库最小权限的替代品，`readonly=2` 本身也不禁止外部读取。

**未完成的环境验收**：管理员仍须独立检查实际执行账号及继承角色，确认只授需要的
物理表 SELECT，不授 URL/FILE/S3/REMOTE 等外部源权限和建表/写入权限，并通过数据库
网络出口与文件访问配置限制外联/本地文件。DLC 同样需核对实际 CAM/执行角色及外部
数据源能力。本隔离仓库没有数据库/真实角色，不宣称上述部署已修改或已验证。
没有实现固定时长或流量填充，RPC 自然完成时间仍可被观察；本次移除的是模型载荷和
进度/日志中的显式结果衍生信息，不宣称消除了传输时序侧信道。

## 合成验证

从插件目录通过现有 HOME/进程围栏执行 `bun run test:receipt-only`；它构建后运行
出口投影、真实 MCP 模式路由、投递与续办测试。模式路由同时交错提交有/无保护能力的
请求，验证请求级异步上下文隔离，并覆盖显式 legacy 和带 receipt-only 配置的单模型。
投影用例改变行数、空/非空、截断、压缩、分析失败、资源记录数和原始错误，公开收据不变。
移除出口投影的变异复验以退出码 1 咬红，恢复后通过。

另执行 `validate.mjs`、`test-service-error-boundary.mjs`、`test-host-result-delivery.mjs`、
`test-result-followup.mjs`、`test-delivery-state.mjs`、`test-private-lark-tools.mjs`、
`test-private-lark-channel.mjs`、私有工具 review/transport/scratch 与 resource scope 测试。
Python 定向集为 `tests/test_sql_guard.py tests/test_tchouse_c_query_executor.py
tests/test_query_plan.py tests/test_service.py`，134 项通过。

## 私有文档与 Base 写入桥接

沿用私有工具租约、原生 FD 控制和既有操作确认，不增加业务模板或新执行器。
每次受控写入前，以宿主私有签名 IPC 发送 `objects.begin`；真实 provider ACK
验证后发送 `objects.ack`。报文只含当前 caller、操作/结果版本、原生请求指纹和
根对象 ID，不含写入正文、标题、查询参数或 provider 错误。host 必须先持久化
pending，再允许外部写入；ACK 登记失败保留原生签名证明，恢复只重试登记，
不能重新发送 HTTP 写入。

支持 bot 新建并写入文档/Base，以及本人有 edit 权限的已有目标。新建根对象
的后续写入只复用宿主记录的同应用、会话、用户来源。宿主负责只给提问人增加
view 权限并用本人身份验证，再将 provider 元数据中的链接投回原话题。view
权限不代表授权编排模型读取结果。

owner 转移是另一个明确请求：原生请求的目标固定为本轮真人、根对象不变，
bot 只保留 edit，不移除原 bot，沿用逐次操作确认，并要求宿主从本轮真人原文
验证转移意图。文档使用 docx、Base 使用 bitable，不允许模型任意指定接收人。

新增 `scripts/test-user-authorized-resource-bridge.mjs` 已接入现有
`test:operation-components`。它覆盖原生 ACK 到私有 helper IPC 的合成链路、已有
目标拒绝、新建带内容、pending 恢复、撤权、截止时间和文档/Base 转移约束。
实际飞书租户权限/分享/链接投递尚需集成环境验收；本地测试不替代线上证据。
