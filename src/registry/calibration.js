import { record, id, text, integer, fail, canonical, digest, selectPage } from '../contract.js';
import { missing } from '../persistence/database.js';
import * as sources from './sources.js';

// 时钟校准与时间归属。
//
// 时间解释模型：校准段的适用时段 [starts,ends) 以采集端原时钟读数（帧 stamp 同尺度）
// 记录；已确认校准给出修正 offset 与误差界限 bound：
//   归属点时刻 est = stamp + offset；真实时刻按误差界限落在 [est-bound, est+bound]。
// 校准只提供“时间解释”，帧的原始 stamp/seq/checksum/签章与链路证据永远不改写。

export const SNAPSHOT_KEYS = [
  'seq', 'assignment', 'source', 'epoch', 'rawStamp', 'mode', 'state', 'reason',
  'calibNumber', 'calibStarts', 'calibEnds', 'offset', 'bound', 'estStamp', 'lo', 'hi',
];

const ADD_OPTIONAL = [
  'epoch', 'note', 'status', 'state', 'confirm', 'corrects', 'apply', 'reprocess',
  'starts', 'ends', 'offset', 'bound',
  'start', 'from', 'validFrom', 'end', 'until', 'validUntil',
  'correction', 'drift', 'bias', 'shift', 'error', 'errorBound', 'margin', 'uncertainty', 'tolerance',
];

function pick(raw, keys, fallback = undefined) {
  for (const key of keys) {
    if (raw[key] !== undefined && raw[key] !== null) return raw[key];
  }
  return fallback;
}

export function getCalibration(db, number) {
  return missing(db.prepare('SELECT * FROM calibrations WHERE number=?').get(number), '没有对应时钟校准');
}

export function descriptor(row, extra = {}) {
  return {
    number: row.number, source: row.source, epoch: row.epoch,
    starts: row.starts, ends: row.ends, offset: row.offset, bound: row.bound,
    status: row.status, note: row.note, created: row.created, confirmedAt: row.confirmed_at,
    corrects: row.corrects, digest: row.digest, ...extra,
  };
}

function correctedBy(db, number) {
  return db.prepare('SELECT number FROM calibrations WHERE corrects=? ORDER BY number').all(number)
    .map(row => row.number);
}

export function applicableCalibration(db, source, epoch, stamp) {
  // 同来源代次、按原时钟坐标覆盖该读数的最新已确认段；更正段以追加方式生效。
  return db.prepare(`
    SELECT * FROM calibrations
    WHERE source=? AND epoch=? AND status='confirmed' AND starts<=? AND ends>?
    ORDER BY number DESC LIMIT 1
  `).get(source, epoch, stamp, stamp);
}

function hasAnyCalibration(db, source, epoch) {
  return Boolean(db.prepare('SELECT 1 FROM calibrations WHERE source=? AND epoch=? LIMIT 1').get(source, epoch));
}

export function rawSnapshot(assignment, value) {
  const stamp = value.stamp;
  return {
    seq: value.seq, assignment: assignment.code ?? assignment.assignment,
    source: assignment.source, epoch: assignment.epoch,
    rawStamp: stamp, mode: 'raw', state: 'attributed', reason: null,
    calibNumber: null, calibStarts: null, calibEnds: null, offset: null, bound: null,
    estStamp: stamp, lo: stamp, hi: stamp,
  };
}

// 依据一条校准段（或无校准）判定帧相对其登记时段的归属。纯函数，不落库。
export function decide(assignment, value, calib) {
  const base = rawSnapshot(assignment, value);
  if (!calib) {
    if (value.stamp >= assignment.starts && value.stamp < assignment.ends) return base;
    return { ...base, state: 'pending', reason: 'awaiting-calibration' };
  }
  const est = value.stamp + calib.offset;
  const lo = est - calib.bound;
  const hi = est + calib.bound;
  const snap = {
    ...base, mode: 'calibrated', state: 'attributed', reason: null,
    calibNumber: calib.number, calibStarts: calib.starts, calibEnds: calib.ends,
    offset: calib.offset, bound: calib.bound, estStamp: est, lo, hi,
  };
  const pointInside = assignment.starts <= est && est < assignment.ends;
  const intervalInside = assignment.starts <= lo && hi < assignment.ends;
  if (pointInside && intervalInside) return snap;
  if (hi < assignment.starts || lo >= assignment.ends) {
    return { ...snap, state: 'pending', reason: 'outside-window' };
  }
  return { ...snap, state: 'pending', reason: 'boundary-cross' };
}

// 接收时的时间门：保持无校准登记时的旧 time_scope 行为；校准已确认或来源已纳入
// 校准管理（含待复核段）时，真实签章帧一律先作为链路事实收下，归属另行待核。
export function gate(db, assignment, value, at) {
  const rawWindowOk = value.stamp >= assignment.starts && value.stamp < assignment.ends;
  const notFuture = value.stamp <= at;
  const calib = applicableCalibration(db, assignment.source, assignment.epoch, value.stamp);
  if (rawWindowOk && notFuture) return decide(assignment, value, calib);
  if (calib) return decide(assignment, value, calib);
  if (hasAnyCalibration(db, assignment.source, assignment.epoch)) {
    return { ...rawSnapshot(assignment, value), state: 'pending', reason: 'awaiting-calibration' };
  }
  fail('time_scope', '观测帧超出已登记时段或范围');
}

export function rowSnapshot(row) {
  if (!row) return null;
  return {
    seq: row.seq, assignment: row.assignment, source: row.source, epoch: row.epoch,
    rawStamp: row.raw_stamp, mode: row.mode, state: row.state, reason: row.reason,
    calibNumber: row.calib_number, calibStarts: row.calib_starts, calibEnds: row.calib_ends,
    offset: row.offset, bound: row.bound, estStamp: row.est_stamp, lo: row.lo, hi: row.hi,
  };
}

// 独立核查时的时间接收一致性：原始时间仍满足旧窗口策略，或该帧留下过
// 可核对的归属决定（校准解释/待核事实）。
export function storedFrameTimeOk(db, assignment, value, receivedAt) {
  const rawOk = value.stamp >= assignment.starts && value.stamp < assignment.ends && value.stamp <= receivedAt;
  if (rawOk) return true;
  return Boolean(db.prepare(`
    SELECT 1 FROM attributions a
    WHERE a.assignment=? AND a.seq=?
      AND EXISTS (SELECT 1 FROM journal j
        WHERE j.kind='attribution-decided' AND j.subject=a.assignment
          AND json_extract(j.details,'$.seq')=a.seq)
    LIMIT 1
  `).get(assignment.code, value.seq));
}

export function snapshotFromRecord(record) {
  const out = {};
  for (const key of SNAPSHOT_KEYS) out[key] = record[key] === undefined ? null : record[key];
  return out;
}

const UPSERT = `
  INSERT INTO attributions(assignment,seq,source,epoch,raw_stamp,mode,state,reason,
    calib_number,calib_starts,calib_ends,offset,bound,est_stamp,lo,hi,updated_at,journal_number)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(assignment,seq) DO UPDATE SET
    source=excluded.source, epoch=excluded.epoch, raw_stamp=excluded.raw_stamp, mode=excluded.mode,
    state=excluded.state, reason=excluded.reason, calib_number=excluded.calib_number,
    calib_starts=excluded.calib_starts, calib_ends=excluded.calib_ends, offset=excluded.offset,
    bound=excluded.bound, est_stamp=excluded.est_stamp, lo=excluded.lo, hi=excluded.hi,
    updated_at=excluded.updated_at, journal_number=excluded.journal_number
`;

// 持久化一次归属决定并写入签章日志；返回是否发生变化。
export function saveDecision(db, at, snap, journal, phase = 'receive') {
  const existing = db.prepare('SELECT * FROM attributions WHERE assignment=? AND seq=?')
    .get(snap.assignment, snap.seq);
  if (existing && canonical(rowSnapshot(existing)) === canonical(snap)) return { changed: false, number: existing.journal_number };
  const number = journal.append(db, at, 'attribution-decided', snap.assignment, { phase, ...snap });
  db.prepare(UPSERT).run(
    snap.assignment, snap.seq, snap.source, snap.epoch, snap.rawStamp, snap.mode, snap.state, snap.reason,
    snap.calibNumber, snap.calibStarts, snap.calibEnds, snap.offset, snap.bound,
    snap.estStamp, snap.lo, snap.hi, at, number,
  );
  return { changed: true, number };
}

function readTerms(raw, old) {
  const starts = integer(pick(raw, ['starts', 'start', 'from', 'validFrom'], old?.starts), '适用开始');
  const ends = integer(pick(raw, ['ends', 'end', 'until', 'validUntil'], old?.ends), '适用结束', starts + 1);
  if (ends > starts + 86400 * 366) fail('value', '校准适用时段过长');
  const offset = integer(pick(raw, ['offset', 'correction', 'drift', 'bias', 'shift'], old?.offset ?? 0),
    '时钟偏差', -86400 * 366, 86400 * 366);
  const bound = integer(pick(raw, ['bound', 'error', 'errorBound', 'margin', 'uncertainty', 'tolerance'], old?.bound ?? 0),
    '误差界限', 0, 86400 * 366);
  const noteValue = pick(raw, ['note'], old?.note ?? null);
  const note = noteValue === null || noteValue === undefined ? null : text(noteValue, '校准说明', 500);
  return { starts, ends, offset, bound, note };
}

function insertSegment(db, at, raw, journal, { corrects = null, forceStatus = null } = {}) {
  const sourceCode = id(raw.source ?? raw.sourceCode, '采集端');
  const source = sources.source(db, sourceCode);
  const epoch = raw.epoch === undefined || raw.epoch === null ? source.epoch
    : integer(raw.epoch, '来源代次', 1);
  sources.material(db, source.code, epoch);
  const terms = readTerms(raw, null);
  let status = forceStatus ?? 'confirmed';
  if (forceStatus === null) {
    const inputStatus = raw.status ?? raw.state;
    if (inputStatus !== undefined) {
      status = chooseStatus(inputStatus);
      if (raw.confirm === false && status === 'confirmed') status = 'proposed';
    } else if (raw.confirm === false) {
      status = 'proposed';
    }
  }
  if (corrects !== null) {
    const prior = getCalibration(db, corrects);
    if (prior.source !== source.code || prior.epoch !== epoch) {
      fail('value', '更正段必须属于同一来源代次');
    }
  }
  const commitment = digest({ source: source.code, epoch, starts: terms.starts, ends: terms.ends,
    offset: terms.offset, bound: terms.bound });
  const duplicate = db.prepare(`
    SELECT * FROM calibrations WHERE source=? AND epoch=? AND starts=? AND ends=? AND offset=? AND bound=?
  `).get(source.code, epoch, terms.starts, terms.ends, terms.offset, terms.bound);
  if (duplicate) return { row: duplicate, duplicate: true };
  const confirmedAt = status === 'confirmed' ? at : null;
  const inserted = db.prepare(`
    INSERT INTO calibrations(source,epoch,starts,ends,offset,bound,status,note,created,confirmed_at,corrects,digest)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(source.code, epoch, terms.starts, terms.ends, terms.offset, terms.bound, status,
    terms.note, at, confirmedAt, corrects, commitment);
  const number = Number(inserted.lastInsertRowid);
  journal.append(db, at, 'calibration-added', source.code, {
    number, source: source.code, epoch, ...terms, status, corrects, digest: commitment,
  });
  if (corrects !== null) {
    journal.append(db, at, 'calibration-corrected', source.code,
      { number, corrects, range: { starts: terms.starts, ends: terms.ends } });
  }
  return { row: getCalibration(db, number), duplicate: false };
}

function chooseStatus(value) {
  if (['confirmed', 'proposed', 'draft', 'approved', 'active'].includes(value)) {
    return value === 'draft' ? 'proposed' : value === 'approved' || value === 'active' ? 'confirmed' : value;
  }
  fail('value', '校准状态超出允许集合');
}

export function add(db, at, raw, journal) {
  record(raw, ['source'], ADD_OPTIONAL);
  const { row, duplicate } = insertSegment(db, at, raw, journal);
  return descriptor(row, { duplicate, correctedBy: correctedBy(db, row.number) });
}

export function confirm(db, at, raw, journal) {
  record(raw, ['number'], ['note', 'comment', 'opinion', 'reviewNote', 'reason', 'apply', 'reprocess', 'auto']);
  const row = getCalibration(db, integer(raw.number, '校准号', 1));
  let changed = false;
  if (row.status !== 'confirmed') {
    const noteInput = raw.note ?? raw.comment ?? raw.opinion ?? raw.reviewNote ?? raw.reason;
    const note = noteInput === undefined ? row.note : text(noteInput, '复核意见', 500);
    db.prepare("UPDATE calibrations SET status='confirmed',confirmed_at=?,note=? WHERE number=?")
      .run(at, note, row.number);
    journal.append(db, at, 'calibration-confirmed', row.source, { number: row.number, note });
    changed = true;
  }
  const shouldApply = raw.apply !== false && raw.auto !== false && raw.reprocess !== false;
  const reprocessed = shouldApply ? reprocess(db, at, { source: row.source, epoch: row.epoch }, journal) : null;
  return { ...descriptor(getCalibration(db, row.number), { correctedBy: correctedBy(db, row.number) }),
    changed, status: 'confirmed', reprocessed };
}

export function review(db, at, raw, journal) {
  // 校准复核：确认待复核段并把新解释办理到既有归属事实。
  return confirm(db, at, raw, journal);
}

export function correct(db, at, raw, journal) {
  record(raw, ['number'], [
    'source', 'epoch', 'starts', 'ends', 'offset', 'bound', 'note', 'apply', 'reprocess', 'auto',
    'start', 'from', 'end', 'until', 'correction', 'drift', 'bias', 'shift',
    'error', 'errorBound', 'margin', 'uncertainty', 'tolerance',
  ]);
  const old = getCalibration(db, integer(raw.number, '更正校准号', 1));
  const overrides = {};
  for (const [alias, canonicalKey] of [
    ['starts', 'starts'], ['start', 'starts'], ['from', 'starts'],
    ['ends', 'ends'], ['end', 'ends'], ['until', 'ends'],
    ['offset', 'offset'], ['correction', 'offset'], ['drift', 'offset'], ['bias', 'offset'], ['shift', 'offset'],
    ['bound', 'bound'], ['error', 'bound'], ['errorBound', 'bound'], ['margin', 'bound'],
    ['uncertainty', 'bound'], ['tolerance', 'bound'], ['note', 'note'], ['epoch', 'epoch'], ['source', 'source'],
  ]) {
    if (raw[alias] !== undefined) overrides[canonicalKey] = raw[alias];
  }
  const body = {
    source: overrides.source ?? old.source,
    epoch: overrides.epoch ?? old.epoch,
    starts: overrides.starts ?? old.starts,
    ends: overrides.ends ?? old.ends,
    offset: overrides.offset ?? old.offset,
    bound: overrides.bound ?? old.bound,
    note: overrides.note ?? old.note,
  };
  // 显式按新段术语校验一次，避免别名透传绕过范围检查。
  integer(body.starts, '适用开始');
  integer(body.ends, '适用结束', body.starts + 1);
  integer(body.offset, '时钟偏差', -86400 * 366, 86400 * 366);
  integer(body.bound, '误差界限', 0, 86400 * 366);
  if (body.note !== null && body.note !== undefined) text(body.note, '校准说明', 500);
  const { row } = insertSegment(db, at, body, journal, { corrects: old.number, forceStatus: 'confirmed' });
  const reprocessed = reprocess(db, at, { source: row.source, epoch: row.epoch }, journal);
  return descriptor(row, { corrected: true, corrects: old.number, reprocessed });
}

export function list(db, raw) {
  record(raw, [], ['source', 'epoch', 'status', 'state', 'after', 'limit']);
  const after = integer(raw.after ?? 0, '起点', 0);
  const limit = integer(raw.limit ?? 25, '页长', 1, 100);
  const source = raw.source === undefined ? null : id(raw.source);
  const epoch = raw.epoch === undefined ? null : integer(raw.epoch, '来源代次', 1);
  const status = raw.status ?? raw.state ?? null;
  if (status !== null) chooseStatus(status);
  const rows = db.prepare(`
    SELECT * FROM calibrations WHERE number>?
      AND (? IS NULL OR source=?) AND (? IS NULL OR epoch=?) AND (? IS NULL OR status=?)
    ORDER BY number LIMIT ?
  `).all(after, source, source, epoch, epoch, status, status === 'draft' ? 'proposed'
    : status === 'approved' || status === 'active' ? 'confirmed' : status, limit + 1);
  const items = rows.map(row => descriptor(row, { correctedBy: correctedBy(db, row.number) }));
  return selectPage(items, limit, 'number');
}

export function get(db, raw) {
  record(raw, ['number']);
  const row = getCalibration(db, integer(raw.number, '校准号', 1));
  const usages = db.prepare(`
    SELECT assignment,seq,state,reason,est_stamp,updated_at FROM attributions WHERE calib_number=?
    ORDER BY assignment,seq
  `).all(row.number);
  return {
    ...descriptor(row, { correctedBy: correctedBy(db, row.number) }),
    correctsRecord: row.corrects === null ? null : descriptor(getCalibration(db, row.corrects)),
    usages,
  };
}

// 单数查询入口：带 number 取一段明细，否则按列表条件分页。
export function view(db, raw) {
  if (raw && raw.number !== undefined) return get(db, raw);
  return list(db, raw ?? {});
}

function attributionApi(row) {
  return { ...rowSnapshot(row), updatedAt: row.updated_at, journalNumber: row.journal_number, id: row.rowid };
}

export function attributionList(db, raw, forcePending = false) {
  record(raw, [], ['assignment', 'source', 'epoch', 'state', 'reason', 'after', 'limit', 'pending', 'onlyPending']);
  const after = integer(raw.after ?? 0, '起点', 0);
  const limit = integer(raw.limit ?? 50, '页长', 1, 200);
  const assignment = raw.assignment === undefined ? null : id(raw.assignment);
  const source = raw.source === undefined ? null : id(raw.source);
  const epoch = raw.epoch === undefined ? null : integer(raw.epoch, '来源代次', 1);
  let state = raw.state ?? null;
  if (forcePending || raw.pending === true || raw.onlyPending === true) state = 'pending';
  if (state !== null) chooseAttrState(state);
  const reason = raw.reason === undefined ? null : failReason(raw.reason);
  const rows = db.prepare(`
    SELECT a.*, a.rowid AS rowid FROM attributions a
    WHERE a.rowid>?
      AND (? IS NULL OR a.assignment=?) AND (? IS NULL OR a.source=?) AND (? IS NULL OR a.epoch=?)
      AND (? IS NULL OR a.state=?) AND (? IS NULL OR a.reason=?)
    ORDER BY a.rowid LIMIT ?
  `).all(after, assignment, assignment, source, source, epoch, epoch, state, state, reason, reason, limit + 1);
  return selectPage(rows.map(attributionApi), limit, 'id');
}

export function pendingList(db, raw) {
  return attributionList(db, raw, true);
}

function chooseAttrState(value) {
  if (!['attributed', 'pending'].includes(value)) fail('value', '归属状态超出允许集合');
  return value;
}

function failReason(value) {
  if (!['boundary-cross', 'awaiting-calibration', 'outside-window'].includes(value)) {
    fail('value', '待核原因超出允许集合');
  }
  return value;
}

// 用当前已确认校准重新办理既有归属事实；只在解释变化时追加日志。
export function reprocess(db, at, raw = {}, journal = null) {
  record(raw, [], ['source', 'assignment', 'epoch', 'state', 'reason', 'onlyPending', 'pending', 'all', 'limit']);
  const assignment = raw.assignment === undefined ? null : id(raw.assignment);
  const source = raw.source === undefined ? null : id(raw.source);
  const epoch = raw.epoch === undefined ? null : integer(raw.epoch, '来源代次', 1);
  const onlyPending = raw.onlyPending === true || raw.pending === true || raw.state === 'pending';
  const rows = db.prepare(`
    SELECT p.assignment AS assignment, p.seq AS seq, p.envelope AS envelope,
           a.source AS source, a.epoch AS epoch, a.starts AS starts, a.ends AS ends
    FROM packets p JOIN assignments a ON a.code=p.assignment
    WHERE (? IS NULL OR p.assignment=?) AND (? IS NULL OR a.source=?) AND (? IS NULL OR a.epoch=?)
      AND (? = 0 OR EXISTS (
        SELECT 1 FROM attributions t WHERE t.assignment=p.assignment AND t.seq=p.seq AND t.state='pending'))
    ORDER BY p.assignment, p.seq
  `).all(assignment, assignment, source, source, epoch, epoch, onlyPending ? 1 : 0);
  let changed = 0;
  for (const row of rows) {
    const value = JSON.parse(row.envelope).value;
    const assignmentView = { code: row.assignment, source: row.source, epoch: row.epoch,
      starts: row.starts, ends: row.ends };
    const calib = applicableCalibration(db, row.source, row.epoch, value.stamp);
    const snap = decide(assignmentView, value, calib);
    const existing = db.prepare('SELECT * FROM attributions WHERE assignment=? AND seq=?')
      .get(row.assignment, row.seq);
    if (existing && canonical(rowSnapshot(existing)) === canonical(snap)) continue;
    if (journal) saveDecision(db, at, snap, journal, 'reprocess');
    else {
      db.prepare(UPSERT).run(
        snap.assignment, snap.seq, snap.source, snap.epoch, snap.rawStamp, snap.mode, snap.state, snap.reason,
        snap.calibNumber, snap.calibStarts, snap.calibEnds, snap.offset, snap.bound,
        snap.estStamp, snap.lo, snap.hi, at, existing?.journal_number ?? null,
      );
    }
    changed++;
  }
  const totals = db.prepare(`
    SELECT state, count(*) AS count FROM attributions
    WHERE (? IS NULL OR assignment=?) AND (? IS NULL OR source=?) AND (? IS NULL OR epoch=?)
    GROUP BY state
  `).all(assignment, assignment, source, source, epoch, epoch);
  const counts = { attributed: 0, pending: 0 };
  for (const row of totals) counts[row.state] = row.count;
  return { scanned: rows.length, changed, unchanged: rows.length - changed, ...counts };
}

// 报告时间解释截面：把每帧的归属快照组织成报告可冻结的 time 段。
export function timeSection(seqs, snapshotFor) {
  const frames = [];
  for (const seq of seqs) {
    const snap = snapshotFor(seq);
    if (snap) frames.push(snap);
  }
  frames.sort((a, b) => a.seq - b.seq);
  const calibs = new Map();
  for (const frame of frames) {
    if (frame.calibNumber !== null && frame.calibNumber !== undefined && !calibs.has(frame.calibNumber)) {
      calibs.set(frame.calibNumber, {
        number: frame.calibNumber, source: frame.source, epoch: frame.epoch,
        starts: frame.calibStarts, ends: frame.calibEnds, offset: frame.offset, bound: frame.bound,
      });
    }
  }
  const attributed = frames.filter(frame => frame.state === 'attributed').length;
  const calibrated = frames.filter(frame => frame.mode === 'calibrated').length;
  const total = frames.length;
  return {
    basis: calibrated === 0 ? 'source-clock' : calibrated === total ? 'calibrated' : 'mixed',
    frames,
    counts: { frames: total, attributed, pending: total - attributed, calibrated, raw: total - calibrated },
    calibrations: [...calibs.values()].sort((a, b) => a.number - b.number),
  };
}

function reportImpact(db, number) {
  const row = missing(db.prepare('SELECT * FROM reports WHERE number=?').get(number), '没有对应报告');
  const summary = JSON.parse(row.summary);
  const frozen = summary.assignments.map(entry => ({
    assignment: entry.assignment, source: entry.source, epoch: entry.epoch, time: entry.time ?? null,
  }));
  const laterCalibrations = db.prepare('SELECT * FROM calibrations WHERE created>? ORDER BY number')
    .all(row.created).map(item => descriptor(item, { correctedBy: correctedBy(db, item.number) }));
  const changes = [];
  const current = [];
  for (const entry of summary.assignments) {
    const frames = entry.time?.frames ?? [];
    const nowFrames = [];
    for (const frame of frames) {
      const currentRow = db.prepare('SELECT * FROM attributions WHERE assignment=? AND seq=?')
        .get(entry.assignment, frame.seq);
      const currentSnap = rowSnapshot(currentRow);
      if (currentSnap) nowFrames.push(currentSnap);
      const before = {
        state: frame.state, reason: frame.reason, calibNumber: frame.calibNumber,
        offset: frame.offset, bound: frame.bound, estStamp: frame.estStamp, lo: frame.lo, hi: frame.hi,
      };
      const after = currentSnap ? {
        state: currentSnap.state, reason: currentSnap.reason, calibNumber: currentSnap.calibNumber,
        offset: currentSnap.offset, bound: currentSnap.bound, estStamp: currentSnap.estStamp,
        lo: currentSnap.lo, hi: currentSnap.hi,
      } : null;
      if (after && canonical(before) !== canonical(after)) {
        changes.push({ assignment: entry.assignment, seq: frame.seq, before, after });
      }
    }
    current.push({ assignment: entry.assignment, frames: nowFrames });
  }
  return {
    kind: 'report-time-lineage', report: number, revision: row.revision, status: row.status,
    created: row.created, scope: summary.scope, frozen, current, changes,
    laterCalibrations,
    affectedRanges: laterCalibrations.map(item => ({
      calibration: item.number, source: item.source, epoch: item.epoch,
      starts: item.starts, ends: item.ends, offset: item.offset, bound: item.bound, corrects: item.corrects,
    })),
  };
}

function calibrationImpact(db, number) {
  const row = getCalibration(db, number);
  // 已发布报告冻结的时间解释仍可能引用本段（更正不会改写报告）。
  const reportUsages = [];
  for (const report of db.prepare('SELECT number,status,summary FROM reports ORDER BY number').all()) {
    const summary = JSON.parse(report.summary);
    for (const entry of summary.assignments ?? []) {
      for (const frame of entry.time?.frames ?? []) {
        if (frame.calibNumber === number) {
          reportUsages.push({ report: report.number, status: report.status, assignment: entry.assignment, seq: frame.seq });
        }
      }
    }
  }
  return {
    kind: 'calibration-lineage', calibration: descriptor(row, { correctedBy: correctedBy(db, number) }),
    correctsRecord: row.corrects === null ? null : descriptor(getCalibration(db, row.corrects)),
    usages: db.prepare(`
      SELECT assignment,seq,state,reason,raw_stamp,est_stamp,lo,hi,updated_at
      FROM attributions WHERE calib_number=? ORDER BY assignment,seq
    `).all(number),
    reportUsages,
    pendingUsingRange: db.prepare(`
      SELECT a.assignment,a.seq,a.reason,a.raw_stamp,a.est_stamp
      FROM attributions a WHERE a.state='pending' AND a.source=? AND a.epoch=?
      AND a.raw_stamp>=? AND a.raw_stamp<? ORDER BY a.assignment,a.seq
    `).all(row.source, row.epoch, row.starts, row.ends),
  };
}

function trace(db, assignmentCode, seq) {
  const assignment = missing(db.prepare('SELECT * FROM assignments WHERE code=?').get(id(assignmentCode)), '没有对应观测试段');
  const rows = db.prepare('SELECT * FROM attributions WHERE assignment=? ORDER BY seq').all(assignment.code);
  const selected = seq === undefined ? rows : rows.filter(row => row.seq === integer(seq, '帧序号', 1, 180));
  return { assignment: assignment.code, attributions: selected.map(rowSnapshot) };
}

export function impact(db, raw) {
  record(raw, [], ['report', 'number', 'calibration', 'source', 'assignment', 'seq']);
  if (raw.report !== undefined) return reportImpact(db, integer(raw.report, '报告号', 1));
  if (raw.calibration !== undefined) return calibrationImpact(db, integer(raw.calibration, '校准号', 1));
  if (raw.number !== undefined) return calibrationImpact(db, integer(raw.number, '校准号', 1));
  if (raw.assignment !== undefined) return trace(db, raw.assignment, raw.seq);
  fail('shape', '需要 report、calibration 或 assignment 之一');
}
