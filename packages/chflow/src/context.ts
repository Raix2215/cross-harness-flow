import { signature } from './approval.js';
import type { Kind } from './types.js';

const stripAnsi = (raw:string) => raw
  .replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/g,'')
  .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g,'');

function visibleTail(raw:string,count:number):string[]{
  const lines=stripAnsi(raw).split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
  let fence:string|undefined;
  return lines.filter(line=>{
    const marker=/^(\x60{3,}|~{3,})/.exec(line)?.[1];
    if(marker){
      if(!fence)fence=marker;
      else if(marker[0]===fence[0]&&marker.length>=fence.length&&line===marker)fence=undefined;
      return false;
    }
    return !fence;
  }).slice(-count);
}

const unframe = (line:string) => line.replace(/^[│┃║]+\s*|\s*[│┃║]+$/g,'').trim();
const bar=String.raw`(?:[▰▱█░▓▒■□●○]+\s+)?`;
const amount=String.raw`\d+(?:\.\d+)?[kmb]`;
const percent=String.raw`\d+(?:\.\d+)?`;
const rateTail=String.raw`(?:\s*/\s*(?:↺\s*${percent}%|⏱\s*(?:\d+\s*[dhms])+))*…?$`;
const codexUsed=new RegExp(String.raw`^${bar}${amount}\s+(${percent})%(?:\s+used)?${rateTail}`,'i');
const codexLeft=new RegExp(String.raw`^${bar}(${percent})%\s+(?:context\s+)?left…?$`,'i');
const piUsage=new RegExp(String.raw`^${bar}(${amount})\s*/\s*(${amount})(?:\s*\((${percent})%\))?(?:\s+\(auto\))?…?$`,'i');
const agyUsed=new RegExp(String.raw`^${bar}(?:${amount}\s+|context(?:\s*:\s*|\s+))(${percent})%${rateTail}`,'i');
const agyDot=new RegExp(String.raw`(${amount})\s*·\s*(?=${percent}%)`,'gi');
const claudeUsed=new RegExp(String.raw`^${bar}(?:context\s*:\s*(${percent})%|(${percent})%\s+context(?:\s+used)?)…?$`,'i');
const claudeLeft=new RegExp(String.raw`^${bar}(${percent})%\s+(?:context\s+left|remaining)…?$`,'i');
const quotaBadge=new RegExp(String.raw`^/?\s*↺\s*${percent}%…?$`,'i');
const metricAtom=String.raw`(?:\d+[dhms]\s+${percent}%|↑\d+(?:\.\d+)?[kmb]?(?:\s*↓\d+(?:\.\d+)?[kmb]?)?|↓\d+(?:\.\d+)?[kmb]?|↺\s*${percent}%|⏱\s*(?:\d+[dhms])+|\$\d+(?:\.\d+)?|(?:bg|jobs|tokens):\s*\d+|(?:\d+[dhms]){1,3}|[\ue000-\uf8ff\u{f0000}-\u{fffff}]\s*\d+)`;
const statusMetrics=new RegExp(String.raw`^(?:${metricAtom}(?:[\s/]+|(?=$|…)))+…?$`,'iu');
const statusMetadata=/^(?:(?:[^\w\s]\s*)?(?:~?\/|\.{1,2}\/|[a-z]:\\)\S+(?:\s+[^\s]{1,32}){0,3}|(?:claude|gemini|gpt|codex|sonnet|opus|haiku|deepseek|qwen|llama)\b(?:\s+[\w./@:+-]+){0,4}…?|(?:bg|jobs|tokens):\s*\d+|(?:low|medium|high|xhigh|max|thinking|auto|plan|yolo|ask)|[a-z]|(?=\S*[\d./:@~-])[\w./@:~-]+(?:\s+(?:low|medium|high|xhigh|max|thinking))?…?)$/i;
const notFooter=/^(?:[>#›❯]|[-+*•]\s|\d+[.)]\s)|["'=\x60]/;

function roundedUsage(value:number,left=false):number|null{
  if(!Number.isFinite(value)||value<0||value>100)return null;
  return Math.round(left?100-value:value);
}

function tokenCount(value:string):number{
  const scales={k:1e3,m:1e6,b:1e9};
  return Number(value.slice(0,-1))*scales[value.slice(-1).toLowerCase() as keyof typeof scales];
}

function usageField(kind:Kind,field:string):number|null|undefined{
  switch(kind){
    case 'codex': {
      const used=codexUsed.exec(field);
      if(used)return roundedUsage(Number(used[1]));
      const left=codexLeft.exec(field);
      if(left)return roundedUsage(Number(left[1]),true);
      break;
    }
    case 'pi': {
      const match=piUsage.exec(field);
      if(match){
        const [,used,total,shown]=match;
        const usedTokens=tokenCount(used),totalTokens=tokenCount(total);
        if(!(totalTokens>0)||usedTokens>totalTokens)return null;
        if(shown!==undefined)return roundedUsage(Number(shown));
        return roundedUsage(usedTokens/totalTokens*100);
      }
      break;
    }
    case 'agy': {
      const used=agyUsed.exec(field);
      if(used)return roundedUsage(Number(used[1]));
      break;
    }
    case 'claude': {
      const used=claudeUsed.exec(field);
      if(used)return roundedUsage(Number(used[1]??used[2]));
      const left=claudeLeft.exec(field);
      if(left)return roundedUsage(Number(left[1]),true);
      break;
    }
  }
}

export function parseContextUsage(kind:Kind,raw:string):number|null{
  for(const visible of visibleTail(raw,8).reverse()){
    const line=unframe(visible);
    if(notFooter.test(line))continue;
    const fields=(kind==='agy'?line.replace(agyDot,'$1 '):line).split(/\s*[·•|│┃║]\s*/).filter(Boolean);
    const candidates=fields.map(field=>usageField(kind,field));
    const found=candidates.filter(value=>value!==undefined);
    if(!found.length)continue;
    const recognizable=fields.every((field,i)=>candidates[i]!==undefined||statusMetadata.test(field)||
      statusMetrics.test(field)||kind==='codex'&&quotaBadge.test(field));
    if(recognizable)return found.length===1?found[0]:null;
  }
  return null;
}

export function compactCommand(kind:Kind):{supported:boolean;command?:string;needsSecondEnter?:boolean}{
  switch(kind){
    case 'codex': return {supported:true,command:'/compact',needsSecondEnter:true};
    case 'pi': case 'agy': case 'claude': return {supported:true,command:'/compact',needsSecondEnter:false};
    default: return {supported:false};
  }
}

const slashItem=/^(?:([›❯])\s*)?\/([a-z][\w-]*)(?=\s|$)(.*)$/i;
const compactDescription=/^(?:[-—:]\s*)?(?:summari[sz]e\b|compact\s+(?:the\s+)?(?:conversation|history|context)\b|clear\s+history\b|reduce\s+context\b)/i;
const completion=/^(?:(?:conversation|context)\s+compacted|compacted|summary created|compaction complete)(?:\s+successfully)?(?:\s+\([^()]+\))?[.!]?$/i;
const compacting=/^(?:compacting(?:\s+(?:conversation|context))?|compaction in progress)(?:[.…]+)?$/i;
const noticeText=(line:string)=>line.replace(/^[•●✻⏺⎿✔✓]\s*/,'');

export function isCodexCompactMenu(raw:string):boolean{
  const lines=visibleTail(raw,16).map(unframe);
  let menu=false;
  for(let i=lines.length-1;i>=0;i--){
    const line=lines[i],notice=noticeText(line);
    if(completion.test(notice)||compacting.test(notice))return false;
    const item=slashItem.exec(line);
    if(/^[›❯]\s*\S/.test(line)&&item?.[2].toLowerCase()!=='compact')return false;
    if(item?.[2].toLowerCase()!=='compact')continue;
    const detail=item[3].trim();
    const evidence=compactDescription.test(detail)||!detail&&[lines[i-1],lines[i+1]].some(row=>{
      if(!row)return false;
      const command=slashItem.exec(row);
      return compactDescription.test(row)||!!command&&!command[1]&&command[2].toLowerCase()!=='compact';
    });
    if(item[1])return evidence||(!detail&&menu);
    menu||=evidence;
  }
  return menu;
}

export function isCompactCompleted(kind:Kind,raw:string,beforeHash?:string):boolean{
  if(!compactCommand(kind).supported||(beforeHash!==undefined&&beforeHash===signature(raw)))return false;
  for(const visible of visibleTail(raw,16).reverse()){
    const line=noticeText(unframe(visible));
    if(completion.test(line))return true;
    if(compacting.test(line))return false;
  }
  return false;
}
