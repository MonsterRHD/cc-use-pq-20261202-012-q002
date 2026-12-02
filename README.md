# 农场遥测可信接收与审计

采集端按预约观测试段回传合成观测帧。中心核对采集端登记、材料代次、时段、序号和观测量范围。同一采集流的乱序帧暂存，只有连续确认后才进入可供报告使用的观测表。发现合法签章下的冲突时，该时段停止新增确认。错过截止的待收帧保留拒收依据。本项目用于安全接收和审计合成读数。

## 环境与使用

Node.js 22.23.4，使用原生 SQLite、HTTP 和密码库，业务运行无需第三方依赖。

```sh
npm test
npm run build
npm run demo
node src/cli.js help
```

演示启动本机回环 HTTP 服务，通过真实请求提交乱序帧，再补齐、结束观测试段并发布报告；随后另起一个合成校准场景，演示旧原时钟帧经已批准校准归属、跨边界帧待核、收窄更正后重新办理并发布，输出原始时刻与新解释的对照。独立验证可追溯到原始帧及报告截面。

管理员使用 `key` 与 `init` 生成私有中心材料和账本，以 `operate` 办理登记。输入为规范 JSON（可由 `src/contract.js` 中 canonical 函数生成）。管理员运行的目录应由本机账号独占，中心材料不得交给采集端。

- `add-plot` 接收 plot、label。 `add-source` 接收 source、plot、label、material（32 字节独立合成登记材料的十六进制表示）。
- `open-assignment` 接收 assignment、source、starts、ends、channels、expected。时间用整数 Unix 秒；预期帧数 1 至 180。支持 air-index、soil-index、light-index 三种合成量，允许范围为 0 至 1000。观测时段是左闭右开，等待补收最长到时段结束后 120 秒。
- 本机 `serve` 仅开放 `POST /intake`，使用规范 JSON 和 HMAC 身份绑定。 `outbox` 根据源登记配置提交，配置含 source、epoch、assignment、material、receiptMaterial。最后一项由管理员执行 `receipt-key` 取得的 Ed25519 公钥。每帧含完整范围、观测时刻、序号及前序包摘要。采集端验证中心回执，只有实际接收状态成立才在本机标记确认。中断后可以重送帧或用 `outbox bind` 导入原帧的合法确认。
- `lane`、`packets`、`observations`、`quality`、`monitor` 和 `diagnose` 提供管理端发现缺失与乱序的查询。 `review-anomaly` 保存复核意见，不把曾经冲突的链恢复为可信。
- 时钟校准（两个观测区的采集端各有本机时钟，偏差与积压都不能用中心收信时刻代替观测时刻）：`add-calibration` 接收 `source`、`epoch`（缺省取来源当前代次，必须是已登记材料代次）、`starts`、`ends`（校准适用时段，按采集端原时钟读数坐标，与帧 `stamp` 同尺度）、`offset`（归属时刻 = 原时钟 `stamp + offset`）、`bound`（误差界限秒，真实时刻落在 `est±bound`）与可选 `note`、`status`（`confirmed` 或缺省直接确认；`proposed` 仅保存待复核段）。输入也接受 `start/from/validFrom`、`end/until/validUntil`、`correction/drift/bias/shift`、`error/errorBound/margin/uncertainty` 等别名。`calibrations`、`calibration` 列出段与引用；`confirm-calibration`（别名 `review-calibration`、`approve-calibration`）批准待复核段并自动把新解释办理到该来源代次的既有归属事实；`correct-calibration` 以追加新段（`corrects` 指回旧段，旧段与已发布报告不动）更正某一段并重新办理；`reprocess-attributions`（别名 `reprocess-pending`、`resolve-pending`、`apply-calibration` 等）用当前已确认校准重算既有帧归属，幂等且只在解释变化时追加日志。
- 接收与归属分离：真实签章帧的原始 `stamp`、`seq`、校验和与 HMAC/Ed25519 证据原样保存在 `packets`/`observations`/回执中，永不改写。接收时若没有任何校准登记，仍按旧规则用来源时钟直接核预约时段（越界返回 `time_scope`）；存在已确认校准且按其误差范围可把整段不确定区间确定在登记时段 `[starts,ends)` 内时，帧按该校准解释归属并计入相应时段；不确定区间横跨时段边界（`boundary-cross`）、完全落在所有预约窗外（`outside-window`）或当时只有待复核校准/无适用确认段（`awaiting-calibration`）时，帧仍作为链路事实收下并维持连续签章链，但归属记为 `pending`（见 `attributions`、`pending-attributions`，`lane` 与 `monitor` 的 `timePending` 计数），不进入任何报告读数、不在两个时段重复入报，也不会用当时未确认的校准猜时间。校准事后批准或更正后，对既有待核事实重新办理即可转为 `attributed`。`observations` 与 `evidence-index` 同时返回原时钟 `stamp` 和校准后的 `attributedStamp/lo/hi/calibNumber`，旧原时钟与新解释均可复查。
- 报告冻结时间解释：`preview`/`publish-report` 的每个时段摘要新增 `time` 截面（`basis` 为 `source-clock`/`calibrated`/`mixed`，逐帧 `rawStamp→estStamp`、所用校准段与不确定区间、`counts`、`calibrations`）；有待核帧时原因含 `time-attribution-pending`，不能发布。报告一经发布，其摘要中的时间解释随报告校验和与签章固定；之后校准更正只影响新的预览/修订，不重写旧报告。`report` 可查看报告原来采用的时间解释，`calibration-impact`（`{report}` 或 `{calibration}` 或 `{assignment,seq}`）对照报告冻结解释与当前归属，列出后来新增的校准段、只受影响的范围与逐帧差异；`historical-report` 按原发布截点（含当时的 `attribution-decided` 日志）重放，校准事后变化不改变其复核结果。
- `preview` 接收 plot、starts、ends。报告必须覆盖完整观测窗，所有预期帧及对应的有效观测量都实际接收，且时段已经封闭。 `publish-report` 使用同样范围和 expectChecksum，报告改变后必须重新预览；已有报告可用 prior 关联。报告撤下或之后状态变化不破坏原有签章事实。
- `historical-report` 按原发布截点重放；`report-bundle` 生成可独立核验的报告及可找到的单帧签章回执。一份离线证明只能证明其给出的证据，离线时不能证明此刻报告未撤下。 `inspect` 独立对照权威记录、接收链与物化观测。 `freeze` 生成私有 SQLite 快照及独立签章清单，`verify-copy` 验证独立快照。
 
所有读数与标识都是本地合成样本。HTTP 接收面限本机回环，消息签章校验真实性和完整性。采集端 HMAC 材料及中心数据库必须由私有路径保护。报告与账本是独立用途，账本快照含内部数据和登记材料，只提供给系统管理员。
