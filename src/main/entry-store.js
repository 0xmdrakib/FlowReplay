'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function nowIso() {
  return new Date().toISOString();
}

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(10).toString('hex')}`;
}

function safeJsonParse(value, fallback) {
  try {
    return value == null ? fallback : JSON.parse(value);
  } catch (_) {
    return fallback;
  }
}

function json(value) {
  return JSON.stringify(value == null ? null : value);
}

function clone(value) {
  return safeJsonParse(JSON.stringify(value), value);
}

function isSqliteUnavailable(error) {
  if (!error) return false;
  return (
    (error.code === 'ERR_UNKNOWN_BUILTIN_MODULE' || error.code === 'MODULE_NOT_FOUND') &&
    String(error.message || '').includes('node:sqlite')
  );
}

class EntryStore {
  constructor(userDataPath) {
    this.root = userDataPath;
    fs.mkdirSync(this.root, { recursive: true });
    this.kind = 'json';
    this.db = null;
    this.jsonPath = path.join(this.root, 'entries.json');
    this.data = null;

    let sqlite = null;
    try {
      sqlite = require('node:sqlite');
    } catch (error) {
      if (!isSqliteUnavailable(error)) throw error;
    }

    if (sqlite && sqlite.DatabaseSync) {
      this.kind = 'sqlite';
      this.dbPath = path.join(this.root, 'entries.sqlite3');
      try {
        this.db = new sqlite.DatabaseSync(this.dbPath);
        this.db.exec(`
          PRAGMA foreign_keys = ON;
          PRAGMA journal_mode = WAL;
          PRAGMA synchronous = FULL;
          PRAGMA busy_timeout = 5000;
        `);
        this._initSqlite();
        this._recoverInterruptedReplays();
      } catch (error) {
        if (this.db) {
          try { this.db.close(); } catch (_) {}
          this.db = null;
        }
        throw error;
      }
      return;
    }

    this._initJson();
    this._recoverInterruptedReplays();
  }

  _initSqlite() {
    this.db.exec(`
      create table if not exists entries (
        id text primary key,
        entry_no integer not null unique,
        template_key text,
        template_name text,
        start_url text,
        status text not null default 'pending',
        created_at text not null,
        updated_at text not null,
        edited integer not null default 0,
        replay_result text,
        last_replay_at text
      );
      create table if not exists entry_steps (
        id text primary key,
        entry_id text not null references entries(id) on delete cascade,
        step_index integer not null,
        url text,
        title text,
        form_signature text,
        next_action_json text
      );
      create table if not exists entry_fields (
        id text primary key,
        step_id text not null references entry_steps(id) on delete cascade,
        field_index integer not null,
        field_key text,
        label text,
        name text,
        dom_id text,
        type text,
        tag text,
        selectors_json text,
        value_json text,
        required integer not null default 0,
        disabled integer not null default 0,
        metadata_json text
      );
      create table if not exists entry_events (
        id text primary key,
        entry_id text not null references entries(id) on delete cascade,
        step_index integer not null,
        event_index integer not null,
        event_json text,
        created_at text not null
      );
      create table if not exists replay_runs (
        id text primary key,
        entry_id text references entries(id) on delete set null,
        status text not null,
        started_at text not null,
        ended_at text,
        failure_reason text
      );
      create table if not exists entry_store_metadata (
        key text primary key,
        integer_value integer not null
      );
    `);
    const highest = this.db.prepare('select coalesce(max(entry_no), 0) as n from entries').get().n;
    this.db.prepare(`
      insert into entry_store_metadata (key, integer_value)
      values ('last_entry_no', ?)
      on conflict(key) do update set
        integer_value = max(entry_store_metadata.integer_value, excluded.integer_value)
    `).run(highest);
  }

  _initJson() {
    let raw;
    try {
      raw = fs.readFileSync(this.jsonPath, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      this.data = { entries: [], replayRuns: [] };
      this.data.lastEntryNo = 0;
      this._saveJson();
      return;
    }

    try {
      this.data = JSON.parse(raw);
    } catch (error) {
      throw new Error('JSON entry storage could not be parsed; the original file was preserved.', { cause: error });
    }
    if (!this.data || typeof this.data !== 'object' || Array.isArray(this.data)) {
      throw new Error('JSON entry storage has an invalid root record; the original file was preserved.');
    }
    if (!Array.isArray(this.data.entries)) {
      throw new Error('JSON entry storage has an invalid entries list; the original file was preserved.');
    }
    if (this.data.replayRuns == null) this.data.replayRuns = [];
    if (!Array.isArray(this.data.replayRuns)) {
      throw new Error('JSON entry storage has an invalid replay run list; the original file was preserved.');
    }

    const highest = this.data.entries.reduce(
      (max, entry) => Math.max(max, Number(entry.entry_no) || 0),
      0
    );
    const stored = Number(this.data.lastEntryNo);
    if (!Number.isSafeInteger(stored) || stored < highest) {
      this.data.lastEntryNo = highest;
      this._saveJson();
    }
  }

  _saveJson() {
    const tempPath = `${this.jsonPath}.${process.pid}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(this.data, null, 2));
    fs.renameSync(tempPath, this.jsonPath);
  }

  _withSqliteTransaction(callback) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = callback();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch (_) {}
      throw error;
    }
  }

  _mutateJson(callback) {
    const previous = this.data;
    this.data = clone(previous);
    try {
      const result = callback(this.data);
      this._saveJson();
      return result;
    } catch (error) {
      this.data = previous;
      throw error;
    }
  }

  _recoverInterruptedReplays() {
    const at = nowIso();
    const reason = 'Replay was interrupted before verification completed.';
    if (this.kind === 'sqlite') {
      this._withSqliteTransaction(() => {
        this.db.prepare(`
          update entries
          set status = 'failed', replay_result = ?, updated_at = ?
          where status = 'replaying'
        `).run(reason, at);
        this.db.prepare(`
          update replay_runs
          set status = 'failed', ended_at = ?, failure_reason = ?
          where status = 'running'
        `).run(at, reason);
      });
      return;
    }
    const needsRecovery = this.data.entries.some((entry) => entry.status === 'replaying') ||
      this.data.replayRuns.some((run) => run.status === 'running');
    if (!needsRecovery) return;
    this._mutateJson((data) => {
      for (const entry of data.entries) {
        if (entry.status !== 'replaying') continue;
        entry.status = 'failed';
        entry.replay_result = reason;
        entry.updated_at = at;
      }
      for (const run of data.replayRuns) {
        if (run.status !== 'running') continue;
        run.status = 'failed';
        run.ended_at = at;
        run.failure_reason = reason;
      }
    });
  }

  _nextEntryNo() {
    if (this.kind === 'sqlite') {
      return this.db.prepare(`
        update entry_store_metadata
        set integer_value = integer_value + 1
        where key = 'last_entry_no'
        returning integer_value as n
      `).get().n;
    }
    const highest = this.data.entries.reduce(
      (max, entry) => Math.max(max, Number(entry.entry_no) || 0),
      0
    );
    const next = Math.max(Number(this.data.lastEntryNo) || 0, highest) + 1;
    this.data.lastEntryNo = next;
    return next;
  }

  createEntry(record) {
    const at = nowIso();
    const entry = {
      id: makeId('entry'),
      entry_no: null,
      template_key: record.template_key || null,
      template_name: record.template_name || 'Unknown form',
      start_url: record.start_url || null,
      status: 'pending',
      created_at: at,
      updated_at: at,
      edited: false,
      replay_result: null,
      last_replay_at: null,
      steps: (record.steps || []).map((step, stepIndex) => ({
        id: makeId('step'),
        entry_id: null,
        step_index: stepIndex,
        url: step.url || null,
        title: step.title || '',
        form_signature: step.formSignature || step.form_signature || null,
        next_action: clone(step.nextAction ?? step.next_action ?? null),
        fields: (step.fields || []).map((field, fieldIndex) => ({
          id: makeId('field'),
          step_id: null,
          field_index: fieldIndex,
          field_key: field.fieldKey || field.field_key || null,
          label: field.label || '',
          name: field.name || '',
          dom_id: field.id || field.dom_id || '',
          type: field.type || '',
          tag: field.tag || '',
          selectors: clone(field.selectors || []),
          value: clone(field.value ?? null),
          required: !!field.required,
          disabled: !!field.disabled,
          metadata: clone(field.metadata || {}),
        })),
      })),
      events: (record.events || []).map((event, index) => ({
        id: makeId('event'),
        entry_id: null,
        step_index: event.stepIndex ?? event.step_index ?? 0,
        event_index: index,
        event: clone(event.event ?? event),
        created_at: event.created_at || at,
      })),
    };
    for (const step of entry.steps) {
      step.entry_id = entry.id;
      for (const field of step.fields) field.step_id = step.id;
    }
    for (const event of entry.events) event.entry_id = entry.id;

    if (this.kind === 'sqlite') {
      this._withSqliteTransaction(() => {
        entry.entry_no = this._nextEntryNo();
        this.db.prepare(`
          insert into entries
            (id, entry_no, template_key, template_name, start_url, status, created_at, updated_at, edited, replay_result, last_replay_at)
          values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          entry.id,
          entry.entry_no,
          entry.template_key,
          entry.template_name,
          entry.start_url,
          entry.status,
          entry.created_at,
          entry.updated_at,
          0,
          null,
          null
        );
        const insertStep = this.db.prepare(`
          insert into entry_steps
            (id, entry_id, step_index, url, title, form_signature, next_action_json)
          values (?, ?, ?, ?, ?, ?, ?)
        `);
        const insertField = this.db.prepare(`
          insert into entry_fields
            (id, step_id, field_index, field_key, label, name, dom_id, type, tag, selectors_json, value_json, required, disabled, metadata_json)
          values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const step of entry.steps) {
          insertStep.run(step.id, entry.id, step.step_index, step.url, step.title, step.form_signature, json(step.next_action));
          for (const field of step.fields) {
            insertField.run(
              field.id,
              step.id,
              field.field_index,
              field.field_key,
              field.label,
              field.name,
              field.dom_id,
              field.type,
              field.tag,
              json(field.selectors),
              json(field.value),
              field.required ? 1 : 0,
              field.disabled ? 1 : 0,
              json(field.metadata)
            );
          }
        }
        const insertEvent = this.db.prepare(`
          insert into entry_events (id, entry_id, step_index, event_index, event_json, created_at)
          values (?, ?, ?, ?, ?, ?)
        `);
        for (const event of entry.events) {
          insertEvent.run(event.id, entry.id, event.step_index, event.event_index, json(event.event), event.created_at);
        }
      });
    } else {
      this._mutateJson((data) => {
        entry.entry_no = this._nextEntryNo();
        data.entries.push(entry);
      });
    }

    return this.getEntry(entry.id);
  }

  listEntries() {
    if (this.kind === 'sqlite') {
      const rows = this.db.prepare(`
        select e.*,
          (select count(*) from entry_steps s where s.entry_id = e.id) as step_count,
          (select count(*) from entry_fields f join entry_steps s on s.id = f.step_id where s.entry_id = e.id) as field_count
        from entries e
        order by e.entry_no asc
      `).all();
      return rows.map((row) => this._summaryFromRow(row));
    }
    return this.data.entries
      .slice()
      .sort((a, b) => (a.entry_no || 0) - (b.entry_no || 0))
      .map((entry) => this._summaryFromEntry(entry));
  }

  _summaryFromRow(row) {
    return {
      id: row.id,
      entry_no: row.entry_no,
      template_key: row.template_key,
      template_name: row.template_name,
      start_url: row.start_url,
      status: row.status,
      created_at: row.created_at,
      updated_at: row.updated_at,
      edited: !!row.edited,
      replay_result: row.replay_result,
      last_replay_at: row.last_replay_at,
      step_count: row.step_count || 0,
      field_count: row.field_count || 0,
    };
  }

  _summaryFromEntry(entry) {
    return {
      id: entry.id,
      entry_no: entry.entry_no,
      template_key: entry.template_key,
      template_name: entry.template_name,
      start_url: entry.start_url,
      status: entry.status,
      created_at: entry.created_at,
      updated_at: entry.updated_at,
      edited: !!entry.edited,
      replay_result: entry.replay_result || null,
      last_replay_at: entry.last_replay_at || null,
      step_count: (entry.steps || []).length,
      field_count: (entry.steps || []).reduce((sum, step) => sum + (step.fields || []).length, 0),
    };
  }

  getEntry(id) {
    if (this.kind === 'sqlite') {
      const row = this.db.prepare(`
        select e.*,
          (select count(*) from entry_steps s where s.entry_id = e.id) as step_count,
          (select count(*) from entry_fields f join entry_steps s on s.id = f.step_id where s.entry_id = e.id) as field_count
        from entries e
        where e.id = ?
      `).get(id);
      if (!row) return null;
      const entry = this._summaryFromRow(row);
      entry.steps = this.db.prepare('select * from entry_steps where entry_id = ? order by step_index asc').all(id)
        .map((step) => {
          const fields = this.db.prepare('select * from entry_fields where step_id = ? order by field_index asc').all(step.id)
            .map((field) => ({
              id: field.id,
              step_id: field.step_id,
              field_index: field.field_index,
              field_key: field.field_key,
              label: field.label,
              name: field.name,
              dom_id: field.dom_id,
              type: field.type,
              tag: field.tag,
              selectors: safeJsonParse(field.selectors_json, []),
              value: safeJsonParse(field.value_json, null),
              required: !!field.required,
              disabled: !!field.disabled,
              metadata: safeJsonParse(field.metadata_json, {}),
            }));
          return {
            id: step.id,
            entry_id: step.entry_id,
            step_index: step.step_index,
            url: step.url,
            title: step.title,
            form_signature: step.form_signature,
            next_action: safeJsonParse(step.next_action_json, null),
            fields,
          };
        });
      entry.events = this.db.prepare('select * from entry_events where entry_id = ? order by event_index asc').all(id)
        .map((event) => ({
          id: event.id,
          entry_id: event.entry_id,
          step_index: event.step_index,
          event_index: event.event_index,
          event: safeJsonParse(event.event_json, null),
          created_at: event.created_at,
        }));
      return entry;
    }
    const found = this.data.entries.find((entry) => entry.id === id);
    if (!found) return null;
    const entry = clone(found);
    entry.step_count = (entry.steps || []).length;
    entry.field_count = (entry.steps || []).reduce(
      (sum, step) => sum + (step.fields || []).length,
      0
    );
    return entry;
  }

  nextPendingEntry() {
    const next = this.listEntries().find((entry) => entry.status === 'pending');
    return next ? this.getEntry(next.id) : null;
  }

  deleteEntry(id) {
    if (this.kind === 'sqlite') {
      this.db.prepare('delete from entries where id = ?').run(id);
    } else {
      this._mutateJson((data) => {
        data.entries = data.entries.filter((entry) => entry.id !== id);
        for (const run of data.replayRuns) {
          if (run.entry_id === id) run.entry_id = null;
        }
      });
    }
    return { ok: true };
  }

  deleteEntriesByStatus(status) {
    status = String(status || '').toLowerCase();
    if (!['pending', 'failed', 'done'].includes(status)) throw new Error('Choose pending, failed, or done entries.');
    if (this.kind === 'sqlite') {
      const result = this.db.prepare('delete from entries where status = ?').run(status);
      return { ok: true, status, deleted: Number(result.changes) || 0 };
    }
    let deleted = 0;
    this._mutateJson((data) => {
      const ids = new Set(data.entries.filter((entry) => entry.status === status).map((entry) => entry.id));
      deleted = ids.size;
      data.entries = data.entries.filter((entry) => !ids.has(entry.id));
      for (const run of data.replayRuns) {
        if (ids.has(run.entry_id)) run.entry_id = null;
      }
    });
    return { ok: true, status, deleted };
  }

  retryEntry(id) {
    if (!this.getEntry(id)) throw new Error('Entry not found.');
    return this.markEntryStatus(id, 'pending', null);
  }

  updateField(fieldId, value) {
    const at = nowIso();
    if (this.kind === 'sqlite') {
      const entryId = this._withSqliteTransaction(() => {
        const row = this.db.prepare(`
          select e.id as entry_id
          from entry_fields f
          join entry_steps s on s.id = f.step_id
          join entries e on e.id = s.entry_id
          where f.id = ?
        `).get(fieldId);
        if (!row) throw new Error('Field not found.');
        this.db.prepare('update entry_fields set value_json = ? where id = ?').run(json(value), fieldId);
        this.db.prepare(`
          update entries
          set edited = 1, updated_at = ?, status = 'pending', replay_result = null
          where id = ?
        `).run(at, row.entry_id);
        return row.entry_id;
      });
      return this.getEntry(entryId);
    }
    const entryId = this._mutateJson((data) => {
      for (const entry of data.entries) {
        for (const step of entry.steps || []) {
          const field = (step.fields || []).find((candidate) => candidate.id === fieldId);
          if (!field) continue;
          field.value = clone(value);
          entry.edited = true;
          entry.updated_at = at;
          entry.status = 'pending';
          entry.replay_result = null;
          return entry.id;
        }
      }
      throw new Error('Field not found.');
    });
    return this.getEntry(entryId);
  }

  markEntryStatus(id, status, result) {
    const at = nowIso();
    const replayTimestamp = status === 'pending' ? null : at;
    if (this.kind === 'sqlite') {
      const resultInfo = this.db.prepare(`
        update entries
        set status = ?, replay_result = ?,
          last_replay_at = case when ? is null then last_replay_at else ? end,
          updated_at = ?
        where id = ?
      `).run(status, result ?? null, replayTimestamp, replayTimestamp, at, id);
      if (!resultInfo.changes) throw new Error('Entry not found.');
    } else {
      this._mutateJson((data) => {
        const entry = data.entries.find((candidate) => candidate.id === id);
        if (!entry) throw new Error('Entry not found.');
        entry.status = status;
        entry.replay_result = result ?? null;
        if (replayTimestamp) entry.last_replay_at = replayTimestamp;
        entry.updated_at = at;
      });
    }
    return this.getEntry(id);
  }

  createReplayRun(entryId, status, failureReason) {
    const at = nowIso();
    const run = {
      id: makeId('run'),
      entry_id: entryId || null,
      status,
      started_at: at,
      ended_at: status === 'running' ? null : at,
      failure_reason: failureReason || null,
    };
    if (this.kind === 'sqlite') {
      this.db.prepare(`
        insert into replay_runs (id, entry_id, status, started_at, ended_at, failure_reason)
        values (?, ?, ?, ?, ?, ?)
      `).run(run.id, run.entry_id, run.status, run.started_at, run.ended_at, run.failure_reason);
    } else {
      this._mutateJson((data) => {
        if (run.entry_id && !data.entries.some((entry) => entry.id === run.entry_id)) {
          throw new Error('Entry not found.');
        }
        data.replayRuns.push(run);
      });
    }
    return run;
  }

  finishReplayRun(runId, status, failureReason) {
    const at = nowIso();
    if (this.kind === 'sqlite') {
      const resultInfo = this.db.prepare('update replay_runs set status = ?, ended_at = ?, failure_reason = ? where id = ?')
        .run(status, at, failureReason || null, runId);
      if (!resultInfo.changes) throw new Error('Replay run not found.');
    } else {
      this._mutateJson((data) => {
        const run = data.replayRuns.find((candidate) => candidate.id === runId);
        if (!run) throw new Error('Replay run not found.');
        run.status = status;
        run.ended_at = at;
        run.failure_reason = failureReason || null;
      });
    }
  }
}

module.exports = { EntryStore };
