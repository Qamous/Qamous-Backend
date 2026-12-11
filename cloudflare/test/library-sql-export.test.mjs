import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {fileSha256,loadSqlExport} from '../scripts/library-sql-export.mjs';

async function fixture(run) {
  const directory=await mkdtemp(join(tmpdir(),'qamous-sql-stream-')),db=new DatabaseSync(':memory:');
  try {await run(db,join(directory,'export.sql'));}
  finally {db.close();await rm(directory,{recursive:true,force:true});}
}

test('the export retains SQL literals, comments and entire trigger bodies across read boundaries',()=>fixture(async(db,file)=>{
  const ddl='CREATE TABLE [words;table] ("id" INTEGER PRIMARY KEY, "spelling" TEXT);\r\n'+
    'CREATE TABLE changes(v TEXT);\nBEGIN;\n';
  const insert='INSERT INTO [words;table] VALUES (1,\'';
  // Split a UTF-8 code point across the first one-MiB block. The live
  // publisher also sees embedded newlines and SQL-like text in dictionary data.
  const value='a'.repeat(1024*1024-Buffer.byteLength(ddl+insert)-1)+"ش'\r\n;\n/* -- */";
  const sql=ddl+insert+value.replaceAll("'","''")+"');\n"+
    '/* comment ; CREATE TRIGGER\n; */ CREATE TEMP TRIGGER change AFTER UPDATE ON [words;table] BEGIN\n'+
    "INSERT INTO changes VALUES(CASE WHEN NEW.id=1 THEN 'first;\nEND;' ELSE 'other' END); -- ; END;\r\n"+
    'INSERT INTO changes VALUES(NEW.spelling); END;\n'+
    'UPDATE [words;table] SET spelling=spelling; COMMIT;\n-- trailing ; comment';
  await writeFile(file,sql);
  const hash=createHash('sha256').update(sql).digest('hex');
  assert.equal(await fileSha256(file),hash);
  await loadSqlExport(db,file,hash);
  assert.deepEqual(db.prepare('SELECT v FROM changes ORDER BY rowid').all().map(r=>r.v),['first;\nEND;',value]);
}));

test('a mismatched export executes no SQL and incomplete SQL fails the private build',()=>fixture(async(db,file)=>{
  const sql='CREATE TABLE untrusted(x);';
  await writeFile(file,sql);
  await assert.rejects(loadSqlExport(db,file,'0'.repeat(64)),/checksum/);
  assert.equal(db.prepare('SELECT count(*) n FROM sqlite_master').get().n,0);
  await writeFile(file,'CREATE TABLE incomplete(');
  await assert.rejects(loadSqlExport(db,file,await fileSha256(file)),/incomplete input/);
}));
