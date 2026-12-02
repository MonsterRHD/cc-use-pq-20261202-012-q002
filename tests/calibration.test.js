import test from 'node:test';
import assert from 'node:assert/strict';
import { scenario, seal, network, publish } from './support.js';
import { digest } from '../src/contract.js';
import { ZERO } from '../src/persistence/journal.js';
import { send } from '../src/ingest/transport.js';

function code(expected) {
  return error => error.code === expected;
}

// 用一组来源原时钟读数构造连续签章链（previous 摘要逐帧衔接）。
function clockChain(fixture, stamps, change = {}) {
  const frames = [];
  let previous = ZERO;
  stamps.forEach((stamp, index) => {
    const frame = fixture.frame(index + 1, previous, { stamp, ...change });
    frames.push(frame);
    previous = digest(frame);
  });
  return frames;
}

test('calibration registry saves confirmed ranges, error bounds and source generation', t => {
  const f = scenario(t, 3);
  const added = f.apply('add-calibration', {
    source: 'station', epoch: 1, starts: 2999900, ends: 3000100,
    offset: 30, bound: 2, note: '对照本机标准钟确认',
  });
  assert.equal(added.number, 1);
  assert.equal(added.status, 'confirmed');
  assert.equal(added.confirmedAt, added.created);
  const list = f.apply('calibrations', { source: 'station' });
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].starts, 2999900);
  assert.equal(list.items[0].ends, 3000100);
  assert.equal(list.items[0].offset, 30);
  assert.equal(list.items[0].bound, 2);
  assert.equal(list.items[0].epoch, 1);
  const one = f.apply('calibration', { number: 1 });
  assert.equal(one.usages.length, 0);
  assert.deepEqual(one.correctsRecord, null);
  // 完全相同的段重复登记返回既有记录，不重复入账。
  const again = f.apply('add-calibration', {
    source: 'station', starts: 2999900, ends: 3000100, offset: 30, bound: 2,
  });
  assert.equal(again.duplicate, true);
  assert.equal(again.number, 1);
  assert.throws(() => f.apply('add-calibration', { source: 'station', epoch: 9, starts: 1, ends: 2 }),
    code('unknown'));
  assert.throws(() => f.apply('add-calibration', { source: 'station', starts: 10, ends: 9 }), code('value'));
  const kinds = f.apply('events', { limit: 100 }).items.map(event => event.kind);
  assert.ok(kinds.includes('calibration-added'));
  const audit = f.apply('inspect');
  assert.equal(audit.ok, true, JSON.stringify(audit.findings));
  assert.equal(audit.counts.calibrations, 1);
});

test('confirmed calibration attributes drifted old-clock frames into the scheduled period', t => {
  const f = scenario(t, 3);
  f.apply('add-calibration', { source: 'station', starts: 2999900, ends: 3000100, offset: 30, bound: 2 });
  const frames = clockChain(f, [2999975, 2999977, 2999979]);
  // 先送乱序尾帧，验证校准不改变链路排队与补齐语义。
  f.center.submit(frames[2]);
  const first = f.center.submit(frames[0]);
  assert.equal(first.value.high, 1);
  const second = f.center.submit(frames[1]);
  assert.equal(second.value.high, 3);
  assert.deepEqual(second.value.progressed, [2, 3]);

  // 原始签章时刻与序号原样可查，新解释并列给出。
  const observations = f.apply('observations', { assignment: 'morning' });
  assert.deepEqual(observations.items.map(item => item.seq), [1, 2, 3]);
  assert.deepEqual(observations.items.map(item => item.readings[0].stamp), [2999975, 2999977, 2999979]);
  assert.deepEqual(observations.items.map(item => item.attribution.attributedStamp), [3000005, 3000007, 3000009]);
  assert.equal(observations.items[0].attribution.state, 'attributed');
  assert.equal(observations.items[0].attribution.calibNumber, 1);

  const lane = f.apply('lane', { assignment: 'morning' });
  assert.equal(lane.high, 3);
  assert.equal(lane.timePending, 0);

  seal(f);
  const preview = f.apply('preview', f.scope());
  assert.equal(preview.summary.state, 'complete');
  const air = preview.summary.metrics.find(channel => channel.channel === 'air-index');
  assert.deepEqual(air.value, { count: 3, min: 201, max: 203, sum: 606 });
  const entry = preview.summary.assignments[0];
  assert.equal(entry.time.basis, 'calibrated');
  assert.equal(entry.time.counts.pending, 0);
  assert.deepEqual(entry.time.calibrations.map(c => c.number), [1]);

  const report = publish(f);
  assert.equal(report.revision, 1);
  assert.equal(f.apply('historical-report', { report: report.number }).valid, true);
  const view = f.apply('report', { report: report.number });
  const frozen = view.summary.assignments[0].time.frames;
  assert.equal(frozen[0].rawStamp, 2999975);
  assert.equal(frozen[0].estStamp, 3000005);
  assert.equal(frozen[0].calibNumber, 1);
  assert.equal(f.apply('inspect').ok, true);
});

test('records that may cross a boundary stay pending, are excluded once, and keep chain evidence', t => {
  const f = scenario(t, 3);
  f.assignment('evening', 'station', 2, { starts: 3000060, ends: 3000120 });
  f.apply('add-calibration', { source: 'station', starts: 2999900, ends: 3000200, offset: 0, bound: 5 });
  // seq2/3 的误差区间跨过 morning 结束边界 3000060。
  const frames = clockChain(f, [3000050, 3000057, 3000058]);
  for (const frame of frames) f.center.submit(frame);

  const pending = f.apply('pending-attributions', {}).items;
  assert.deepEqual(
    pending.map(item => [item.assignment, item.seq, item.reason]).sort(),
    [['morning', 2, 'boundary-cross'], ['morning', 3, 'boundary-cross']],
  );
  assert.deepEqual(pending.find(item => item.seq === 2).lo, 3000052);
  assert.deepEqual(pending.find(item => item.seq === 2).hi, 3000062);

  // 链路收件事实与时间待核分离：三帧连续签章链全部确认，后续证据不丢。
  const lane = f.apply('lane', { assignment: 'morning' });
  assert.equal(lane.high, 3);
  assert.equal(lane.status, 'open');
  assert.equal(lane.timePending, 2);
  const evidence = f.apply('evidence-index', { assignment: 'morning', seq: 2 });
  assert.ok(evidence.events.some(event => event.kind === 'packet-accepted'));
  assert.ok(evidence.events.some(event => event.kind === 'attribution-decided'));
  assert.equal(evidence.acknowledgements[0].state, 'accepted');
  assert.equal(evidence.attribution.state, 'pending');

  seal(f); // 仅 morning 到达补收截止；evening 仍开放。
  const morning = f.apply('preview', f.scope(3000000, 3000060)).summary
    .assignments.find(entry => entry.assignment === 'morning');
  assert.ok(morning.reasons.includes('time-attribution-pending'));
  assert.equal(morning.channels[0].accepted, 1); // 只有确定的 seq1 计入
  assert.equal(morning.time.counts.pending, 2);

  // 相邻 evening 时段也不能把横跨帧重复入报。
  const eveningPreview = f.apply('preview', { plot: 'north', starts: 3000060, ends: 3000120 }).summary;
  const evening = eveningPreview.assignments.find(entry => entry.assignment === 'evening');
  assert.equal(evening.channels[0].accepted, 0);

  assert.throws(() => publish(f, f.scope(3000000, 3000060)), code('coverage'));
  const monitor = f.apply('monitor', { plot: 'north' });
  const morningRow = monitor.items.find(row => row.code === 'morning');
  assert.equal(morningRow.timePending, 2);
  assert.equal(f.apply('inspect').ok, true);
});

test('calibration approved after frames arrived reprocesses the existing pending facts', t => {
  const f = scenario(t, 2);
  // 先登记待复核段：当时不能用它猜时间，边缘帧按“已纳管但无确认解释”保留为待核。
  const draft = f.apply('add-calibration', {
    source: 'station', starts: 2999900, ends: 3000100, offset: 30, bound: 2, status: 'proposed',
  });
  assert.equal(draft.status, 'proposed');
  const frames = clockChain(f, [2999975, 2999977]);
  for (const frame of frames) f.center.submit(frame);

  let pending = f.apply('pending-attributions', { assignment: 'morning' }).items;
  assert.deepEqual(pending.map(item => item.seq), [1, 2]);
  assert.ok(pending.every(item => item.reason === 'awaiting-calibration' && item.calibNumber === null));
  assert.equal(f.apply('lane', { assignment: 'morning' }).high, 2);

  // 确认前的重算不能凭空采用待复核术语。
  const before = f.apply('reprocess-attributions', { source: 'station' });
  assert.equal(before.pending, 2);
  assert.equal(before.changed, 0);

  // 校准复核批准并办理既有事实。
  const confirmed = f.apply('confirm-calibration', { number: draft.number, note: '比对基准钟后批准' });
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.changed, true);
  assert.equal(confirmed.reprocessed.pending, 0);

  const attrs = f.apply('attributions', { assignment: 'morning' }).items;
  assert.deepEqual(attrs.map(item => [item.seq, item.state, item.calibNumber, item.estStamp]),
    [[1, 'attributed', 1, 3000005], [2, 'attributed', 1, 3000007]]);

  // 重复办理幂等，不追加变化。
  const again = f.apply('reprocess-attributions', { assignment: 'morning' });
  assert.equal(again.changed, 0);
  assert.equal(f.apply('inspect').ok, true);
});

test('unmanaged sources keep the strict source-clock boundary rejection', t => {
  const f = scenario(t, 3);
  const outside = f.frame(1, ZERO, { stamp: 2999999 });
  assert.throws(() => f.center.submit(outside), code('time_scope'));
  const future = f.frame(1, ZERO, { stamp: f.at + 100 });
  assert.throws(() => f.center.submit(future), code('time_scope'));
  assert.equal(f.apply('inspect').counts.packets, 0);
});

test('correcting one calibration segment does not rewrite published reports but exposes affected range', t => {
  const f = scenario(t, 2);
  f.at = 3000010;
  const first = f.apply('add-calibration', { source: 'station', starts: 2999900, ends: 3000100, offset: 0, bound: 2 });
  // 两帧都能在原解释下确定归属并发布。
  const frames = clockChain(f, [3000005, 3000055]);
  for (const frame of frames) f.center.submit(frame);
  seal(f);
  const reportOne = publish(f);
  assert.equal(reportOne.revision, 1);
  const frozenSummary = f.apply('report', { report: reportOne.number }).summary;
  assert.deepEqual(frozenSummary.assignments[0].time.calibrations.map(c => c.number), [1]);
  assert.equal(frozenSummary.assignments[0].time.frames[1].bound, 2);

  // 之后更正同一段：追加新段并把误差界限收窄，只影响新的归属办理。
  f.at = 3000300;
  const corrected = f.apply('correct-calibration', { number: first.number, bound: 1, note: '复测收窄界限' });
  assert.equal(corrected.number, 2);
  assert.equal(corrected.corrects, 1);
  assert.equal(corrected.reprocessed.changed, 2);

  // 已发布报告 #1 的摘要与签章事实原样保留，历史重放仍一致。
  const stillOne = f.apply('report', { report: reportOne.number });
  assert.equal(stillOne.checksum, reportOne.checksum);
  assert.equal(stillOne.summary.assignments[0].time.frames[1].bound, 2);
  assert.equal(f.apply('historical-report', { report: reportOne.number }).valid, true);

  // 影响面查询：报告采用的旧解释 + 后来新增的段与逐帧变化。
  const impact = f.apply('calibration-impact', { report: reportOne.number });
  assert.deepEqual(impact.affectedRanges.map(range => range.calibration), [2]);
  assert.ok(impact.changes.some(change => change.seq === 2 && change.before.bound === 2 && change.after.bound === 1));
  const lineage = f.apply('calibration-impact', { calibration: first.number });
  assert.deepEqual(lineage.calibration.correctedBy, [2]);
  assert.ok(lineage.reportUsages.some(usage => usage.report === reportOne.number && usage.seq === 2));

  // 新预览的时间解释改变，必须重新预览并承接发布修订 2；旧报告被取代但不被改写。
  const preview = f.apply('preview', f.scope());
  assert.equal(preview.summary.assignments[0].time.calibrations[0].number, 2);
  const reportTwo = f.apply('publish-report', { ...f.scope(), expectChecksum: preview.checksum, prior: reportOne.number });
  assert.equal(reportTwo.revision, 2);
  assert.equal(reportTwo.prior, reportOne.number);
  const compared = f.apply('compare-reports', { left: reportOne.number, right: reportTwo.number });
  assert.equal(compared.assignments[0].kind, 'changed');
  const oldStatus = f.apply('report', { report: reportOne.number }).status;
  assert.equal(oldStatus, 'superseded');
  assert.equal(f.apply('historical-report', { report: reportOne.number }).valid, true);
  assert.equal(f.apply('inspect').ok, true);
});

test('the two observation zones keep independent calibration generations and interpretations', t => {
  const f = scenario(t, 1);
  f.apply('add-plot', { plot: 'south', label: '南区观测地' });
  f.add('south-station', 'south');
  f.assignment('south-morning', 'south-station', 1, { starts: 3000000, ends: 3000060 });
  f.apply('add-calibration', { source: 'station', starts: 2999900, ends: 3000100, offset: 20, bound: 1 });
  f.apply('add-calibration', { source: 'south-station', epoch: 1, starts: 2999900, ends: 3000100, offset: -40, bound: 1 });

  const north = f.frame(1, ZERO, { stamp: 2999985 }); // +20 -> 3000005
  const south = f.frame(1, ZERO, { source: 'south-station', assignment: 'south-morning', stamp: 3000045 }); // -40 -> 3000005
  f.center.submit(north);
  f.center.submit(south);

  const northAttr = f.apply('attributions', { assignment: 'morning' }).items[0];
  const southAttr = f.apply('attributions', { assignment: 'south-morning' }).items[0];
  assert.equal(northAttr.estStamp, 3000005);
  assert.equal(northAttr.calibNumber, 1);
  assert.equal(southAttr.estStamp, 3000005);
  assert.equal(southAttr.calibNumber, 2);

  seal(f);
  const northPreview = f.apply('preview', { plot: 'north', starts: 3000000, ends: 3000060 });
  assert.equal(northPreview.summary.assignments.length, 1);
  assert.equal(northPreview.summary.state, 'complete');
  const southPreview = f.apply('preview', { plot: 'south', starts: 3000000, ends: 3000060 });
  assert.equal(southPreview.summary.assignments[0].assignment, 'south-morning');
  assert.equal(southPreview.summary.state, 'complete');
  assert.equal(f.apply('inspect').ok, true);
});

test('real loopback intake applies calibration and receipts still bind the original frame', async t => {
  const f = scenario(t, 2);
  const { port } = await network(f, t);
  f.apply('add-calibration', { source: 'station', starts: 2999900, ends: 3000100, offset: 30, bound: 2 });
  const frames = clockChain(f, [2999975, 2999977]);
  await Promise.all([send(port, frames[1]), send(port, frames[0])]);
  // 并发乱序后两条链都已连续确认（先到的尾帧回执可能是 waiting，属正常）。
  assert.equal(f.apply('lane', { assignment: 'morning' }).high, 2);
  const retry = await send(port, frames[1]);
  assert.equal(retry.value.duplicate, true);
  assert.equal(retry.value.state, 'accepted');
  assert.equal(f.apply('verify-receipt', retry).valid, true);
  const attrs = f.apply('attributions', { assignment: 'morning' }).items;
  assert.equal(attrs.length, 2);
  assert.ok(attrs.every(item => item.state === 'attributed'));
  assert.equal(f.apply('inspect').ok, true);
});

test('calibration arriving after ordinary receipt reinterprets stored frames on reprocess', t => {
  const f = scenario(t, 2);
  f.at = 3000030;
  // 无校准时帧按旧原时钟正常接收（stamp 就在预约窗内且不晚于中心钟）。
  const frames = clockChain(f, [3000010, 3000020]);
  for (const frame of frames) f.center.submit(frame);
  let attrs = f.apply('attributions', { assignment: 'morning' }).items;
  assert.ok(attrs.every(item => item.mode === 'raw' && item.calibNumber === null && item.state === 'attributed'));

  // 事后批准的校准说明该时钟其实快 40 秒：新解释把读数移到窗外。
  f.apply('add-calibration', { source: 'station', starts: 2999900, ends: 3000100, offset: -40, bound: 1 });
  const before = f.apply('reprocess-attributions', { assignment: 'morning' });
  assert.equal(before.changed, 2);
  attrs = f.apply('attributions', { assignment: 'morning' }).items;
  assert.deepEqual(attrs.map(item => [item.seq, item.state, item.reason, item.estStamp]),
    [[1, 'pending', 'outside-window', 2999970], [2, 'pending', 'outside-window', 2999980]]);
  // 报告因此不再完整；原始证据与日志仍可核查。
  seal(f);
  const preview = f.apply('preview', f.scope());
  assert.equal(preview.summary.state, 'incomplete');
  assert.ok(preview.summary.assignments[0].reasons.includes('time-attribution-pending'));
  assert.equal(f.apply('inspect').ok, true);
});

test('management aliases and lenient term names drive the same calibration workflow', t => {
  const f = scenario(t, 1);
  const created = f.apply('register-calibration', {
    source: 'station', start: 2999900, until: 3000100, correction: 30, errorBound: 2,
  });
  assert.equal(created.number, 1);
  assert.equal(created.offset, 30);
  assert.equal(created.bound, 2);
  const listed = f.apply('clock-calibrations', {});
  assert.equal(listed.items.length, 1);
  const trace = f.apply('calibration-trace', { assignment: 'morning' });
  assert.equal(trace.attributions.length, 0);
  const frame = clockChain(f, [2999975])[0];
  f.center.submit(frame);
  const traced = f.apply('attribution-trace', { assignment: 'morning', seq: 1 });
  assert.equal(traced.attributions[0].state, 'attributed');
  assert.equal(f.apply('inspect').ok, true);
});
