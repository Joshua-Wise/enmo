import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { createTestPool, resetDatabase } from './helpers/database';
import { LATEST_READING_ID, LATEST_READINGS, latestAllowed } from '../src/latestReading';
import { SWEEP_CANDIDATES } from '../src/incidentStore';
import { ORDER_DASHBOARD, SELECT_DASHBOARD } from '../src/routes/readings';
import { SELECT_DEVICES as SELECT_OVERVIEW_DEVICES } from '../src/routes/campusOverview';

const NOW = new Date('2026-10-05T17:00:00Z');
const DAY_MS = 86_400_000;

/** Every table access in an EXPLAIN FORMAT=JSON plan. */
const tablesIn = (node: unknown, found: Record<string, unknown>[] = []): Record<string, unknown>[] => {
  if (Array.isArray(node)) node.forEach((n) => tablesIn(n, found));
  else if (node !== null && typeof node === 'object') {
    const record = node as Record<string, unknown>;
    if (typeof record.table_name === 'string' && typeof record.access_type === 'string') found.push(record);
    Object.values(record).forEach((n) => tablesIn(n, found));
  }
  return found;
};

describe('the latest Readings', () => {
  let pool: Pool;
  const ids: Record<string, number> = {};

  before(async () => {
    pool = createTestPool();
    await resetDatabase(pool);
    const [campus] = await pool.query<ResultSetHeader>("INSERT INTO campuses (name, shortcode) VALUES ('Plan High', 'PH')");
    for (const hostname of ['ESP_LATE01', 'ESP_LATE02', 'ESP_LATE03']) {
      const [d] = await pool.query<ResultSetHeader>("INSERT INTO devices (hostname, campus_id, closet) VALUES (?, ?, 'IDF 1')", [hostname, campus.insertId]);
      ids[hostname] = d.insertId;
    }
    // Thirty days, one Reading every ten minutes, for two of them; the third has none.
    const start = NOW.getTime() - 30 * DAY_MS;
    for (const hostname of ['ESP_LATE01', 'ESP_LATE02']) {
      const rows = Array.from({ length: 30 * 144 }, (_, i) => [ids[hostname], 70 + (i % 7), 40, new Date(start + i * 600_000)]);
      await pool.query('INSERT INTO readings (device_id, temp_f, humidity, recorded_at) VALUES ?', [rows]);
    }
    // The first one's last second holds two Readings, and one more is stamped an hour ahead of the clock.
    const last = new Date(start + (30 * 144 - 1) * 600_000);
    await pool.query('INSERT INTO readings (device_id, temp_f, humidity, recorded_at) VALUES ?', [
      [
        [ids.ESP_LATE01, 98, 41, last],
        [ids.ESP_LATE01, 99, 42, last],
        [ids.ESP_LATE01, 120, 43, new Date(NOW.getTime() + 3_600_000)],
      ],
    ]);
    await pool.query('ANALYZE TABLE readings');
  });
  after(() => pool.end());

  test('are, per Device, the highest id at the latest time up to the bound, as one step back along the index finds', async () => {
    const latestBy = async (join: string) => {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT d.hostname, r.id, r.temp_f AS tempF FROM devices d ${join} ORDER BY d.hostname`,
        [latestAllowed(NOW)],
      );
      return rows.map(({ hostname, id, tempF }) => ({ hostname, id, tempF }));
    };
    const joined = await latestBy(`LEFT JOIN ${LATEST_READINGS} latest ON latest.device_id = d.id LEFT JOIN readings r ON r.id = latest.id`);
    assert.deepEqual(
      joined.map(({ hostname, tempF }) => [hostname, tempF]),
      [
        ['ESP_LATE01', 99],
        ['ESP_LATE02', 70 + ((30 * 144 - 1) % 7)],
        ['ESP_LATE03', null],
      ],
    );
    assert.deepEqual(joined, await latestBy(`LEFT JOIN readings r ON r.id = (${LATEST_READING_ID})`));
  });

  // Run per row of devices, the correlated subquery ran three times a Device, planned each time:
  // 128 ms for 91 Devices where one jump each along the index takes 2 (MySQL's loose index scan).
  for (const [label, sql] of [
    ['the dashboard', `${SELECT_DASHBOARD} ${ORDER_DASHBOARD}`],
    ['the overview', SELECT_OVERVIEW_DEVICES],
    ['the Offline sweep', SWEEP_CANDIDATES],
  ]) {
    test(`${label} finds them with one jump along the index per Device`, async () => {
      const [[{ EXPLAIN: plan }]] = await pool.query<RowDataPacket[]>(`EXPLAIN FORMAT=JSON ${sql}`, [latestAllowed(NOW)]);
      const grouped = tablesIn(JSON.parse(plan as string)).filter((t) => t.using_index_for_group_by === true);
      assert.equal(grouped.length, 1, `${label}: ${plan}`);
      assert.equal(grouped[0].key, 'ix_readings_device_recorded_temp', `${label}: ${plan}`);
    });
  }
});

describe('the latest Readings before InnoDB has statistics', () => {
  let pool: Pool;

  before(async () => {
    pool = createTestPool();
    await resetDatabase(pool);
    // As just after a bulk load: no statistics yet, and every Device stamped at the same seconds.
    await pool.query('ALTER TABLE readings STATS_AUTO_RECALC=0');
    const [campus] = await pool.query<ResultSetHeader>("INSERT INTO campuses (name, shortcode) VALUES ('No Stats', 'NS')");
    const devices = Array.from({ length: 1000 }, (_, i) => [`ESP_NS${String(i).padStart(4, '0')}`, campus.insertId, 'IDF 1']);
    await pool.query('INSERT INTO devices (hostname, campus_id, closet) VALUES ?', [devices]);
    for (let minute = 1; minute <= 5; minute++) {
      await pool.query(
        'INSERT INTO readings (device_id, temp_f, humidity, recorded_at) SELECT id, 70, 40, ? FROM devices',
        [new Date(NOW.getTime() - minute * 60_000)],
      );
    }
  });
  after(() => pool.end());

  // Left to choose, MySQL took ix_readings_recorded for the highest id at that time, reading every
  // Device's Reading at that second for each Device: 2.5 s for 2,000 Devices instead of 10 ms.
  test('still find the highest id at that time on ix_readings_device_recorded_temp', async () => {
    const [[{ EXPLAIN: plan }]] = await pool.query<RowDataPacket[]>(
      `EXPLAIN FORMAT=JSON SELECT * FROM ${LATEST_READINGS} latest`,
      [latestAllowed(NOW)],
    );
    const highest = tablesIn(JSON.parse(plan as string)).filter((t) => t.table_name === 'r3');
    assert.equal(highest.length, 1, plan as string);
    assert.equal(highest[0].key, 'ix_readings_device_recorded_temp', plan as string);
  });
});
