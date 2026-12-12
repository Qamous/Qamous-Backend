import type {Row} from './data.ts';
import {loadLibraryCards} from './public-library.ts';
import {rankedLibraryCard} from './search-library.ts';

type Read=Parameters<typeof loadLibraryCards>[1];

export async function libraryWordInfo(read:Read,id:number) {
  const bucket=await read('word-info-'+Math.floor(id/1000)) as Record<string,Row>|undefined;
  return bucket?.[id];
}

export async function libraryImportProfile(read:Read,username:string) {
  const profiles=await read('import-profiles') as Record<string,Row>|undefined;
  return profiles?.['~'+username.replace(/[A-Z]/g,c=>c.toLowerCase())];
}

export function completeLuckyPair(rows:Row[]):boolean {
  return rows.length===2&&Number.isSafeInteger(rows[0].wordId)&&rows[0].wordId===rows[1].wordId&&
    [Number(rows[0].isArabic),Number(rows[1].isArabic)].sort().join(',')==='0,1';
}

export async function libraryLucky(read:Read,random=Math.random,remember?:(ids:number[])=>void) {
  const choices=await read('lucky-choices');
  if(!Array.isArray(choices))return;
  // Previous releases contain one-sided or empty choices for moderated words.
  const pairs=choices.filter((pair):pair is number[]=>Array.isArray(pair)&&pair.length===2&&pair[0]!==pair[1]&&pair.every(id=>Number.isSafeInteger(id)&&id>0));
  if(!pairs.length)return [];
  const draws=Math.min(8,pairs.length);
  for(let i=0;i<draws;i++){
    const pick=i+Math.floor(random()*(pairs.length-i));
    [pairs[i],pairs[pick]]=[pairs[pick],pairs[i]];
  }
  remember?.(pairs.slice(0,draws).flat());
  const cards=await loadLibraryCards(pairs[0],read);
  return cards&&completeLuckyPair(cards)?cards.map(rankedLibraryCard):undefined;
}
