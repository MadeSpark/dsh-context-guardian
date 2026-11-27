import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
const id=process.argv[2];
if(!id) throw new Error('usage: node tools/analyze-session.mjs session-id');
const root=path.join(os.homedir(),'.dsh','sessions');
const hit=fs.readdirSync(root).map(d=>path.join(root,d,id)).find(p=>fs.existsSync(p));
if(!hit) throw new Error('session not found');
const file=path.join(hit,'session.v4.jsonl.zstd');
const b=fs.readFileSync(file);let offset=0,frames=0,events=[],counts={},tail='';
while(offset<b.length){const start=offset;if(b.readUInt32LE(offset)!==0xfd2fb528)throw new Error('bad frame '+offset);offset+=4;const d=b[offset++],f=d>>>6,s=!!(d&32),dict=d&3;offset+=(s?0:1)+(dict===3?4:dict)+(f===0?(s?1:0):1<<f);
 for(;;){const h=b.readUIntLE(offset,3);offset+=3;const last=h&1,type=(h>>>1)&3,size=h>>>3;offset+=type===1?1:size;if(offset>b.length)throw new Error('torn block');if(last)break;}
 if(d&4)offset+=4;const text=tail+zlib.zstdDecompressSync(b.subarray(start,offset)).toString('utf8');const lines=text.split('\n');tail=lines.pop();frames++;
 for(const line of lines){if(!line)continue;const e=JSON.parse(line);events.push(e);counts[e.type]=(counts[e.type]||0)+1;}
}
const interesting=events.filter(e=>/request\/context|request\/header|compaction|turn\/start|turn\/end|assistant\/message|assistant\/attempt|error|retry|agent-preset|model|context-guardian/.test(e.type));
console.log(JSON.stringify({id,file,bytes:b.length,frames,events:events.length,counts,lastEvent:events.at(-1),tail:interesting.slice(-70).map(e=>({seq:e.seq,time:e.time,type:e.type,data:e.data}))},null,2));
