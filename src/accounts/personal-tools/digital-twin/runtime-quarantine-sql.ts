/** Lexical DDL comparison, never a SQL formatter or executor.
 * Whitespace/comments and identifier quoting are presentation; string literals,
 * token boundaries, operators and statement/trigger bodies remain significant.
 * Unsupported lexical forms fail closed instead of being stripped by regex.
 */
export function canonicalQuarantineSql(sql:string):string {
 const tokens:Array<[string,string]>=[];
 const lower=(value:string)=>value.replace(/[A-Z]/g,char=>char.toLowerCase());
 for(let index=0;index<sql.length;){
  const rest=sql.slice(index),char=sql[index]!;
  const space=/^\s+/.exec(rest);if(space){index+=space[0].length;continue;}
  if(rest.startsWith('--')){const end=sql.indexOf('\n',index+2);index=end<0?sql.length:end+1;continue;}
  if(rest.startsWith('/*')){const end=sql.indexOf('*/',index+2);if(end<0)throw Error('runtime_quarantine_sql_invalid');index=end+2;continue;}
  if(char==="'"||char==='"'||char==='`'||char==='['){
   const end=char==='['?']':char;let value='',closed=false;index++;
   while(index<sql.length){const next=sql[index++]!;if(next!==end){value+=next;continue;}
    if(char!=='['&&sql[index]===end){value+=end;index++;continue;}
    closed=true;break;
   }
   if(!closed)throw Error('runtime_quarantine_sql_invalid');
   tokens.push([char==="'"?'literal':'identifier',char==="'"?value:lower(value)]);continue;
  }
  const identifier=/^[a-z_][a-z0-9_$]*/i.exec(rest);if(identifier){tokens.push(['identifier',lower(identifier[0])]);index+=identifier[0].length;continue;}
  const numeric=/^(?:0x[0-9a-f]+|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)/i.exec(rest);if(numeric){tokens.push(['number',lower(numeric[0])]);index+=numeric[0].length;continue;}
  const operator=/^(?:->>|->|\|\||<<|>>|<=|>=|==|!=|<>|[(),.;:+*/%=<>~!&|?\-])/.exec(rest);if(operator){tokens.push(['operator',operator[0]]);index+=operator[0].length;continue;}
  throw Error('runtime_quarantine_sql_invalid');
 }
 // sqlite_master normally omits the final CREATE statement separator.
 if(tokens.at(-1)?.[1]===';')tokens.pop();
 return JSON.stringify(tokens);
}
