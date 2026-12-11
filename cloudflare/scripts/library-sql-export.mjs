import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {StringDecoder} from 'node:string_decoder';

export async function fileSha256(path) {
  const hash=createHash('sha256');
  for await(const chunk of createReadStream(path))hash.update(chunk);
  return hash.digest('hex');
}

// Submit complete statements to SQLite and keep the unfinished one for the
// next chunk. Quoted values, identifiers and comments may contain semicolons.
function applyCompleteStatements(db,sql) {
  const tokens=/['"`[;/-]/g;
  let start=0,match;
  while((match=tokens.exec(sql))){
    const token=match[0],at=match.index;
    if(token===';'){
      try {db.exec(sql.slice(start,at+1));}
      catch(error){
        // A trigger contains SQL statements with their own semicolons.
        // SQLite's parser knows when the complete CREATE TRIGGER is ready.
        if(error.code==='ERR_SQLITE_ERROR'&&error.message==='incomplete input')continue;
        throw error;
      }
      start=at+1;
    }else if(token==='-'||token==='/'){
      const line=sql.startsWith('--',at),block=sql.startsWith('/*',at);
      if(!line&&!block)continue;
      const end=sql.indexOf(line?'\n':'*/',at+2);
      if(end<0)break;
      tokens.lastIndex=end+(line?1:2);
    }else{
      const close=token==='['?']':token;
      let end=sql.indexOf(close,at+1);
      while(end>=0&&close!==']'&&sql[end+1]===close)end=sql.indexOf(close,end+2);
      if(end<0)break;
      tokens.lastIndex=end+1;
    }
  }
  return sql.slice(start);
}

// The caller owns a fresh, disposable in-memory database. Verify the complete
// file before executing SQL, then verify the exact bytes consumed on replay.
export async function loadSqlExport(db,path,expectedHash) {
  if(await fileSha256(path)!==expectedHash)throw Error('Export checksum mismatch');
  const hash=createHash('sha256'),decoder=new StringDecoder('utf8');
  let pending='';
  for await(const chunk of createReadStream(path,{highWaterMark:1024*1024})){
    hash.update(chunk);
    pending=applyCompleteStatements(db,pending+decoder.write(chunk));
  }
  if(hash.digest('hex')!==expectedHash)throw Error('Export checksum mismatch');
  db.exec(pending+decoder.end());
}
