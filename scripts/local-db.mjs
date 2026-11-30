import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const migrations=fileURLToPath(new URL('../migrations/', import.meta.url));

export function localDB(file=':memory:') {
  if (file !== ':memory:') mkdirSync(dirname(resolve(file)), {recursive:true});
  const sqlite=new DatabaseSync(file);
  sqlite.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS slot_local_migrations (name TEXT PRIMARY KEY)');
  for (const name of readdirSync(migrations).filter(s=>s.endsWith('.sql')).sort()) {
    if (sqlite.prepare('SELECT 1 FROM slot_local_migrations WHERE name=?').get(name)) continue;
    sqlite.exec('BEGIN IMMEDIATE');
    try {
      sqlite.exec(readFileSync(resolve(migrations,name),'utf8'));
      sqlite.prepare('INSERT INTO slot_local_migrations(name) VALUES (?)').run(name);
      sqlite.exec('COMMIT');
    } catch (err) { sqlite.exec('ROLLBACK'); throw err; }
  }
  function prepare(sql,args=[]) {
    function execute() {
      const stmt=sqlite.prepare(sql);
      if (stmt.columns().length) return {success:true,results:stmt.all(...args),meta:{changes:0}};
      const m=stmt.run(...args);
      return {success:true,results:[],meta:{changes:Number(m.changes),last_row_id:Number(m.lastInsertRowid)}};
    }
    return {bind:(...values)=>prepare(sql,values), first:async(column)=>{const r=sqlite.prepare(sql).get(...args);return column?r?.[column]??null:r??null;},
      all:async()=>execute(), run:async()=>execute(), execute};
  }
  return {prepare, async batch(statements) {
    sqlite.exec('BEGIN IMMEDIATE');
    try {const out=statements.map(s=>s.execute());sqlite.exec('COMMIT');return out;}
    catch (err) {sqlite.exec('ROLLBACK');throw err;}
  },close:()=>sqlite.close()};
}
