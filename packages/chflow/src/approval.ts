import { createHash } from 'node:crypto';
import { invalid, type Kind } from './types.js';
const explicitQuestion = /ask[_ -]question|ask[_ -]user[_ -]question|pi-ask-user|request[_ -]user[_ -]input|your answer:|user question|question prompt/i;
const interactiveQuestion = /type something|space to toggle|tab to switch|select an option|enter to submit|enter to select|esc to cancel|use arrow keys|choose an option|select one|type your own|question \d+ of|\(recommended\)|other\s*\(type/i;
const permission = /would you like to (?:run|make this edit|apply|create|write|edit|delete)|yes, proceed|yes,? (?:allow|run command)|allow bash|do you want to (?:allow|run|make this edit|create|write|edit|delete|modify|apply)|allow (?:once|always)|type yes to approve|permission (?:request|required|prompt)|requesting permission|run this command\?|accept this (?:file )?(?:edit|change|write|patch|diff|creation|deletion)\??|accept (?:file )?(?:edit|changes?)\??|apply (?:this |the )?(?:file )?(?:edit|patch|diff|change)\??|approval required|approve this|approve the (?:command|action|edit|change|patch|file|write)|allow (?:this|the) (?:tool|command|action|file|edit|write|change|patch)|allow (?:all )?edits (?:during|for|in) this session|allow execution|execute (?:this )?command|run shell command|allow command|confirm execution|allow (?:for|in) this session|(?:requires|needs|waiting for) approval|outside (?:the )?sandbox|bypass sandbox|\[y\/n\]/i;
const promptStart = /^\s*[│┃]*\s*(?:requesting permission|permission (?:request|required|prompt)|approval required|would you like to (?:run|make this edit|apply|create|write|edit|delete)|do you want to (?:allow|run|make this edit|create|write|edit|delete|modify|apply)|accept this (?:file )?(?:edit|change|write|patch|diff|creation|deletion)|apply (?:this |the )?(?:file )?(?:edit|patch|diff|change)|allow execution|execute (?:this )?command|run shell command|allow command|confirm execution|(?:bash|shell) command|ask[_ -]question|ask[_ -]user[_ -]question|pi-ask-user|request[_ -]user[_ -]input|user question|question prompt)\b/i;
const stripAnsi=(raw:string)=>raw.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g,'').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'');
const bottom=(raw:string,count:number)=>stripAnsi(raw).split('\n').map(line=>line.trim()).filter(Boolean).slice(-count);
export function activePromptText(raw:string){
  let lines=stripAnsi(raw).split('\n');
  const rule=/^\s*[╭╮╰╯┌┐└┘├┤│─━═┄┈-]{6,}\s*$/;
  const status=/(?:^\s*(?:[│|]\s*)?(?:(?:cwd|path):\s*)?~\/\S+(?:\s*$|\s*[·│|]|\s+(?:accept-edits|tokens|context)\b)|[·│]\s*~\/\S+)/i;
  for(let i=lines.length-1;i>=0;i--){
    const tail=lines.slice(i+1);
    if(rule.test(lines[i])&&tail.some(line=>status.test(line))&&!tail.some(line=>permission.test(line)||
      /^\s*[│┃]*\s*(?:❯|›|>|\u25b8|\u25b6)/.test(line))){
      lines=lines.slice(0,i);break;
    }
  }
  lines=lines.filter((line,i)=>i<lines.length-3||!status.test(line)||
    !/·|\b(?:cwd|path):|\b(?:accept-edits|tokens|context)\b/i.test(line)||permission.test(line));
  // The latest prompt header separates the current interaction from scrollback.
  const start=lines.findLastIndex(line=>promptStart.test(line));
  if(start>=0)lines=lines.slice(start);
  return lines.join('\n');
}
export function classifyBlock(raw:string){
  const s=activePromptText(raw).replace(/\s+/g,' ');
  return explicitQuestion.test(s)?'question':permission.test(s)?'permission':interactiveQuestion.test(s)?'question':'unknown';
}
export const signature=(s:string)=>createHash('sha256').update(s.trim().replace(/\s+/g,' ')).digest('hex');
const agyFooterField=/^(?:(?:[^\w\s]\s*)?(?:~?\/|\.{1,2}\/|[a-z]:\\)\S+(?:\s+[^\s]{1,32}){0,3}|(?:[▰▱█░▓▒■□●○]+\s+)?\d+(?:\.\d+)?[kmb]\s+\d+(?:\.\d+)?%(?:\/[^\s]+)*…?|(?:\d+[dhms]\s+\d+(?:\.\d+)?%|↑\d+(?:\.\d+)?[kmb]?(?:\s*↓\d+(?:\.\d+)?[kmb]?)?|↓\d+(?:\.\d+)?[kmb]?|↺\s*\d+(?:\.\d+)?%|⏱\s*(?:\d+[dhms])+|\$\d+(?:\.\d+)?|(?:\d+[dhms]){1,3}|[\ue000-\uf8ff\u{f0000}-\u{fffff}]\s*\d+|(?:bg|jobs|tokens):\s*\d+)(?:[\s/]+(?:\d+[dhms]\s+\d+(?:\.\d+)?%|↑\d+(?:\.\d+)?[kmb]?(?:\s*↓\d+(?:\.\d+)?[kmb]?)?|↓\d+(?:\.\d+)?[kmb]?|↺\s*\d+(?:\.\d+)?%|⏱\s*(?:\d+[dhms])+|\$\d+(?:\.\d+)?|(?:\d+[dhms]){1,3}|(?:bg|jobs|tokens):\s*\d+))*…?|(?:claude|gemini|gpt|codex|sonnet|opus|haiku|deepseek|qwen|llama)\b(?:\s+[\w./@:+-]+){0,4}…?|(?:low|medium|high|xhigh|max|thinking|auto|plan|yolo|ask)|[a-z]|(?=\S*[\d./:@~-])[\w./@:~-]+(?:\s+(?:low|medium|high|xhigh|max|thinking))?…?)$/iu;
export function detectAgyBackgroundTasks(raw:string):number{
  for(const line of bottom(raw,4).reverse()){
    if(line.length>320||/^(?:[>#]|[-*]\s|\d+\.\s|\x60)/.test(line)||/[.!?]\s|`/.test(line))continue;
    const fields=line.split(/\s*[·│]\s*/).filter(Boolean);
    const count=fields.map(field=>/^bg:(\d+)$/i.exec(field)).find(Boolean) ??
      /^(?:[▰▱█░▓▒■□●○]+\s+)?\d+(?:\.\d+)?[km]?\s+\d+%(?:\/[^\s]+)*\s+bg:(\d+)$/i.exec(line);
    if(count&&(fields.length===1&&/^bg:\d+$/i.test(fields[0])||fields.every(f=>agyFooterField.test(f))||
      /^(?:[▰▱█░▓▒■□●○]+\s+)?\d+(?:\.\d+)?[km]?\s+\d+%(?:\/[^\s]+)*\s+bg:\d+$/i.test(line))){
      const n=Number(count[1]);
      return Number.isSafeInteger(n)?n:0;
    }
  }
  return 0;
}
const waitingNotice=/giving this request a little extra thought|no action is required\.\s*codex will keep waiting/i;
export function detectCodexWorking(raw:string):boolean{
  const lines=bottom(raw,12);
  return waitingNotice.test(lines.join(' '))||lines.some(line=>
    /^(?:[│┃]\s*)?[•●⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏*]\s*(?:Working|Running)\b/i.test(line)||
    /^(?:[│┃]\s*)?(?:esc to interrupt\b|(?:[•●⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]|(?:working|running|thinking|waiting)\b).*\besc to interrupt\b)/i.test(line));
}
export function isNonBlockingNotice(kind:Kind,raw:string):boolean{
  if(kind!=='codex'||classifyBlock(raw)==='permission'||detectQuotaBanner(kind,raw))return false;
  const visible=activePromptText(bottom(raw,20).join('\n')).replace(/\s+/g,' ');
  return !permission.test(visible)&&(waitingNotice.test(visible)||/dismiss and keep waiting/i.test(visible)&&/learn more/i.test(visible));
}
export interface QuotaBanner {
  reason:string;
  reset_at:string|null;
  observed_at:number;
  signature:string;
}
export function detectQuotaBanner(kind:Kind,raw:string,observedAt=Date.now()):QuotaBanner|undefined{
  if(kind!=='agy'&&kind!=='codex')return;
  const lines=bottom(raw,20).map(line=>line.replace(/^[│┃║⚠️•!✖✕×●■▪▸\s]+/u,'').replace(/[│┃║\s]+$/u,''));
  const agy=/^(?:individual quota reached|quota (?:reached|exhausted|limit reached))\b/i;
  const codex=/^(?:you(?:['’]ve| have) hit your (?:usage|rate|plan|weekly|5-?hour) limit|(?:usage|weekly) limit reached|(?:you(?: (?:are|ran)|['’]re) )?out of (?:usage|credits))\b/i;
  const pairedCodex=/^(?:you(?:['’]ve| have) (?:reached|exceeded) your (?:codex )?(?:usage limit|quota(?: limit)?)|(?:usage|quota|rate) limit (?:reached|exceeded))\b/i;
  const context=/\b(?:resets? (?:in|at)|upgrade|purchase more credits|try again (?:at|in))\b/i;
  for(let i=lines.length-1;i>=0;i--){
    const line=lines[i];
    const continuation=lines.slice(i+1,i+3).filter(next=>/^(?:or )?(?:resets? (?:in|at)|upgrade|purchase more credits|try again (?:at|in))\b/i.test(next));
    const banner=[line,...continuation].join(' ');
    const standalone=/^(?:(?:individual )?quota (?:reached|exhausted|limit reached)|(?:usage|weekly) limit reached|out of (?:usage|credits))[.!]?$/i;
    const strong=kind==='agy'?/^individual quota reached\b/i:
      /^you(?:['’]ve| have) hit your\b|^(?:you(?: (?:are|ran)|['’]re) )?out of (?:usage|credits)\b(?:\s*[:.!…(–—-]|$)/i;
    const confirmed=(kind==='agy'?agy:codex).test(line)&&(strong.test(line)||standalone.test(line)||context.test(banner));
    if(!confirmed&&!(kind==='codex'&&pairedCodex.test(line)&&context.test(banner)))continue;
    const units={d:86400000,h:3600000,m:60000,s:1000};
    const relative=/\b(?:resets? in|try again in)\s+((?:\d+\s*[dhms]\s*)+)(?![\w])/i.exec(banner)?.[1];
    const delay=relative?[...relative.toLowerCase().matchAll(/(\d+)\s*([dhms])/g)].reduce(
      (total,[,value,unit])=>total+Number(value)*units[unit as keyof typeof units],0):NaN;
    const reset=new Date(observedAt+delay);
    return {reason:'quota_exhausted',reset_at:Number.isFinite(reset.getTime())?reset.toISOString():null,observed_at:observedAt,signature:signature(banner)};
  }
}
export function approveKey(kind:Kind,screen:string,passthrough=false):string|undefined {
  const visible=activePromptText(screen);
  if(passthrough)return /(?:\btype y(?:es)?\b|\bpress y\b|\[y\/n\]|\(y\/n\))/i.test(visible)&&
    !/\btype yes to approve\b/i.test(visible)?'y':'enter';
  if(/(?:❯|›|>|\u25b8|\u25b6)\s*(?:\d+[.)]\s*)?(?:no\b|deny\b|reject\b|decline\b|cancel\b|always\b|allow (?:always\b|(?:for|in) this session\b)|yes,?\s+(?:and|don't|always|allow\s+(?:always|all\b|(?:for|in) this session\b)))/i.test(visible))
    return undefined;
  if(/(?:\btype y(?:es)?\b|\bpress y\b|\[y\/n\]|\(y\/n\))/i.test(visible))
    return /\btype yes to approve\b/i.test(visible)?undefined:'y';
  if(kind==='codex'||kind==='claude'||kind==='agy') return 'enter';
  if(/\b(?:allow once|yes, proceed|yes, run command|press enter to confirm)\b/i.test(visible)) return 'enter';
  return undefined;
}
export function keyArg(s:string) {
  if(!/^(?:[A-Z0-9._:/?+-]|enter|esc(?:ape)?|space|tab|shift\+tab|up|down|left|right|backspace|delete|home|end|pgup|pgdn|ctrl\+[cug])$/i.test(s)||s==='-')
    return invalid('Unrecognized respond key.');
  return s.length===1?s:s.toLowerCase();
}
