import { record, integer, choose, id, page, selectPage } from '../contract.js';
import { missing } from '../persistence/database.js';
import * as schedule from '../registry/schedule.js';

export function series(db, raw) {
  record(raw, ['assignment'], ['channel', 'after', 'limit']);
  const assignment = schedule.lookup(db, raw.assignment);
  const { after, limit } = page(raw, 180);
  const channel = raw.channel === undefined ? null : choose(raw.channel, schedule.CHANNELS, '观测量');
  const packets = db.prepare("SELECT seq,checksum FROM packets WHERE assignment=? AND state='accepted' AND seq>? ORDER BY seq LIMIT ?")
    .all(assignment.code, after, limit + 1);
  const fetch = db.prepare('SELECT channel,stamp,amount,quality,received FROM observations WHERE assignment=? AND seq=? AND (? IS NULL OR channel=?) ORDER BY channel');
  const attribution = db.prepare('SELECT * FROM attributions WHERE assignment=? AND seq=?');
  const items = packets.map(row => {
    const attr = attribution.get(assignment.code, row.seq);
    return { ...row,
      readings: fetch.all(assignment.code, row.seq, channel, channel),
      attribution: attr ? {
        state: attr.state, reason: attr.reason, mode: attr.mode, calibNumber: attr.calib_number,
        rawStamp: attr.raw_stamp, attributedStamp: attr.est_stamp, lo: attr.lo, hi: attr.hi,
        offset: attr.offset, bound: attr.bound,
      } : null };
  });
  return selectPage(items, limit, 'seq');
}

export function monitor(db, at, raw) {
  record(raw, [], ['plot', 'after', 'limit']);
  const filter = raw.plot === undefined ? null : id(raw.plot);
  const after = raw.after === undefined ? '' : id(raw.after);
  const limit = integer(raw.limit ?? 20, '页长', 1, 60);
  const rows = db.prepare(`
    SELECT a.code,a.plot,a.source,a.epoch,a.starts,a.ends,a.expected,l.high,l.status,
      (SELECT count(*) FROM packets p WHERE p.assignment=a.code AND p.state='waiting') AS waiting,
      (SELECT count(*) FROM anomalies n WHERE n.assignment=a.code AND n.state='open') AS alerts,
      (SELECT count(*) FROM attributions t WHERE t.assignment=a.code AND t.state='pending') AS timePending
    FROM assignments a JOIN lanes l ON a.code=l.assignment
    WHERE a.code>? AND (? IS NULL OR a.plot=?) ORDER BY a.code LIMIT ?
  `).all(after, filter, filter, limit + 1);
  return { at, ...selectPage(rows.map(one => ({
    ...one, missing: one.expected - one.high,
    needsSeal: one.status !== 'sealed' && schedule.active(schedule.lookup(db, one.code), at) !== null,
  })), limit, 'code') };
}
