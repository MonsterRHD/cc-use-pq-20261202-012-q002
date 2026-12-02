import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Center } from './center.js';
import { Outbox } from './ingest/outbox.js';
import { createServer, listen, send } from './ingest/transport.js';
import { envelope } from './ingest/wire.js';
import { digest } from './contract.js';
import { ZERO } from './persistence/journal.js';

export class Fixture {
  constructor(folder, start = 3000000) {
    this.folder = folder;
    this.at = start;
    this.key = randomBytes(32).toString('hex');
    this.path = join(folder,'center.sqlite');
    this.open(true);
    this.apply('add-plot',{plot:'north',label:'合成观测区'});
    this.keys = {};
    this.add('station');
  }

  open(create = false) {
    this.center = new Center(this.path,this.key,() => this.at,create);
  }

  restart() {
    this.center.close();
    this.open();
  }

  apply(action,body) { return this.center.operate(action,body); }

  add(source,plot='north') {
    this.keys[source] = randomBytes(32).toString('hex');
    return this.apply('add-source',{source,plot,label:source,material:this.keys[source]});
  }

  assignment(code='morning',source='station',expected=3,change={}) {
    return this.apply('open-assignment',{assignment:code,source,starts:this.at,ends:this.at+60,
      channels:['air-index','soil-index'],expected,...change});
  }

  frame(seq,previous=ZERO,change={}) {
    const source=change.source ?? 'station';
    const value={format:1,source,epoch:1,assignment:'morning',seq,previous,
      stamp:this.at,readings:[{channel:'air-index',value:200+seq,quality:'ok'},
        {channel:'soil-index',value:400+seq,quality:'ok'}],...change};
    return envelope(this.keys[source],value);
  }

  scope(starts=3000000,ends=3000060,plot='north') {
    return {plot,starts,ends};
  }

  outbox(folder='outbox',source='station',assignment='morning',epoch=1) {
    return new Outbox(join(this.folder,folder),{source,assignment,epoch,
      material:this.keys[source],receiptMaterial:this.apply('receipt-key').publicKey});
  }
}

function ensure(value,message) {
  if (!value) throw new Error(message);
}

// 校准演示：同一合成账本内，旧原时钟帧先按已批准校准确定归属；
// 横跨边界的帧先待核，收窄并更正校准后重新办理、发布第二份报告。
function calibrationWalkthrough(parentFolder) {
  const folder = join(parentFolder, 'clock-calibration');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const f = new Fixture(folder, 4000000);
  try {
    f.assignment('clocked', 'station', 3, { starts: 4000000, ends: 4000060 });
    const cal = f.apply('add-calibration', {
      source: 'station', epoch: 1, starts: 3999900, ends: 4000100,
      offset: 30, bound: 2, note: '演示：本机旧时钟慢 30 秒',
    });
    const oldStamps = [3999975, 3999977, 3999979];
    let previous = ZERO;
    const mapped = [];
    for (let i = 1; i <= 3; i++) {
      const frame = f.frame(i, previous, { assignment: 'clocked', stamp: oldStamps[i - 1] });
      previous = digest(frame);
      const receipt = f.center.submit(frame);
      ensure(receipt.value.state === 'accepted', '校准帧未连续接收');
      mapped.push({ seq: i, oldClock: oldStamps[i - 1], attributed: oldStamps[i - 1] + cal.offset });
    }
    f.at = 4000180;
    f.apply('sweep', {});
    const firstPreview = f.apply('preview', { plot: 'north', starts: 4000000, ends: 4000060 });
    ensure(firstPreview.summary.state === 'complete', '校准场景预览不完整');
    const firstReport = f.apply('publish-report', {
      plot: 'north', starts: 4000000, ends: 4000060, expectChecksum: firstPreview.checksum,
    });
    ensure(f.apply('historical-report', { report: firstReport.number }).valid, '校准报告历史复核失败');

    // 边界横跨：两帧的 ±5 秒区间越过 4000060，先保留待核。
    f.at = 4000200;
    f.assignment('edge', 'station', 2, { starts: 4001000, ends: 4001060 });
    const wide = f.apply('add-calibration', {
      source: 'station', starts: 4000900, ends: 4001200, offset: 0, bound: 5,
    });
    const edgeStamps = [4001057, 4001058];
    previous = ZERO;
    for (let i = 1; i <= 2; i++) {
      const frame = f.frame(i, previous, { assignment: 'edge', stamp: edgeStamps[i - 1] });
      previous = digest(frame);
      f.center.submit(frame);
    }
    const pendingBefore = f.apply('pending-attributions', { assignment: 'edge' }).items;
    ensure(pendingBefore.length === 2, '跨边界帧应保留为待核');
    const corrected = f.apply('correct-calibration', { number: wide.number, bound: 1 });
    ensure(corrected.reprocessed.pending === 0, '更正后待核应可重新办理');
    f.at = 4001200;
    f.apply('sweep', {});
    const edgePreview = f.apply('preview', { plot: 'north', starts: 4001000, ends: 4001060 });
    ensure(edgePreview.summary.state === 'complete', '更正后边缘时段仍不完整');
    const edgeReport = f.apply('publish-report', {
      plot: 'north', starts: 4001000, ends: 4001060, expectChecksum: edgePreview.checksum,
    });
    const impact = f.apply('calibration-impact', { report: firstReport.number });
    const audit = f.apply('inspect');
    ensure(audit.ok, '校准演示账本核查失败: ' + JSON.stringify(audit.findings));
    return {
      deterministic: { calibration: cal.number, report: firstReport.number, frames: mapped, historicalValid: true },
      boundary: {
        wideCalibration: wide.number, correctedCalibration: corrected.number,
        pendingBefore: pendingBefore.map(item => ({ seq: item.seq, reason: item.reason })),
        report: edgeReport.number,
      },
      laterRangesAffectingFirstReport: impact.affectedRanges.map(range => range.calibration),
      auditOk: audit.ok,
    };
  } finally {
    f.center.close();
  }
}

export async function demo() {
  const folder=mkdtempSync(join(tmpdir(),'fieldwatch-'));
  const fixture=new Fixture(folder);
  const server=createServer(fixture.center);
  try {
    const port=await listen(server);
    fixture.assignment();
    const first=fixture.frame(1);
    const second=fixture.frame(2,digest(first));
    const third=fixture.frame(3,digest(second));
    const lost=await send(port,third);
    ensure(lost.value.state==='waiting','乱序未等待');
    const before=fixture.apply('preview',fixture.scope());
    ensure(before.summary.state==='incomplete','缺包没有阻止报告');
    await send(port,first);
    await send(port,second);
    const repeated=await send(port,third);
    ensure(repeated.value.duplicate && repeated.value.high===3,'恢复后没有补齐');
    fixture.at+=181;
    fixture.apply('sweep',{});
    const ready=fixture.apply('preview',fixture.scope());
    ensure(ready.summary.state==='complete','完整证据未就绪');
    const published=fixture.apply('publish-report',{...fixture.scope(),expectChecksum:ready.checksum});
    const proof=fixture.apply('report-proof',{report:published.number});
    ensure(fixture.apply('verify-report',proof).valid,'报告签章不能核对');
    const audit=fixture.apply('inspect');
    ensure(audit.ok,'账本无法独立核查');
    const calibration = calibrationWalkthrough(folder);
    return { high:repeated.value.high, report:published.number, complete:true, audit:audit.counts, calibration };
  } finally {
    await new Promise(resolve=>server.close(resolve));
    fixture.center.close();
    rmSync(folder,{recursive:true,force:true});
  }
}
