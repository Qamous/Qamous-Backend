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

export async function libraryLucky(read:Read,random=Math.random) {
  const choices=await read('lucky-choices') as number[][]|undefined;
  if(!choices)return undefined;
  if(!choices.length)return [];
  const ids=choices[Math.floor(random()*choices.length)];
  const cards=await loadLibraryCards(ids,read);
  return cards?.map(rankedLibraryCard);
}
